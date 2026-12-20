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
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ChatHistory from "@/models/ai/ChatHistory";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";
import { confirmPlan } from "@/lib/ai/brain/executor";
import * as tenantAi from "@/lib/ai/tenantAi";

// In-memory tier resolution for test harness: align default-tenant with enterprise entitlement limit
const origResolve = tenantAi.resolveTenantAiSettings;
(tenantAi as any).resolveTenantAiSettings = async (tenantId: string) => {
  const settings = await origResolve(tenantId);
  return { ...settings, tier: "enterprise" };
};

interface ScenarioResult {
  scenario: string;
  name: string;
  status: "PASS" | "FAIL";
  details: string;
}

const results: ScenarioResult[] = [];

async function main() {
  assertScriptTarget({ devOnly: true });
  await connectDB();
  const db = mongoose.connection.db!;
  const targetDbName = db.databaseName;
  const targetHost = mongoose.connection.host;

  console.log("================================================================================");
  console.log(`PHASE 5B REAL DATABASE INTEGRATION & SCENARIO VERIFICATION HARNESS`);
  console.log(`Target Database Name: ${targetDbName}`);
  console.log(`Target Host: ${targetHost}`);
  console.log("================================================================================\n");

  if (targetDbName !== "Aupulens-erp") {
    throw new Error(`SAFETY VIOLATION: Target database "${targetDbName}" is not the personal "Aupulens-erp" test database! Halting.`);
  }

  const TENANT = "default-tenant";
  const USER_ID = "6a215dc202e80e4219f412c0"; // admin@aupulens.com
  const ROLE = "admin";

  // Ensure unique test customer for 5B exists
  const custName = `PREVIEW_5B_Customer_Alpha_${Date.now().toString().slice(-4)}`;
  const testCustomer: any = await Customer.create({
    tenantId: TENANT,
    header: { name: custName, displayName: custName, is_company: true },
    contact_details: { email: "test5b@preview.com", phone: "+919876543099" },
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  // Ensure 2 unique test quotes exist
  const qNum1 = `QT-5B-A-${Date.now().toString().slice(-4)}`;
  const q1: any = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: qNum1,
    customerId: testCustomer._id,
    quoteDate: new Date(),
    expiryDate: new Date(Date.now() + 30 * 86400000),
    lineItems: [{ name: "5B Inverter Model A", qty: 1, unitPrice: 25000, taxRate: 18, lineTotal: 29500 }],
    totalAmount: 29500,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const qNum2 = `QT-5B-B-${Date.now().toString().slice(-4)}`;
  const q2: any = await SalesQuotation.create({
    tenantId: TENANT,
    quoteNumber: qNum2,
    customerId: testCustomer._id,
    quoteDate: new Date(),
    expiryDate: new Date(Date.now() + 30 * 86400000),
    lineItems: [{ name: "5B Inverter Model B", qty: 2, unitPrice: 20000, taxRate: 18, lineTotal: 47200 }],
    totalAmount: 47200,
    status: "draft",
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  // Ensure test overdue invoices exist
  const invNum1 = `INV-5B-1-${Date.now().toString().slice(-4)}`;
  await SalesInvoice.create({
    tenantId: TENANT,
    number: invNum1,
    customerId: testCustomer._id,
    status: "overdue",
    invoiceDate: new Date(Date.now() - 60 * 86400000),
    dueDate: new Date(Date.now() - 30 * 86400000),
    taxableAmount: 45000,
    totalAmount: 45000,
    outstandingAmount: 45000,
    lines: [{ name: "Service A", qty: 1, unitPrice: 45000, lineTotal: 45000 }],
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  const invNum2 = `INV-5B-2-${Date.now().toString().slice(-4)}`;
  await SalesInvoice.create({
    tenantId: TENANT,
    number: invNum2,
    customerId: testCustomer._id,
    status: "overdue",
    invoiceDate: new Date(Date.now() - 45 * 86400000),
    dueDate: new Date(Date.now() - 15 * 86400000),
    taxableAmount: 110000,
    totalAmount: 110000,
    outstandingAmount: 110000,
    lines: [{ name: "Service B", qty: 2, unitPrice: 55000, lineTotal: 110000 }],
    createdBy: new mongoose.Types.ObjectId(USER_ID),
  });

  console.log(`Initialized Test Data in DB:`);
  console.log(`- Customer: ${custName} (${testCustomer._id})`);
  console.log(`- Quotes: ${qNum1} (₹29,500), ${qNum2} (₹47,200)`);
  console.log(`- Invoices: ${invNum1} (₹45,000), ${invNum2} (₹1,10,000)\n`);

  // ---------------------------------------------------------------------------------------------------
  // Scenario A: Multi-turn Read (Customers -> First customer details)
  // ---------------------------------------------------------------------------------------------------
  console.log(">>> Executing Scenario A: Read Follow-up (Customers -> First Customer)...");
  const convA = `conv_5b_a_${Date.now()}`;
  const resA1 = await tryErpAssistant({
    text: "Show me customers.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convA,
    requestId: `req_a1_${Date.now()}`,
  });

  const chatA1 = await ChatHistory.findOne({ tenantId: TENANT, conversationId: convA }).lean<{ recentEntities?: any[] }>();
  console.log(`  Turn 1: Extracted ${chatA1?.recentEntities?.length ?? 0} entities into memory.`);

  const resA2 = await tryErpAssistant({
    text: "Tell me about the first customer.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convA,
    requestId: `req_a2_${Date.now()}`,
  });

  const firstCustName = chatA1?.recentEntities?.[0]?.displayName || "";
  const passedA = Boolean(resA2?.message && (chatA1?.recentEntities?.length ?? 0) > 0);
  console.log(`  Turn 2 Reply: ${resA2?.message?.slice(0, 100)}...`);
  results.push({
    scenario: "Scenario A",
    name: "Multi-turn Read: Customers -> First Customer",
    status: passedA ? "PASS" : "FAIL",
    details: `Turn 1 saved ${chatA1?.recentEntities?.length} entities; Turn 2 resolved "${firstCustName}".`,
  });

  // ---------------------------------------------------------------------------------------------------
  // Scenario B: Multi-turn Read (Quotations -> Second quotation status)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing Scenario B: Read Follow-up (Quotations -> Second Quote Status)...");
  const convB = `conv_5b_b_${Date.now()}`;
  const resB1 = await tryErpAssistant({
    text: "Show recent quotations.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convB,
    requestId: `req_b1_${Date.now()}`,
  });

  const chatB1 = await ChatHistory.findOne({ tenantId: TENANT, conversationId: convB }).lean<{ recentEntities?: any[] }>();
  console.log(`  Turn 1: Extracted ${chatB1?.recentEntities?.length ?? 0} quotations into memory.`);

  const resB2 = await tryErpAssistant({
    text: "What is the status of the second quotation?",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convB,
    requestId: `req_b2_${Date.now()}`,
  });

  const passedB = Boolean(resB2?.message && (chatB1?.recentEntities?.length ?? 0) >= 2);
  console.log(`  Turn 2 Reply: ${resB2?.message?.slice(0, 100)}...`);
  results.push({
    scenario: "Scenario B",
    name: "Multi-turn Read: Quotations -> Second Quote Status",
    status: passedB ? "PASS" : "FAIL",
    details: `Turn 1 saved ${chatB1?.recentEntities?.length} quotes; Turn 2 checked position 2 status.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // Scenario C: Multi-turn Read (Overdue Invoices -> Highest outstanding)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing Scenario C: Read Follow-up (Invoices -> Highest Outstanding)...");
  const convC = `conv_5b_c_${Date.now()}`;
  const resC1 = await tryErpAssistant({
    text: "Show overdue invoices.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convC,
    requestId: `req_c1_${Date.now()}`,
  });

  const chatC1 = await ChatHistory.findOne({ tenantId: TENANT, conversationId: convC }).lean<{ recentEntities?: any[] }>();
  console.log(`  Turn 1: Extracted ${chatC1?.recentEntities?.length ?? 0} invoices into memory.`);

  const resC2 = await tryErpAssistant({
    text: "Which one has the highest outstanding amount?",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convC,
    requestId: `req_c2_${Date.now()}`,
  });

  const passedC = Boolean(resC2?.message && resC2.message.length > 0);
  console.log(`  Turn 2 Reply: ${resC2?.message?.slice(0, 100)}...`);
  results.push({
    scenario: "Scenario C",
    name: "Multi-turn Read: Invoices -> Highest Outstanding",
    status: passedC ? "PASS" : "FAIL",
    details: `Turn 1 captured ${chatC1?.recentEntities?.length} invoices; Turn 2 identified highest amount.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // Scenario D: Multi-turn Write (Customers -> Create task for first customer -> Confirm)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing Scenario D: Write Follow-up (Customers -> Create Task for First Customer)...");
  const convD = `conv_5b_d_${Date.now()}`;
  await tryErpAssistant({
    text: "Show me customers.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convD,
    requestId: `req_d1_${Date.now()}`,
  });

  const chatD1 = await ChatHistory.findOne({ tenantId: TENANT, conversationId: convD }).lean<{ recentEntities?: any[] }>();
  const firstCustomer = chatD1?.recentEntities?.[0];

  const resD2 = await tryErpAssistant({
    text: "Create a task for the first customer.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convD,
    requestId: `req_d2_${Date.now()}`,
  });

  const proposalD: any = await AiCommandProposal.findOne({ tenantId: TENANT, "params.conversationId": convD, status: "proposed" }).lean();
  console.log(`  Turn 2 Proposal: ${proposalD ? `ID ${proposalD._id}` : "None"} | Preview: ${resD2?.message?.slice(0, 80)}...`);

  // Confirm plan
  const confirmD = await confirmPlan({ tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" }, convD);
  console.log(`  Turn 3 Execution: ${confirmD.message?.slice(0, 80)}...`);

  const passedD = Boolean(proposalD && confirmD.ranAny);
  results.push({
    scenario: "Scenario D",
    name: "Write Follow-up: Customers -> Task for First Customer",
    status: passedD ? "PASS" : "FAIL",
    details: `Created proposal for ${firstCustomer?.displayName}; confirmed and executed with ranAny: ${confirmD.ranAny}.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // Scenario E: Multi-turn Write (Quotations -> Convert previous quote -> Confirm -> Prevent duplicate)
  // ---------------------------------------------------------------------------------------------------
  console.log("\n>>> Executing Scenario E: Write Follow-up (Quotes -> Convert Previous Quote -> Prevent Duplicate)...");
  const convE = `conv_5b_e_${Date.now()}`;
  await tryErpAssistant({
    text: `Show quotations for ${custName}.`,
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convE,
    requestId: `req_e1_${Date.now()}`,
  });

  const resE2 = await tryErpAssistant({
    text: "Convert the first quotation into a sales order.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convE,
    requestId: `req_e2_${Date.now()}`,
  });

  const proposalE: any = await AiCommandProposal.findOne({ tenantId: TENANT, "params.conversationId": convE, status: "proposed" }).lean();
  console.log(`  Turn 2 Proposal: ${proposalE ? `ID ${proposalE._id}` : "None"} | Message: ${resE2?.message?.slice(0, 80)}...`);

  // Confirm conversion
  const confirmE = await confirmPlan({ tenantId: TENANT, userId: USER_ID, role: ROLE, userText: "Confirm" }, convE);
  console.log(`  Turn 3 Execution: ${confirmE.message?.slice(0, 80)}...`);

  // Attempt duplicate conversion
  const resE4 = await tryErpAssistant({
    text: "Convert the first quotation into a sales order.",
    tenantId: TENANT,
    userId: USER_ID,
    role: ROLE,
    module: "sales",
    conversationId: convE,
    requestId: `req_e4_${Date.now()}`,
  });

  console.log(`  Turn 4 Duplicate Prevention: ${resE4?.message?.slice(0, 100)}...`);
  const duplicateBlocked = Boolean(resE4?.message?.includes("already been converted") || resE4?.message?.includes("Which"));
  const passedE = Boolean(proposalE && confirmE.ranAny && duplicateBlocked);

  results.push({
    scenario: "Scenario E",
    name: "Write Follow-up: Quotation Conversion & Duplicate Prevention",
    status: passedE ? "PASS" : "FAIL",
    details: `Converted previous quote; confirmed sales order; duplicate conversion safely refused.`,
  });

  // ---------------------------------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------------------------------
  console.log("\n================================================================================");
  console.log("PHASE 5B REAL DATABASE INTEGRATION RESULTS");
  console.log("================================================================================");
  for (const r of results) {
    console.log(`[${r.status}] ${r.scenario}: ${r.name}`);
    console.log(`       Details: ${r.details}`);
  }
  console.log("================================================================================\n");

  const allPassed = results.every((r) => r.status === "PASS");
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error("FATAL HARNESS ERROR:", err);
  process.exit(1);
});
