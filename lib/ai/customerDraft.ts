import mongoose from "mongoose";
import Customer from "@/models/sales/Customer";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import { ErpToolError, escapeRegex, requireSalesAccess } from "./erpQuery";
import { normalizeErpText } from "./erpIntent";
import { findCustomerDuplicates } from "./customerDuplicates";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";

type Scope = { tenantId: string; userId: string; role: string; conversationId: string };

export interface CustomerDraftParams {
  name?: string;
  is_company?: boolean;
  email?: string;
  phone?: string;
  mobile?: string;
  gstin?: string;
  pan?: string;
  currency?: string;
  conversationId: string;
  executing?: boolean;
}

export function validateCustomerPhone(phone: string): boolean {
  const cleaned = phone.replace(/[\s+-]/g, "");
  return /^\d{7,15}$/.test(cleaned);
}

export function validateCustomerEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function validateCustomerGstin(gstin: string): boolean {
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin.toUpperCase());
}

export function validateCustomerPan(pan: string): boolean {
  return /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan.toUpperCase());
}

const COMPANY_WORD = String.raw`(?:company|business|firm|enterprise|corporate)`;
const COMPANY_SEGMENT = new RegExp(String.raw`^(?:(?:customer\s+)?type\s*(?:is|:|=)?\s*)?(?:an?\s+)?${COMPANY_WORD}(?:\s+(?:customer|client|type))?$`, "i");
const COMPANY_PHRASE = new RegExp(String.raw`\b(?:is|as|it'?s|make\s+it|type\s*(?:is|:|=)?)\s+(?:an?\s+)?${COMPANY_WORD}\b`, "i");
// Report/record vocabulary: a sentence about these is an ERP question, not a customer's name.
const ERP_RECORD_WORDS = /\b(?:invoices?|quotes?|quotations?|orders?|payments?|bills?|reports?|statistics|stats|summary|count|revenue|profit|ledgers?|receivables?)\b/i;

export function extractCustomerFields(text: string): Partial<CustomerDraftParams> {
  const q = normalizeErpText(text).trim();
  const fields: Partial<CustomerDraftParams> = {};
  // "Change Arun's email to …" edits another record; nothing here belongs to the draft.
  if (/\b(?:change|update|set|edit|modify)\b.*\b\w+(?:'s|’s)\s/i.test(q)) return fields;
  // Questions ("what's the company name?", "how is our business doing?") never supply a name or a type.
  const isQuestion = /\?\s*$/.test(q) || /^(?:how|what|what's|which|who|when|where|why|is|are|do|does|can|could|show|list|tell|give)\b/i.test(q);
  const segments = q.split(/[,;\n]/).map(s => s.trim().replace(/[.!]$/, ""));

  // Check customer type: only an explicit statement, never a passing mention of "company" or "business".
  if (!isQuestion && /\b(?:individual|person|sole\s+proprietor(?:ship)?)\b/i.test(q)) {
    fields.is_company = false;
  } else if (!isQuestion && (segments.some(s => COMPANY_SEGMENT.test(s)) || COMPANY_PHRASE.test(q) || /\b(?:pvt\.?\s+ltd|ltd|llp|corp)\b/i.test(q))) {
    fields.is_company = true;
  }

  // Check email
  const emailMatch = q.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,})\b/);
  if (emailMatch) {
    fields.email = emailMatch[1].toLowerCase();
  }

  // Check phone / mobile
  // "phone number is 98…" / "mobile no. 98…": the capture must start at the number, not at a space.
  const explicitPhone = q.match(/\b(?:phone|mobile|tel|contact)(?:\s+(?:number|no\.?))?\s*(?:is|:|=)?\s*([+0-9][+0-9\s-]{0,24})/i);
  if (explicitPhone) {
    const raw = explicitPhone[1].trim();
    if (validateCustomerPhone(raw)) {
      fields.phone = raw;
      fields.mobile = raw;
    } else {
      throw new ErpToolError("BUSINESS_RULE", `Phone number "${raw}" is invalid. Please supply a valid 7–15 digit phone number.`);
    }
  } else {
    // Pure phone number (e.g. "123456788" or "+919876543210")
    const standaloneNum = q.match(/^\+?[0-9\s-]{7,18}$/);
    if (standaloneNum) {
      const raw = standaloneNum[0].trim();
      if (validateCustomerPhone(raw)) {
        fields.phone = raw;
        fields.mobile = raw;
      } else {
        throw new ErpToolError("BUSINESS_RULE", `Phone number "${raw}" is invalid. Please supply a valid 7–15 digit phone number.`);
      }
    }
  }

  // Check GSTIN
  const gstinMatch = q.match(/\bgstin\s*(?:is|:|=)?\s*([0-9A-Za-z]{15})\b/i);
  if (gstinMatch) {
    const raw = gstinMatch[1].toUpperCase();
    if (validateCustomerGstin(raw)) fields.gstin = raw;
    else throw new ErpToolError("BUSINESS_RULE", `GSTIN "${raw}" is invalid. GSTIN must be a valid 15-character Indian GST identifier.`);
  }

  // Check PAN
  const panMatch = q.match(/\bpan\s*(?:is|:|=)?\s*([0-9A-Za-z]{10})\b/i);
  if (panMatch) {
    const raw = panMatch[1].toUpperCase();
    if (validateCustomerPan(raw)) fields.pan = raw;
    else throw new ErpToolError("BUSINESS_RULE", `PAN "${raw}" is invalid. PAN must be a valid 10-character Indian PAN identifier.`);
  }

  // Check name
  const nameExplicit = q.match(/\b(?:names?|named|customer\s+names?|customer\s+named)\b\s*(?:is|:|=)?\s*([^,.\n]+?)(?=\s*(?:,|\band\b|\bwith\b|\bphone\b|\bemail\b|\btype\b|$))/i);
  if (isQuestion) {
    // no name from a question
  } else if (nameExplicit) {
    fields.name = nameExplicit[1].trim().replace(/^['"]|['"]$/g, "");
  } else if (/\b(?:customer|client)\b/i.test(q)) {
    const afterCustomer = q.match(/\b(?:create|make|add|new|draft|prepare|register)\s+(?:an?\s+)?(?:new\s+)?(?:customer|client)\s+(?:(?:named|names|name|called|for)\s+)?([^,.\n]+?)(?=\s*(?:,|\band\b|\bwith\b|\bphone\b|\bemail\b|\btype\b|$))/i);
    if (afterCustomer) {
      fields.name = afterCustomer[1].trim().replace(/^['"]|['"]$/g, "");
    }
  } else if (!q.includes("confirm") && !q.includes("cancel")) {
    // A bare name, alone ("Kishore K") or beside other details ("Kishore K, individual, 98…"): the one segment
    // that is not a type, contact detail, or a question/command.
    const name = q.split(/,|;|\n/).map(s => s.trim().replace(/^name\s+(?:is\s+)?/i, "").replace(/[.!]$/, "")).find(s =>
      /^[A-Za-z0-9\s.&'-]{2,80}$/.test(s) && /[A-Za-z]/.test(s) && !/^\+?[0-9\s-]+$/.test(s) && !ERP_RECORD_WORDS.test(s) &&
      !/^(?:an?\s+)?(?:individual|person|company|business|firm|enterprise|corporate|sole\s+proprietor(?:ship)?)$/i.test(s) &&
      !/\b(?:phone|mobile|tel|contact|email|gstin|pan|type)\b/i.test(s) &&
      !/^(?:yes|no|ok|okay|confirm|save|cancel|how|what|which|who|when|where|why|show|list|find|get|is|are|do|does|can|please|create|make|add)\b/i.test(s));
    if (name) fields.name = name;
  }

  return fields;
}

export function customerDraftSummary(params: CustomerDraftParams): string {
  const typeStr = params.is_company === true ? "Company" : params.is_company === false ? "Individual" : "Not specified";
  const missing: string[] = [];
  if (!params.name) missing.push("customer name");
  if (params.is_company === undefined) missing.push("customer type (Individual or Company)");

  let msg = `Customer draft — not saved:\n\nName: ${params.name || "Missing"}\nType: ${typeStr}`;
  if (params.phone) msg += `\nPhone: ${params.phone}`;
  if (params.email) msg += `\nEmail: ${params.email}`;
  if (params.gstin) msg += `\nGSTIN: ${params.gstin}`;
  if (params.pan) msg += `\nPAN: ${params.pan}`;

  if (missing.length > 0) {
    msg += `\n\nMissing details: please provide ${missing.join(" and ")}.`;
  } else {
    msg += `\n\nConfirm customer to save, or cancel customer.`;
  }

  return msg;
}

/**
 * A complete draft that looks like an existing customer in this workspace lists the match, so "confirm customer" is an
 * explicit choice to create a separate one. Read-only; drafts without a likely match are unchanged.
 */
async function withDuplicateWarning(summary: string, params: CustomerDraftParams, tenantId: string) {
  if (!params.name || params.is_company === undefined) return summary;
  const matches = (await findCustomerDuplicates(params, tenantId)).filter((m) => !m.differs);
  if (!matches.length) return summary;
  return `${summary}\n\nPossible existing customer in your workspace:\n${matches.slice(0, 3).map((m) => m.line).join("\n")}\nIf you mean this existing customer, cancel customer. Confirm customer only to create a separate new one.`;
}

export async function prepareCustomerDraft(scope: Scope, text: string, requestId: string) {
  requireSalesAccess(scope.role);
  const extracted = extractCustomerFields(text);
  const name = extracted.name || "";

  const params: CustomerDraftParams = {
    name,
    is_company: extracted.is_company,
    email: extracted.email,
    phone: extracted.phone,
    mobile: extracted.mobile,
    gstin: extracted.gstin,
    pan: extracted.pan,
    currency: "INR",
    conversationId: scope.conversationId,
  };

  const summary = await withDuplicateWarning(customerDraftSummary(params), params, scope.tenantId);
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);

  const proposal = await AiCommandProposal.create({
    tenantId: scope.tenantId,
    userId: scope.userId,
    module: "sales",
    actionType: "create_customer_draft",
    destructive: false,
    params,
    preview: { ...params },
    summary,
    status: A.PROPOSED,
    expiresAt,
  });

  const missingFields: string[] = [];
  if (!params.name) missingFields.push("name");
  if (params.is_company === undefined) missingFields.push("type");

  return {
    proposalId: String(proposal._id),
    name: params.name,
    isCompany: params.is_company,
    phone: params.phone,
    email: params.email,
    missingFields,
    message: summary,
  };
}

export async function updateCustomerDraft(scope: Scope, proposalId: string, text: string, requestId: string) {
  requireSalesAccess(scope.role);
  const proposal = await AiCommandProposal.findOne({
    _id: proposalId,
    tenantId: scope.tenantId,
    userId: scope.userId,
    status: A.PROPOSED,
    "params.executing": { $ne: true },
  });

  if (!proposal) throw new ErpToolError("NOT_FOUND", "No active customer draft found in this conversation.");

  const currentParams = (proposal.params || {}) as unknown as CustomerDraftParams;
  const extracted = extractCustomerFields(text);

  const updatedParams: CustomerDraftParams = {
    ...currentParams,
    ...(extracted.name ? { name: extracted.name } : {}),
    ...(extracted.is_company !== undefined ? { is_company: extracted.is_company } : {}),
    ...(extracted.email ? { email: extracted.email } : {}),
    ...(extracted.phone ? { phone: extracted.phone, mobile: extracted.mobile || extracted.phone } : {}),
    ...(extracted.gstin ? { gstin: extracted.gstin } : {}),
    ...(extracted.pan ? { pan: extracted.pan } : {}),
  };

  const summary = await withDuplicateWarning(customerDraftSummary(updatedParams), updatedParams, scope.tenantId);
  proposal.params = updatedParams as unknown as Record<string, unknown>;
  proposal.preview = { ...updatedParams } as unknown as Record<string, unknown>;
  proposal.summary = summary;
  await proposal.save();

  const missingFields: string[] = [];
  if (!updatedParams.name) missingFields.push("name");
  if (updatedParams.is_company === undefined) missingFields.push("type");

  return {
    proposalId: String(proposal._id),
    name: updatedParams.name,
    isCompany: updatedParams.is_company,
    phone: updatedParams.phone,
    email: updatedParams.email,
    missingFields,
    message: summary,
  };
}

export async function confirmCustomerDraft(scope: Scope, proposalId: string) {
  requireSalesAccess(scope.role);
  const proposal = await AiCommandProposal.findOne({
    _id: proposalId,
    tenantId: scope.tenantId,
    userId: scope.userId,
    actionType: "create_customer_draft",
    "params.conversationId": scope.conversationId,
  });

  if (!proposal) throw new ErpToolError("NOT_FOUND", "This customer draft is no longer available (it may have expired). No customer was created; please start a new draft.");

  if (proposal.status === A.PROPOSED && (proposal.params as any)?.executing !== true && proposal.expiresAt.getTime() <= Date.now()) {
    await AiCommandProposal.updateOne({ _id: proposal._id, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.EXPIRED } });
    throw new ErpToolError("CONFIRMATION_EXPIRED", "This customer draft has expired and was not saved. Please start a new draft.", 409);
  }

  // Idempotency check: if already executed, return existing persisted customer
  if (proposal.status === A.EXECUTED && proposal.resultRef) {
    const existing = await Customer.findOne({ _id: proposal.resultRef, tenantId: scope.tenantId }).lean();
    if (existing) {
      return {
        customerId: String(existing._id),
        name: (existing as any).header?.name,
        isCompany: (existing as any).header?.is_company,
        route: "/sales/customers",
      };
    }
  }

  if (proposal.status !== A.PROPOSED) {
    throw new ErpToolError("BUSINESS_RULE", `This customer draft is ${proposal.status} and cannot be saved.`);
  }

  // Atomic execution lock
  const locked = await AiCommandProposal.findOneAndUpdate(
    { _id: proposalId, status: A.PROPOSED, expiresAt: { $gt: new Date() }, "params.executing": { $ne: true } },
    { $set: { "params.executing": true } },
    { new: true }
  );

  if (!locked) {
    const latest = await AiCommandProposal.findById(proposalId).lean();
    if (latest?.status === A.EXECUTED && latest?.resultRef) {
      const existing = await Customer.findOne({ _id: latest.resultRef, tenantId: scope.tenantId }).lean();
      if (existing) {
        return {
          customerId: String(existing._id),
          name: (existing as any).header?.name,
          isCompany: (existing as any).header?.is_company,
          route: "/sales/customers",
        };
      }
    }
    throw new ErpToolError("BUSINESS_RULE", "This customer creation is already being processed.");
  }

  const params = (locked.params || {}) as unknown as CustomerDraftParams;
  if (!params.name || !params.name.trim()) {
    await AiCommandProposal.updateOne({ _id: proposalId }, { $unset: { "params.executing": "" } });
    throw new ErpToolError("MISSING_FIELD", "Please provide a customer name before saving.");
  }

  const isCompany = params.is_company ?? false;
  const name = params.name.trim();

  // Create real customer. The id is fixed up front so a failed create can be checked: absent → safe to retry.
  const customerId = new mongoose.Types.ObjectId();
  let doc: any;
  try {
    doc = await createDraftCustomer(customerId, scope, params, name, isCompany);
  } catch {
    const exists = await Customer.exists({ _id: customerId, tenantId: scope.tenantId }).catch(() => undefined);
    if (exists === null) {
      await AiCommandProposal.updateOne({ _id: proposalId }, { $unset: { "params.executing": "" } });
      throw new ErpToolError("ACTION_FAILED", `Customer "${name}" was NOT saved because the database write failed. Your draft is kept — reply "confirm customer" to retry or "cancel customer".`, 409);
    }
    if (!exists) {
      // Unknown outcome: keep the lock so a retry can never create a second record.
      throw new ErpToolError("ACTION_UNCERTAIN", `Saving customer "${name}" could not be confirmed. It will not be retried automatically; please check the Customers page.`, 409);
    }
    doc = await Customer.findOne({ _id: customerId, tenantId: scope.tenantId });
  }

  try {
    await CrmAuditLog.create({
      tenantId: scope.tenantId,
      user_id: scope.userId,
      action: "created",
      record_type: "Customer",
      record_id: doc._id,
      new_value: `${name} (${isCompany ? "Company" : "Individual"})`,
    });

    locked.status = A.EXECUTED;
    locked.resultRef = String(doc._id);
    locked.executedAt = new Date();
    await locked.save();
  } catch {
    // The customer exists; say so. The draft stays locked, so a retry cannot create a second record.
    throw new ErpToolError("ACTION_PARTIAL", `Customer "${name}" WAS saved, but its audit record or draft status could not be recorded. Do not create it again; please ask an administrator to review the audit log.`, 409);
  }

  return {
    customerId: String(doc._id),
    name: doc.header.name,
    isCompany: doc.header.is_company,
    route: "/sales/customers",
  };
}

function createDraftCustomer(_id: mongoose.Types.ObjectId, scope: Scope, params: CustomerDraftParams, name: string, isCompany: boolean) {
  return Customer.create({
    _id,
    tenantId: scope.tenantId,
    createdBy: scope.userId,
    header: {
      name,
      is_company: isCompany,
      displayName: name,
      firstName: !isCompany ? name.split(" ")[0] : undefined,
      lastName: !isCompany ? (name.split(" ").slice(1).join(" ") || undefined) : undefined,
      companyName: isCompany ? name : undefined,
    },
    contact_details: {
      email: params.email || undefined,
      phone: params.phone || undefined,
      mobile: params.mobile || params.phone || undefined,
    },
    gstin: params.gstin || undefined,
    pan: params.pan || undefined,
    currency: params.currency || "INR",
  });
}

export async function cancelCustomerDraft(scope: Scope, proposalId: string) {
  requireSalesAccess(scope.role);
  await AiCommandProposal.updateOne(
    { _id: proposalId, tenantId: scope.tenantId, userId: scope.userId, status: A.PROPOSED, "params.executing": { $ne: true } },
    { $set: { status: A.REJECTED } }
  );
  return "Customer draft cancelled. No customer record was created.";
}
