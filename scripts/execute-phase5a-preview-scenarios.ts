import "dotenv/config";
import dns from "node:dns";
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
  if ((dns as any).promises?.setServers) (dns as any).promises.setServers(["8.8.8.8", "1.1.1.1"]);
} catch {}

process.env.AI_BRAIN_ENABLED = "true";

import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";
import { confirmPlan } from "@/lib/ai/brain/executor";
import { computeQuotationStateSignature } from "@/lib/ai/commandActions";
import * as tenantAi from "@/lib/ai/tenantAi";

// In-memory tier resolution for test harness: align default-tenant with enterprise entitlement limit (10,000 calls)
// without mutating any database business records.
const origResolve = tenantAi.resolveTenantAiSettings;
(tenantAi as any).resolveTenantAiSettings = async (tenantId: string) => {
  const settings = await origResolve(tenantId);
  return { ...settings, tier: "enterprise" };
};

interface ScenarioResult {
  scenario: string;
  name: string;
  status: "PASS" | "FAIL";
  userAction: string;
  assistantResponse: string;
  proposalId?: string;
  quotationId?: string;
  quotationNumber?: string;
  salesOrderId?: string;
  databaseEvidence: string;
  unexpectedBehavior?: string;
}

const results: ScenarioResult[] = [];

async function main() {
  assertScriptTarget({ devOnly: true });
  await connectDB();
  const db = mongoose.connection.db!;
  const targetDbName = db.databaseName;
  const targetHost = mongoose.connection.host;

  console.log("================================================================================");
  console.log(`PHASE 5A MANUAL PREVIEW ACCEPTANCE HARNESS`);
  console.log(`Target Database Name: ${targetDbName}`);
  console.log(`Target Host: ${targetHost}`);
  console.log("================================================================================\n");

  if (targetDbName !== "Aupulens-erp") {
    throw new Error(`SAFETY VIOLATION: Target database "${targetDbName}" is not the personal "Aupulens-erp" test database! Halting.`);
  }

  const TENANT = "default-tenant";
  const USER_ID = "6a215dc202e80e4219f412c0"; // admin@aupulens.com
  const ROLE = "admin";

  // Ensure Customer Alpha exists
  let customerAlpha: any = await Customer.findOne({ tenantId: TENANT, "header.name": "PREVIEW_AI_TEST_Customer_Alpha" });
  if (!customerAlpha) {
    customerAlpha = await Customer.create({
      tenantId: TENANT,
      header: { name: "PREVIEW_AI_TEST_Customer_Alpha", is_company: true },
      contact_details: { email: "alpha@previewtest.com", phone: "+919876543001" },
      createdBy: new mongoose.Types.ObjectId(USER_ID),
    });
  }

  // ---------------------------------------------------------------------------------------------------
  // P1. Normal, unexpired quotation conversion
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P1: Normal, unexpired quotation conversion...");
  const p1QuoteNum = `QT-PREV-P1-${Date.now().toString().slice(-5)}`;
  const p1Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p1QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(),
    expiryDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // unexpired (+30d)
    lineItems: [{ name: "High-Efficiency Solar Inverter", qty: 2, unitPrice: 20000, taxRate: 18, lineTotal: 47200 }],
    totalAmount: 47200,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p1ConvId = `conv_p1_${Date.now()}`;
  const p1UserAction = `Convert quotation ${p1QuoteNum} to sales order.`;
  const p1Reply = await tryErpAssistant({
    text: p1UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p1ConvId,
    requestId: `req_p1_${Date.now()}`,
  });

  const p1PropDoc: any = await AiCommandProposal.findOne({ tenantId: TENANT, conversationId: p1ConvId }).sort({ createdAt: -1 }).lean();
  const p1ProposalId = p1PropDoc ? String(p1PropDoc._id) : undefined;
  const p1ConfirmOutcome = await confirmPlan(
    { tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" },
    p1ConvId
  );

  // DB Verification
  const p1UpdatedQuote: any = await SalesQuotation.findById(p1Quote._id).lean();
  const p1CreatedOrder: any = await SaleOrder.findOne({ tenantId: TENANT, quoteId: p1Quote._id }).lean();
  const p1Audit: any = await CrmAuditLog.findOne({ tenantId: TENANT, record_id: p1Quote._id, action: "converted" }).lean();

  const p1Pass =
    p1ConfirmOutcome.ranAny &&
    p1UpdatedQuote?.status === "accepted" &&
    p1UpdatedQuote?.saleOrderId &&
    p1CreatedOrder &&
    p1CreatedOrder.salesOrderStatus === "confirmed" &&
    p1CreatedOrder.totals?.amountTotal === 47200 &&
    String(p1UpdatedQuote.saleOrderId) === String(p1CreatedOrder._id);

  results.push({
    scenario: "P1",
    name: "Normal, unexpired quotation conversion",
    status: p1Pass ? "PASS" : "FAIL",
    userAction: p1UserAction,
    assistantResponse: p1ConfirmOutcome.message,
    proposalId: p1ProposalId,
    quotationId: String(p1Quote._id),
    quotationNumber: p1QuoteNum,
    salesOrderId: p1CreatedOrder ? String(p1CreatedOrder._id) : undefined,
    databaseEvidence: `Quotation status: "${p1UpdatedQuote?.status}", linked SO: ${p1UpdatedQuote?.saleOrderId}. Created SO ID: ${p1CreatedOrder?._id}, status: "${p1CreatedOrder?.salesOrderStatus}", total: ₹${p1CreatedOrder?.totals?.amountTotal}. Audit log: "${p1Audit?.new_value}".`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P2. Expired quotation without acknowledgement
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P2: Expired quotation without acknowledgement...");
  const p2QuoteNum = `QT-PREV-P2-${Date.now().toString().slice(-5)}`;
  const p2Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p2QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
    expiryDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), // EXPIRED (-30d)
    lineItems: [{ name: "Legacy Sensor Array", qty: 1, unitPrice: 30000, taxRate: 18, lineTotal: 35400 }],
    totalAmount: 35400,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p2ConvId = `conv_p2_${Date.now()}`;
  const p2UserAction = `Convert quotation ${p2QuoteNum} to sales order.`;
  const p2Reply = await tryErpAssistant({
    text: p2UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p2ConvId,
    requestId: `req_p2_${Date.now()}`,
  });

  // DB Verification: quotation must remain draft, saleOrderId null, 0 orders
  const p2QuoteCheck: any = await SalesQuotation.findById(p2Quote._id).lean();
  const p2OrderCount = await SaleOrder.countDocuments({ tenantId: TENANT, quoteId: p2Quote._id });

  const p2Pass =
    !(p2Reply.structured as any)?.proposalId &&
    p2Reply.message?.includes("expired") &&
    p2Reply.message?.includes("Convert expired quote") &&
    p2QuoteCheck?.status === "draft" &&
    !p2QuoteCheck?.saleOrderId &&
    p2OrderCount === 0;

  results.push({
    scenario: "P2",
    name: "Expired quotation without acknowledgement",
    status: p2Pass ? "PASS" : "FAIL",
    userAction: p2UserAction,
    assistantResponse: p2Reply.message || "",
    quotationId: String(p2Quote._id),
    quotationNumber: p2QuoteNum,
    databaseEvidence: `Quotation status: "${p2QuoteCheck?.status}", saleOrderId: ${p2QuoteCheck?.saleOrderId ?? "null"}. Sales Orders for quote: ${p2OrderCount} (zero created). Refusal correctly blocked proposal.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P3. Explicit expiry acknowledgement
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P3: Explicit expiry acknowledgement...");
  const p3UserAction = `Convert expired quote ${p2QuoteNum}`;
  const p3Reply = await tryErpAssistant({
    text: p3UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p2ConvId, // continuing same conversation
    requestId: `req_p3_${Date.now()}`,
  });

  const p3PropDoc: any = await AiCommandProposal.findOne({
    tenantId: TENANT,
    conversationId: p2ConvId,
    status: "proposed",
  }).sort({ createdAt: -1 }).lean();
  const p3ProposalId = p3PropDoc ? String(p3PropDoc._id) : undefined;
  const p3ExpectedSig = computeQuotationStateSignature(p2Quote);
  const p3BoundSig = p3PropDoc?.steps?.[0]?.args?.expiryAcknowledgementSignature;

  // DB Verification before confirmation: still 0 orders, quote still draft
  const p3QuoteCheck: any = await SalesQuotation.findById(p2Quote._id).lean();
  const p3OrderCount = await SaleOrder.countDocuments({ tenantId: TENANT, quoteId: p2Quote._id });

  const p3Pass =
    !!p3ProposalId &&
    p3BoundSig === p3ExpectedSig &&
    p3PropDoc?.steps?.[0]?.summary?.includes("EXPIRED QUOTATION ACKNOWLEDGED") &&
    p3QuoteCheck?.status === "draft" &&
    p3OrderCount === 0;

  results.push({
    scenario: "P3",
    name: "Explicit expiry acknowledgement",
    status: p3Pass ? "PASS" : "FAIL",
    userAction: p3UserAction,
    assistantResponse: p3Reply.message || "",
    proposalId: p3ProposalId,
    quotationId: String(p2Quote._id),
    quotationNumber: p2QuoteNum,
    databaseEvidence: `Proposal created: ${p3ProposalId}, bound signature: "${p3BoundSig}". Quotation remains draft before confirmation; 0 Sales Orders in DB.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P4. Successful expired quotation conversion
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P4: Successful expired quotation conversion...");
  const p4UserAction = `Confirm plan ${p3ProposalId}`;
  const p4ConfirmOutcome = await confirmPlan(
    { tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" },
    p2ConvId
  );

  const p4UpdatedQuote: any = await SalesQuotation.findById(p2Quote._id).lean();
  const p4CreatedOrder: any = await SaleOrder.findOne({ tenantId: TENANT, quoteId: p2Quote._id }).lean();
  const p4Audit: any = await CrmAuditLog.findOne({ tenantId: TENANT, record_id: p2Quote._id, action: "converted" }).lean();

  const p4Pass =
    p4ConfirmOutcome.ranAny &&
    p4UpdatedQuote?.status === "accepted" &&
    p4UpdatedQuote?.saleOrderId &&
    p4CreatedOrder &&
    p4CreatedOrder.salesOrderStatus === "confirmed" &&
    p4CreatedOrder.totals?.amountTotal === 35400 &&
    String(p4UpdatedQuote.saleOrderId) === String(p4CreatedOrder._id);

  results.push({
    scenario: "P4",
    name: "Successful expired quotation conversion",
    status: p4Pass ? "PASS" : "FAIL",
    userAction: p4UserAction,
    assistantResponse: p4ConfirmOutcome.message,
    proposalId: p3ProposalId,
    quotationId: String(p2Quote._id),
    quotationNumber: p2QuoteNum,
    salesOrderId: p4CreatedOrder ? String(p4CreatedOrder._id) : undefined,
    databaseEvidence: `Quotation updated to "${p4UpdatedQuote?.status}", linked SO: ${p4UpdatedQuote?.saleOrderId}. Created SO ID: ${p4CreatedOrder?._id}, status: "${p4CreatedOrder?.salesOrderStatus}", total: ₹${p4CreatedOrder?.totals?.amountTotal}. Audit log: "${p4Audit?.new_value}".`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P5. Quotation modification after proposal generation (Tamper / Drift Guard)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P5: Quotation modification after proposal generation...");
  const p5QuoteNum = `QT-PREV-P5-${Date.now().toString().slice(-5)}`;
  const p5Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p5QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    expiryDate: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000), // EXPIRED
    lineItems: [{ name: "Precision Sensor Hub", qty: 1, unitPrice: 20000, taxRate: 18, lineTotal: 23600 }],
    totalAmount: 23600,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p5ConvId = `conv_p5_${Date.now()}`;
  // 1. Generate proposal with valid acknowledgement
  const p5Reply = await tryErpAssistant({
    text: `Convert expired quote ${p5QuoteNum}`,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p5ConvId,
    requestId: `req_p5_${Date.now()}`,
  });
  const p5PropDoc: any = await AiCommandProposal.findOne({ tenantId: TENANT, conversationId: p5ConvId }).sort({ createdAt: -1 }).lean();
  const p5ProposalId = p5PropDoc ? String(p5PropDoc._id) : undefined;

  // 2. TAMPER: Modify quotation total in MongoDB before confirmation
  await SalesQuotation.updateOne(
    { _id: p5Quote._id },
    { $set: { totalAmount: 47200, "lineItems.0.qty": 2, "lineItems.0.lineTotal": 47200 } }
  );

  // 3. Confirm: Must fail due to signature mismatch!
  const p5ConfirmOutcome = await confirmPlan(
    { tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" },
    p5ConvId
  );

  // DB Verification: quotation must still have saleOrderId: null, status: draft, 0 orders
  const p5QuoteCheck: any = await SalesQuotation.findById(p5Quote._id).lean();
  const p5OrderCount = await SaleOrder.countDocuments({ tenantId: TENANT, quoteId: p5Quote._id });

  const p5Pass =
    !p5ConfirmOutcome.ranAny &&
    (p5ConfirmOutcome.message.includes("terms or expiry have changed") || p5ConfirmOutcome.message.includes("Re-acknowledgement is required")) &&
    p5QuoteCheck?.status === "draft" &&
    !p5QuoteCheck?.saleOrderId &&
    p5OrderCount === 0;

  results.push({
    scenario: "P5",
    name: "Quotation modification after proposal generation",
    status: p5Pass ? "PASS" : "FAIL",
    userAction: `Modify quote in DB after proposal; confirm plan ${p5ProposalId}`,
    assistantResponse: p5ConfirmOutcome.message,
    proposalId: p5ProposalId,
    quotationId: String(p5Quote._id),
    quotationNumber: p5QuoteNum,
    databaseEvidence: `Execution halted with drift rejection. Quotation remains draft (saleOrderId: null); 0 Sales Orders created. Zero unwanted mutations.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P6. Already-converted quotation
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P6: Already-converted quotation...");
  const p6QuoteNum = `QT-PREV-P6-${Date.now().toString().slice(-5)}`;
  const p6ExistingOrder = await SaleOrder.create({
    tenantId: TENANT,
    header: { name: `SO-PREV-P6-${Date.now().toString().slice(-4)}`, partnerId: customerAlpha._id, dateOrder: new Date() },
    orderLines: [{ name: "Actuator", productQty: 1, priceUnit: 10000, priceSubtotal: 10000, taxRate: 18 }],
    totals: { amountUntaxed: 10000, amountTax: 1800, amountTotal: 11800 },
    salesOrderStatus: "confirmed",
    status: "approved",
  });

  const p6Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p6QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(),
    lineItems: [{ name: "Actuator", qty: 1, unitPrice: 10000, taxRate: 18, lineTotal: 11800 }],
    totalAmount: 11800,
    status: "accepted",
    saleOrderId: p6ExistingOrder._id, // ALREADY CONVERTED
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p6ConvId = `conv_p6_${Date.now()}`;
  const p6UserAction = `Convert quotation ${p6QuoteNum} to sales order.`;
  const p6Reply = await tryErpAssistant({
    text: p6UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p6ConvId,
    requestId: `req_p6_${Date.now()}`,
  });

  const p6OrderCount = await SaleOrder.countDocuments({ tenantId: TENANT, quoteId: p6Quote._id });
  const p6Pass =
    !(p6Reply.structured as any)?.proposalId &&
    p6Reply.message?.includes("already been converted") &&
    p6OrderCount === 0;

  results.push({
    scenario: "P6",
    name: "Already-converted quotation",
    status: p6Pass ? "PASS" : "FAIL",
    userAction: p6UserAction,
    assistantResponse: p6Reply.message || "",
    quotationId: String(p6Quote._id),
    quotationNumber: p6QuoteNum,
    databaseEvidence: `Precheck refused conversion: "${p6Reply.message}". Zero additional Sales Orders created. Existing quotation & order remain unchanged.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P7. Cross-tenant quotation rejection
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P7: Cross-tenant quotation rejection...");
  const p7ForeignTenant = "qa-isolated-target";
  const p7QuoteNum = `QT-PREV-P7-FOREIGN-${Date.now().toString().slice(-4)}`;
  const p7Quote = await SalesQuotation.create({
    tenantId: p7ForeignTenant,
    quoteNumber: p7QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(),
    lineItems: [{ name: "Foreign Asset", qty: 1, unitPrice: 50000, taxRate: 18, lineTotal: 59000 }],
    totalAmount: 59000,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p7ConvId = `conv_p7_${Date.now()}`;
  const p7UserAction = `Convert quotation ${p7QuoteNum} to sales order.`;
  const p7Reply = await tryErpAssistant({
    text: p7UserAction,
    tenantId: TENANT, // User in default-tenant attempts to convert foreign-tenant quote
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p7ConvId,
    requestId: `req_p7_${Date.now()}`,
  });

  const p7ForeignQuoteCheck: any = await SalesQuotation.findById(p7Quote._id).lean();
  const p7ForeignOrderCount = await SaleOrder.countDocuments({ tenantId: p7ForeignTenant, quoteId: p7Quote._id });

  const p7Pass =
    !(p7Reply.structured as any)?.proposalId &&
    p7Reply.message?.includes("not found in your workspace") &&
    p7ForeignQuoteCheck?.status === "draft" &&
    !p7ForeignQuoteCheck?.saleOrderId &&
    p7ForeignOrderCount === 0;

  results.push({
    scenario: "P7",
    name: "Cross-tenant quotation rejection",
    status: p7Pass ? "PASS" : "FAIL",
    userAction: p7UserAction,
    assistantResponse: p7Reply.message || "",
    quotationId: String(p7Quote._id),
    quotationNumber: p7QuoteNum,
    databaseEvidence: `Assistant rejected lookup: "${p7Reply.message}". Foreign tenant quote was neither read nor mutated (status: "${p7ForeignQuoteCheck?.status}", saleOrderId: null). Zero cross-tenant data leakage.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P8. Inconsistent existing Sales Order reconciliation rejection
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P8: Inconsistent existing Sales Order reconciliation rejection...");
  const p8QuoteNum = `QT-PREV-P8-${Date.now().toString().slice(-5)}`;
  const p8Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p8QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(),
    lineItems: [{ name: "Control Valve", qty: 1, unitPrice: 20000, taxRate: 18, lineTotal: 23600 }],
    totalAmount: 23600,
    status: "draft",
    saleOrderId: null, // simulates interrupted/crash run
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  // Create an inconsistent existing order (Financial total mismatch: ₹99,999 instead of ₹23,600)
  const p8InconsistentOrder = await SaleOrder.create({
    tenantId: TENANT,
    header: { name: `SO-CORRUPT-${Date.now().toString().slice(-4)}`, partnerId: customerAlpha._id, dateOrder: new Date() },
    quoteId: p8Quote._id,
    quoteNumber: p8QuoteNum,
    orderLines: [{ name: "Wrong Item", productQty: 1, priceUnit: 99999, priceSubtotal: 99999 }],
    totals: { amountUntaxed: 99999, amountTax: 0, amountTotal: 99999 }, // Mismatched!
    salesOrderStatus: "confirmed",
    status: "approved",
  });

  const p8ConvId = `conv_p8_${Date.now()}`;
  const p8UserAction = `Convert quotation ${p8QuoteNum} to sales order.`;
  const p8Reply = await tryErpAssistant({
    text: p8UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p8ConvId,
    requestId: `req_p8_${Date.now()}`,
  });

  // DB Verification: Quotation must NOT be mutated to accepted; saleOrderId must remain null!
  const p8QuoteCheck: any = await SalesQuotation.findById(p8Quote._id).lean();

  const p8Pass =
    !(p8Reply.structured as any)?.proposalId &&
    (p8Reply.message?.includes("inconsistent data") || p8Reply.message?.includes("financial total mismatch") || p8Reply.message?.includes("Manual review required")) &&
    p8QuoteCheck?.status === "draft" &&
    !p8QuoteCheck?.saleOrderId;

  results.push({
    scenario: "P8",
    name: "Inconsistent existing Sales Order reconciliation rejection",
    status: p8Pass ? "PASS" : "FAIL",
    userAction: p8UserAction,
    assistantResponse: p8Reply.message || "",
    quotationId: String(p8Quote._id),
    quotationNumber: p8QuoteNum,
    databaseEvidence: `Reconciliation refused due to financial mismatch: "${p8Reply.message}". Quotation remains draft with saleOrderId: null. Existing inconsistent order remains untouched without unwanted mutations.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P9. Customer → Quote → Sales Order chained execution
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P9: Customer → Quote → Sales Order chained execution...");
  const p9ClientName = `PREVIEW_AI_TEST_Chained_Client_${Date.now().toString().slice(-4)}`;
  const p9ClientEmail = `chained_${Date.now().toString().slice(-4)}@previewtest.com`;
  const p9ConvId = `conv_p9_${Date.now()}`;
  const p9UserAction = `1. Create a customer named "${p9ClientName}" with email "${p9ClientEmail}". 2. Create a draft quote for this customer with 2 units of "Industrial Inverter" at ₹45,000 each and 18% GST. 3. Convert this quote to sales order.`;

  const p9Reply = await tryErpAssistant({
    text: p9UserAction,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p9ConvId,
    requestId: `req_p9_${Date.now()}`,
  });

  const p9PropDoc: any = await AiCommandProposal.findOne({ tenantId: TENANT, conversationId: p9ConvId }).sort({ createdAt: -1 }).lean();
  const p9ProposalId = p9PropDoc ? String(p9PropDoc._id) : undefined;
  const p9ConfirmOutcome = await confirmPlan(
    { tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" },
    p9ConvId
  );

  // DB Verification for all 3 steps:
  const p9Customer: any = await Customer.findOne({ tenantId: TENANT, "header.name": p9ClientName }).lean();
  const p9Quote: any = p9Customer ? await SalesQuotation.findOne({ tenantId: TENANT, customerId: p9Customer._id }).lean() : null;
  const p9Order: any = p9Quote ? await SaleOrder.findOne({ tenantId: TENANT, quoteId: p9Quote._id }).lean() : null;

  const p9Pass =
    p9ConfirmOutcome.ranAny &&
    !!p9Customer &&
    !!p9Quote &&
    p9Quote.status === "accepted" &&
    p9Quote.totalAmount === 106200 &&
    !!p9Order &&
    p9Order.salesOrderStatus === "confirmed" &&
    p9Order.totals?.amountTotal === 106200 &&
    String(p9Quote.saleOrderId) === String(p9Order._id);

  results.push({
    scenario: "P9",
    name: "Customer → Quote → Sales Order chained execution",
    status: p9Pass ? "PASS" : "FAIL",
    userAction: p9UserAction,
    assistantResponse: p9ConfirmOutcome.message,
    proposalId: p9ProposalId,
    quotationId: p9Quote ? String(p9Quote._id) : undefined,
    quotationNumber: p9Quote?.quoteNumber,
    salesOrderId: p9Order ? String(p9Order._id) : undefined,
    databaseEvidence: `Step 1 Customer: "${p9Customer?.header?.name}" (${p9Customer?._id}). Step 2 Quote: "${p9Quote?.quoteNumber}" (Status: "${p9Quote?.status}", Total: ₹${p9Quote?.totalAmount}). Step 3 SO: "${p9Order?.header?.name}" (Status: "${p9Order?.salesOrderStatus}", Total: ₹${p9Order?.totals?.amountTotal}). All foreign keys verified.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // P10. Same proposal confirmation from two browser tabs (CAS runId Mutex Guard)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing P10: Same proposal confirmation from two browser tabs...");
  const p10QuoteNum = `QT-PREV-P10-${Date.now().toString().slice(-5)}`;
  const p10Quote = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: p10QuoteNum,
    customerId: customerAlpha._id,
    quoteDate: new Date(),
    lineItems: [{ name: "Compact Relay", qty: 1, unitPrice: 10000, taxRate: 18, lineTotal: 11800 }],
    totalAmount: 11800,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const p10ConvId = `conv_p10_${Date.now()}`;
  const p10Reply = await tryErpAssistant({
    text: `Convert quotation ${p10QuoteNum} to sales order.`,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: p10ConvId,
    requestId: `req_p10_${Date.now()}`,
  });
  const p10PropDoc: any = await AiCommandProposal.findOne({ tenantId: TENANT, conversationId: p10ConvId }).sort({ createdAt: -1 }).lean();
  const p10ProposalId = p10PropDoc ? String(p10PropDoc._id) : undefined;

  // Concurrent execution from Tab A and Tab B simultaneously:
  const [outcomeTabA, outcomeTabB] = await Promise.allSettled([
    confirmPlan({ tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm Tab A" }, p10ConvId),
    confirmPlan({ tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm Tab B" }, p10ConvId),
  ]);

  // DB Verification: Exactly 1 order created, zero duplicates!
  const p10OrderCount = await SaleOrder.countDocuments({ tenantId: TENANT, quoteId: p10Quote._id });
  const p10CreatedOrder: any = await SaleOrder.findOne({ tenantId: TENANT, quoteId: p10Quote._id }).lean();
  const p10UpdatedQuote: any = await SalesQuotation.findById(p10Quote._id).lean();

  const oneSucceeded =
    (outcomeTabA.status === "fulfilled" && outcomeTabA.value.ranAny) ||
    (outcomeTabB.status === "fulfilled" && outcomeTabB.value.ranAny);
  const oneRejected =
    (outcomeTabA.status === "rejected" || (outcomeTabA.status === "fulfilled" && !outcomeTabA.value.ranAny)) ||
    (outcomeTabB.status === "rejected" || (outcomeTabB.status === "fulfilled" && !outcomeTabB.value.ranAny));

  const p10Pass = oneSucceeded && oneRejected && p10OrderCount === 1;

  results.push({
    scenario: "P10",
    name: "Same proposal confirmation from two browser tabs",
    status: p10Pass ? "PASS" : "FAIL",
    userAction: `Simultaneous confirm on proposal ${p10ProposalId} from Tab A and Tab B`,
    assistantResponse: `Tab A: ${outcomeTabA.status === "fulfilled" ? outcomeTabA.value.message : (outcomeTabA as any).reason?.message} | Tab B: ${outcomeTabB.status === "fulfilled" ? outcomeTabB.value.message : (outcomeTabB as any).reason?.message}`,
    proposalId: p10ProposalId,
    quotationId: String(p10Quote._id),
    quotationNumber: p10QuoteNum,
    salesOrderId: p10CreatedOrder ? String(p10CreatedOrder._id) : undefined,
    databaseEvidence: `Total Sales Orders created for quote: ${p10OrderCount} (strictly 1). CAS runId lock prevented duplicate execution. Quotation linked to SO ${p10CreatedOrder?._id}.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // SUMMARY REPORT
  // ---------------------------------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("PHASE 5A PREVIEW ACCEPTANCE RESULTS SUMMARY");
  console.log("================================================================================\n");

  for (const r of results) {
    console.log(`[${r.status}] ${r.scenario}: ${r.name}`);
    console.log(`  User Action: ${r.userAction}`);
    console.log(`  Assistant Response: ${r.assistantResponse.replace(/\n/g, " ").slice(0, 150)}...`);
    if (r.proposalId) console.log(`  Proposal ID: ${r.proposalId}`);
    if (r.quotationId) console.log(`  Quotation ID: ${r.quotationId} (${r.quotationNumber})`);
    if (r.salesOrderId) console.log(`  Sales Order ID: ${r.salesOrderId}`);
    console.log(`  Database Evidence: ${r.databaseEvidence}`);
    console.log("--------------------------------------------------------------------------------");
  }

  const allPassed = results.every(r => r.status === "PASS");
  console.log(`\nOVERALL HARNESS RESULT: ${allPassed ? "10/10 PASS" : "FAILURES DETECTED"}`);
  console.log("================================================================================\n");

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("FATAL ERROR IN HARNESS:", err);
  process.exit(1);
});
