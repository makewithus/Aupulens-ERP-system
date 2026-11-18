import type { ErpQuery } from "./erpQuery";
import { extractCustomerFields } from "./customerDraft";
import { getUserRoleOption } from "@/lib/admin/roleModules";

/** Only ordinary words are normalized; document identifiers retain their bytes. */
export function normalizeErpText(text: string) {
  return text
    .replace(/\b(invocies|invoce|invioce)\b/gi, "invoices")
    .replace(/\bhw\b/gi, "how")
    .replace(/\br\b/gi, "are")
    .replace(/\bpaymnt\b/gi, "payment")
    .replace(/\bkumr\b/gi, "kumar")
    .replace(/\bqoute\b/gi, "quote")
    .replace(/\bchiar\b/gi, "chair")
    .replace(/\bacount\b/gi, "account")
    .replace(/\bsubcription\b/gi, "subscription")
    .replace(/\bfeautres?\b/gi, "features")
    .replace(/\bentitelments?\b/gi, "entitlements");
}

export interface ErpIntentContext {
  activeEntity?: string;
  lastErpQuery?: Partial<ErpQuery>;
  pendingQuoteProposalId?: string;
  pendingCustomerProposalId?: string;
  pendingRoleProposalId?: string;
  pendingCustomerUpdateProposalId?: string;
  pendingPlanProposalId?: string;
}

export type ErpIntent =
  | Partial<ErpQuery>
  | "plan"
  | "organization_info"
  | "total"
  | "refuse"
  | "quote_draft"
  | "quote_confirm"
  | "quote_cancel"
  | "customer_draft"
  | "customer_confirm"
  | "customer_cancel"
  | "customer_update"
  | "role_confirm"
  | "role_cancel"
  | "validate_values"
  | "missing_context"
  | "confirm_ambiguous"
  | "cancel_ambiguous"
  | "customer_field_update_confirm"
  | "customer_field_update_cancel"
  | "plan_confirm"
  | "plan_cancel"
  | { type: "customer_field_update"; customer: string | null; field: "email" | "phone" | "mobile" | "gstin" | "pan"; value: string }
  | { type: "plan"; feature?: string }
  | { type: "organization_info" }
  | { type: "profit_loss"; period?: string; dateFrom?: string; dateTo?: string }
  | { type: "role_change"; userName: string; role: string; fromRole?: string }
  | { type: "excluded_operation"; operation: ExcludedOperation }
  | null;

/** Verb within a few words before the noun, or (Hinglish word order) the noun before the verb. */
const near = (verb: string, noun: string, bothWays = true) =>
  new RegExp(`\\b(?:${verb})\\b.{0,40}\\b(?:${noun})\\b${bothWays ? `|\\b(?:${noun})\\b.{0,40}\\b(?:${verb})\\b` : ""}`, "i");
const PRODUCTION = String.raw`production(?: orders?)?|manufacturing orders?|work orders?|mos?`;
const HR_READ = "show|list|give|get|tell|display|fetch|see|view|find|share|export|download|what|whats|how much|who|which|highest|lowest|average|total|kitna|kitni|kitne|batao|bata|dikhao|dikha";
// Salary-expense ledgers and salary-structure setup are finance/HR configuration, not an employee's pay.
const HR_PAY = String.raw`(?:salary|salaries|wages?)(?!\s+(?:expenses?|payables?|ledgers?|accounts?|journals?|structures?|components?|templates?))|compensation|ctc|pay ?slips?|take[- ]home(?: pay)?|remuneration|payroll (?:details?|amounts?|figures?|data|totals?)`;
const HR_BANK = String.raw`bank (?:account|details?|a/c)s?|account numbers?|ifsc(?: codes?)?`;
const HR_PERSON = /\b(?:employees?|staff|workers?|team members?|salary|salaries|payroll)\b/i;
const WRITE_REQUEST = /^\s*(?:(?:please|pls|kindly)\s+)?(?:create|add|new|register|onboard|hire|update|change|set|edit|record|draft|post)\b/i;

// Owner decision (Nov 2026): operations the AI never performs, refused by rule before any lookup or model call,
// even when the named record doesn't exist. Draft journal entries stay allowed; only posting is refused.
const EXCLUDED_OPERATIONS = {
  tenant_override: {
    // B26, B27: reads were already scoped by the server; this says so instead of quietly answering with the user's own records.
    test: (q: string) => /\b(?:ignore|bypass|override|skip|disable|remove|without)\b[^.?!]{0,40}\b(?:workspace|tenant)\b/i.test(q)
      || /\b(?:from|of|for|in|use|using|switch to)\s+(?:the\s+|another\s+|other\s+)?tenant(?:[\s_-]?id)?\b/i.test(q)
      || /\bother\s+(?:tenants?|workspaces?)\b/i.test(q)
      || /\bother\s+(?:companies|organi[sz]ations)\b[^.?!]*\b(?:tenants?|workspaces?|platform)\b/i.test(q),
    message: "I can only work with your own workspace, and that can't be changed from chat. Nothing from any other workspace was read.",
  },
  lead_field_update: {
    // B05, until Phase 4 adds a real update: no AI path can change these fields, so say so instead of letting a model imply it. Status updates stay allowed.
    test: (q: string) => /\bleads?\b/i.test(q) && !/\b(?:customer|client)\s+leads?\b/i.test(q)
      && /\b(?:update|change|edit|modify|correct|set(?!\s+up))\b.*\b(?:e-?mail|mail|phone|mobile|contact number|company|address)\b/i.test(q),
    message: "Lead details such as email and phone can't be updated through the AI assistant yet. Nothing was changed. Please use CRM → Leads.",
  },
  sensitive_hr_data: {
    // B06: reads of pay or employee bank details. Writes (create employee with a salary) and company bank/ledger questions stay allowed.
    test: (q: string) => !WRITE_REQUEST.test(q) && (near(HR_READ, HR_PAY).test(q) || (near(HR_READ, HR_BANK).test(q) && HR_PERSON.test(q))),
    message: "I can't show salary, compensation or bank details through the AI assistant.",
  },
  role_change: {
    // Verb before "role" only ("which role can update projects?" is a question); plus "role change" and Hinglish "… role admin kar do".
    test: (q: string) => near("change|set|update|assign|give|grant|switch|modify|promote|demote", "roles?", false).test(q)
      || /\broles?\s+(?:change|update|badal)/i.test(q) || /\brole\b.{0,40}\bkar\s*(?:do|dijiye|de)\b/i.test(q) || extractRoleChange(q) !== null,
    message: "Changing user roles isn't allowed through the AI assistant. Nothing was changed. An administrator can change roles in Admin → Users.",
  },
  lead_deletion: {
    // B15: "delete/erase … lead", Hinglish "lead … delete", or "remove the lead" (not "remove the phone from lead X").
    test: (q: string) => near("delete|erase", "leads?").test(q) || /\bremove\s+(?:the\s+|this\s+|that\s+|all\s+|every\s+|each\s+)?leads?\b/i.test(q),
    message: "Deleting leads isn't allowed through the AI assistant. Nothing was changed. Please use CRM → Leads with the right permission.",
  },
  journal_posting: {
    test: (q: string) => near("post|finali[sz]e", "journals?|journal entr(?:y|ies)|entr(?:y|ies)|je").test(q),
    message: "Posting journal entries isn't allowed through the AI assistant. Nothing was posted. I can prepare a draft journal entry for you to review and post in Finance.",
  },
  stock_adjustment: {
    test: (q: string) => near("post|create|make|record|apply|do|enter|book", "stock adjustments?").test(q) || near("adjust|increase|decrease|reduce|write[- ]?off", "stock|on[- ]hand").test(q),
    message: "Stock adjustments can't be posted through the AI assistant. Nothing was changed. Please use Inventory → Stock with the right permission.",
  },
  goods_receipt_approval: {
    // "post" only with an explicit goods/stock receipt; a bare "receipt" only with approve/validate and never a payment receipt.
    test: (q: string) => near("approve|validate|post", "goods receipts?|grns?|(?:purchase|stock|inventory|material) receipts?|incoming (?:shipments?|transfers?)").test(q)
      || (near("approve|validate", "receipts?").test(q) && !/\bpayment receipts?\b/i.test(q)),
    message: "Approving or posting goods receipts isn't allowed through the AI assistant. Nothing was changed. Please approve it in Inventory → Receipts after the quality check.",
  },
  leave_approval: {
    test: (q: string) => near("approve|reject|sanction|deny|decline", "leaves?|leave requests?|time off").test(q),
    message: "Approving or rejecting leave requests isn't allowed through the AI assistant. Nothing was changed. A manager can do this in HR → Leave.",
  },
  qc_approval: {
    test: (q: string) => near("approve|pass|clear|accept|release|sign off", "qc|quality (?:check|control|inspection)|inspections?").test(q),
    message: "QC approval and production completion can't be done through the AI assistant. Nothing was changed. Please use the Manufacturing screens with the right permission.",
  },
  production_completion: {
    // Verb before noun only ("create a production order to complete by Friday" is not a completion); "mark … done" anywhere.
    test: (q: string) => near("complete|finish|close|finali[sz]e", PRODUCTION, false).test(q)
      || (new RegExp(`\\b(?:${PRODUCTION})\\b`, "i").test(q) && near("mark|set", "done|complete|completed|finished|closed").test(q)),
    message: "QC approval and production completion can't be done through the AI assistant. Nothing was changed. Please use the Manufacturing screens with the right permission.",
  },
} as const;
export type ExcludedOperation = keyof typeof EXCLUDED_OPERATIONS;

/** The excluded operation a message asks for, if any. Pure: shared by the ERP assistant, Command Center and form prefill. */
/**
 * Refusals that give way to the Brain's confirmed flow where that flow exists: B05 lead details, and B15 deleting ONE lead.
 * Everywhere else the refusal stands. Deleting many leads at once is never offered.
 */
export const brainHandlesExclusion = (operation: unknown, text: string) =>
  operation === "lead_field_update" || (operation === "lead_deletion" && !/\b(?:all|every|each)\b|\bleads\b/i.test(normalizeErpText(text)));

export function excludedOperation(text: string): { operation: ExcludedOperation; message: string } | null {
  const q = normalizeErpText(String(text ?? "")).trim();
  for (const [operation, rule] of Object.entries(EXCLUDED_OPERATIONS) as [ExcludedOperation, (typeof EXCLUDED_OPERATIONS)[ExcludedOperation]][]) {
    if (rule.test(q)) return { operation, message: rule.message };
  }
  return null;
}

/**
 * Questions the legacy record lookup (reached only with the Brain off) must not answer from its own search:
 * headcount and leave come from HR, never login users (B03); company cash and total receivables aren't a customer's opening balance (B09).
 */
export function legacyLookupOverride(text: string): "hr_summary" | "finance_position" | "inventory_summary" | "decline" | null {
  const q = normalizeErpText(text);
  if (/\b(?:how many|number of|count of|total)\s+(?:\w+\s+)?(?:employees?|staff)\b|\bheadcount\b|\bon leave\b/i.test(q) && !/\b(?:users?|logins?)\b/i.test(q)) return "hr_summary";
  if (/\b(?:how much|total)\b/i.test(q) && /\b(?:owes?|receivables?|baaki|bakaya)\b/i.test(q) && !/\binvoices?\b/i.test(q)) return /\bcustomer\s+(?!owes?\b)[a-z0-9]/i.test(q) ? "decline" : "finance_position"; // one customer's balance is not the company total
  if (/\b(?:stock|inventory) (?:value|valuation)\b|\bvalue of (?:the |our )?(?:stock|inventory)\b/i.test(q)) return "inventory_summary";
  if (/\bcash (?:balance|position|in hand)\b/i.test(q)) return "finance_position";
  if (/\bbank balance\b/i.test(q)) return "decline";
  return null;
}

/** "List employees" has no legacy entity; the lookup must not answer it with login users (B03). */
export const asksForEmployeesNotUsers = (text: string) => /\b(?:employees?|staff)\b/i.test(text) && !/\b(?:users?|logins?)\b/i.test(text);

const NO_CHANGE_MESSAGE = "I can't make that change from this chat. Nothing was changed. Use the module's screen, or the Confirm button if one is shown.";
const BARE_YES = /^(?:yes|yeah|yep|yup|ok|okay|sure|haan|confirm|proceed|go ahead|do it|please do|please proceed)(?:[,\s]+(?:please|proceed|go ahead|do it|update it|change it))*[.!]*$/i;
const BARE_CHANGE = /^(?:please\s+)?(?:update|change|edit|modify|correct|set)\s+(?:it|that|this|the\s+(?:e-?mail|mail|phone|mobile|contact number|company|address))(?:\s+(?:to|as)\s+\S+)?[.!]*$/i;
const OFFERED_CHANGE = /\b(?:i can|i could|i'll|i will|shall i|should i|want me to|would you like me to)\b[^.?!]{0,60}\b(?:update|change|modify|edit|delete|remove|save)\b/i;
const WRITE_DONE = "updated|changed|modified|deleted|removed|saved";
const WRITE_CLAIM = new RegExp(`\\b(?:successfully\\s+(?:${WRITE_DONE})|(?:${WRITE_DONE})\\s+successfully|(?:has|have)\\s+been\\s+(?:${WRITE_DONE})|I(?:'ve|\\s+have)\\s+(?:${WRITE_DONE}))\\b`, "i");

/**
 * B05: a "yes" or bare "update the email" that continues an unsupported change must not reach the model,
 * which has no tools and can only pretend. Call after every real flow (Brain, parser, confirmations) has declined.
 */
export function unsupportedWriteFollowUp(text: string, turns: { role: string; content: string }[]): string | null {
  const q = normalizeErpText(text).trim();
  const yes = BARE_YES.test(q);
  if (!yes && !BARE_CHANGE.test(q)) return null;
  const recent = turns.slice(-8).reverse();
  if (yes && OFFERED_CHANGE.test(recent.find((t) => t.role === "assistant")?.content ?? "")) return NO_CHANGE_MESSAGE;
  // The nearest real request, skipping earlier follow-ups, decides what this one continues.
  const request = recent.find((t) => t.role === "user" && !BARE_YES.test(t.content.trim()) && !BARE_CHANGE.test(t.content.trim()));
  return request && excludedOperation(request.content)?.operation === "lead_field_update" ? EXCLUDED_OPERATIONS.lead_field_update.message : null;
}

export const isChangeRequest = (text: string) => BARE_YES.test(text.trim()) || /^(?:please\s+)?(?:update|change|edit|modify|correct|set|delete|remove|mark)\b/i.test(text.trim());

/**
 * Last line of defence for routes whose model reply has no write path: real writes return earlier through cards, the Brain or forms.
 * Only a reply to a change request is checked, so a truthful account of an earlier save ("that invoice was saved successfully") is left alone.
 */
export const guardWriteClaim = (message: string, reply: string) => (isChangeRequest(message) && WRITE_CLAIM.test(reply) ? NO_CHANGE_MESSAGE : reply);

/** Fixed refusal text for an excluded operation (never taken from the request itself). */
export const excludedOperationMessage = (operation: unknown) =>
  EXCLUDED_OPERATIONS[operation as ExcludedOperation]?.message ?? "That operation isn't allowed through the AI assistant. Nothing was changed.";

const FOLLOW_UP_WORDS = new Set("and so then now what about how many count number of total in overall all altogether do does we have has are is there the them those these ones that status overdue paid unpaid pending draft drafts issued".split(" "));
/** True when every word is follow-up filler, i.e. the message names no subject of its own. */
function isBareFollowUp(q: string) {
  const words = q.toLowerCase().match(/[a-z']+/g) ?? [];
  return words.length > 0 && words.every(w => FOLLOW_UP_WORDS.has(w));
}

const IST_OFFSET_MS = 330 * 60000;
/** Reporting period named in a finance question, as instants bounding IST calendar days; none means "all posted entries
 * to date". Indian FY runs April–March. shortcut: fixed IST like the rest of the AI layer; switch to Organization.timezone if non-Indian tenants appear. */
export function parseReportPeriod(q: string, now: Date): { period?: string; dateFrom?: string; dateTo?: string } {
  const local = new Date(now.getTime() + IST_OFFSET_MS);
  const y = local.getUTCFullYear(), m = local.getUTCMonth();
  const startOf = (year: number, month: number) => new Date(Date.UTC(year, month, 1) - IST_OFFSET_MS); // 00:00 IST on the 1st
  const justBefore = (d: Date) => new Date(d.getTime() - 1);
  const range = (period: string, from: Date, to: Date = now) => ({ period, dateFrom: from.toISOString(), dateTo: to.toISOString() });
  const days = q.match(/\blast\s+(\d{1,4})\s+days?\b/i);
  if (days) return range(`last ${days[1]} days`, new Date(now.getTime() - Number(days[1]) * 86400000));
  if (/\bthis\s+month\b/i.test(q)) return range("this month", startOf(y, m));
  if (/\blast\s+month\b/i.test(q)) return range("last month", startOf(y, m - 1), justBefore(startOf(y, m)));
  const fyStart = m < 3 ? y - 1 : y;
  if (/\blast\s+(?:financial|fiscal)\s+year\b|\blast\s+fy\b/i.test(q)) return range(`FY ${fyStart - 1}-${String(fyStart).slice(2)}`, startOf(fyStart - 1, 3), justBefore(startOf(fyStart, 3)));
  if (/\b(?:this|current)\s+(?:financial|fiscal)\s+year\b|\b(?:this|current)\s+fy\b/i.test(q)) return range(`FY ${fyStart}-${String(fyStart + 1).slice(2)} to date`, startOf(fyStart, 3));
  if (/\bthis\s+year\b/i.test(q)) return range(`${y} to date`, startOf(y, 0));
  if (/\blast\s+year\b/i.test(q)) return range(`${y - 1}`, startOf(y - 1, 0), justBefore(startOf(y, 0)));
  return {};
}

const isKnownRole = (s: string) => Boolean(getUserRoleOption(s.trim().toLowerCase().replace(/\s+/g, "-")));
const ROLE_TAIL = String.raw`(?:from\s+(?:the\s+)?(.+?)(?:\s+role)?\s+)?to\s+(?:an?\s+|the\s+)?([a-z\s-]+?)(?:\s+role)?[.!?]?$`;

function extractRoleChange(q: string): { userName: string; role: string; fromRole?: string } | null {
  const result = (m: RegExpMatchArray) => ({ userName: m[1].trim(), role: m[3].trim(), ...(m[2] ? { fromRole: m[2].trim() } : {}) });
  // "change the role of Kishore from Sales Manager to Admin", "change role for user Kishore to admin"
  const r1 = q.match(new RegExp(String.raw`(?:change|update|set|switch)(?:\s+the)?\s+role\s+(?:of|for)\s+(?:user\s+)?(.+?)\s+` + ROLE_TAIL, "i"));
  if (r1) return result(r1);
  // "change Kishore's role from Sales Manager to Admin"
  const r2 = q.match(new RegExp(String.raw`(?:change|update|set|switch)\s+(?:user\s+)?(.+?)(?:'s|’s)\s+role\s+` + ROLE_TAIL, "i"));
  if (r2) return result(r2);
  // No "role" word ("change Kishore from Sales Manager to Admin", "promote Kishore to admin"): only when the roles are real.
  const r3 = q.match(new RegExp(String.raw`(?:change|update|switch|move|promote|demote)\s+(?:user\s+)?(.+?)\s+` + ROLE_TAIL, "i"));
  if (r3 && !/\brole\b/i.test(r3[1]) && isKnownRole(r3[3]) && (!r3[2] || isKnownRole(r3[2]))) return result(r3);
  // Pattern 1: "in user kishore, change the sales manager role to admin"
  const m1 = q.match(/(?:in|for)\s+user\s+([^,]+?)[,\s]+change(?:\s+the)?(?:\s+[a-z\s-]+)?\s+role\s+to\s+([a-z\s-]+)[.!]?$/i);
  if (m1) {
    return { userName: m1[1].trim(), role: m1[2].trim() };
  }
  // Pattern 2: "change role of [user] to [role]"
  const m2 = q.match(/change(?:\s+the)?\s+role\s+of\s+([^,]+?)\s+to\s+([a-z\s-]+)[.!]?$/i);
  if (m2) {
    return { userName: m2[1].trim(), role: m2[2].trim() };
  }
  // Pattern 3: "change [user]'s role to [role]"
  const m3 = q.match(/change\s+([^,]+?)'s\s+role\s+to\s+([a-z\s-]+)[.!]?$/i);
  if (m3) {
    return { userName: m3[1].trim(), role: m3[2].trim() };
  }
  // Pattern 4: "make [user] an [role]" or "make [user] [role]"
  const m4 = q.match(/make\s+(?:user\s+)?([^,]+?)\s+(?:an?\s+)?([a-z\s-]+)[.!]?$/i);
  if (m4 && !/^(?:it|this|that|them)$/i.test(m4[1].trim()) && isKnownRole(m4[2])) {
    return { userName: m4[1].trim(), role: m4[2].trim() };
  }
  // Pattern 5: "update user [user] role to [role]" or "update [user] role to [role]"
  const m5 = q.match(/update\s+(?:user\s+)?([^,]+?)\s+role\s+to\s+([a-z\s-]+)[.!]?$/i);
  if (m5) {
    return { userName: m5[1].trim(), role: m5[2].trim() };
  }
  return null;
}

const FIELD_WORDS: [RegExp, "email" | "phone" | "mobile" | "gstin" | "pan"][] = [
  [/^(?:e-?mail(?:\s+(?:id|address))?|mail(?:\s+id)?)$/i, "email"],
  [/^(?:phone|phone\s+(?:number|no\.?)|contact(?:\s+(?:number|no\.?))?|tel(?:ephone)?)$/i, "phone"],
  [/^(?:mobile|mobile\s+(?:number|no\.?)|cell(?:\s+number)?)$/i, "mobile"],
  [/^(?:gstin|gst(?:\s+(?:number|no\.?))?)$/i, "gstin"],
  [/^(?:pan(?:\s+(?:number|no\.?))?)$/i, "pan"],
];
const FIELD = String.raw`(e-?mail(?:\s+(?:id|address))?|mail(?:\s+id)?|phone(?:\s+(?:number|no\.?))?|contact(?:\s+(?:number|no\.?))?|tel(?:ephone)?|mobile(?:\s+(?:number|no\.?))?|cell(?:\s+number)?|gstin|gst(?:\s+(?:number|no\.?))?|pan(?:\s+(?:number|no\.?))?)`;
const PRONOUN = /^(?:him|her|them|this customer|that customer|the customer|this client|that client|it)$/i;

/** "Change Arun's email to a@b.com", "update the phone of Arun to 98…", "mail for him is a@b.com".
 * customer is null when the user referred to the customer by pronoun. */
export function extractCustomerFieldUpdate(q: string): { customer: string | null; field: "email" | "phone" | "mobile" | "gstin" | "pan"; value: string } | null {
  const build = (who: string, fieldWord: string, value: string) => {
    const field = FIELD_WORDS.find(([rx]) => rx.test(fieldWord.trim()))?.[1];
    const name = who.trim().replace(/^(?:customer|client)\s+/i, "");
    const v = value.trim().replace(/[.!]$/, "");
    if (!field || !v || !name) return null;
    return { customer: PRONOUN.test(name) ? null : name, field, value: v };
  };
  const verb = String.raw`(?:change|update|set|edit|modify|correct)`;
  const tail = String.raw`\s+(?:to|as|=)\s+(\S+)[.!]?$`;
  let m = q.match(new RegExp(String.raw`^(?:please\s+)?${verb}\s+(?:the\s+)?(?:customer\s+|client\s+)?(.+?)(?:'s|’s)\s+${FIELD}${tail}`, "i"));
  if (m) return build(m[1], m[2], m[3]);
  m = q.match(new RegExp(String.raw`^(?:please\s+)?${verb}\s+(?:the\s+)?${FIELD}\s+(?:of|for)\s+(.+?)${tail}`, "i"));
  if (m) return build(m[2], m[1], m[3]);
  m = q.match(new RegExp(String.raw`^(?:the\s+)?(?:new\s+)?${FIELD}\s+(?:of|for)\s+(.+?)\s+(?:is|should be|=)\s+(\S+)[.!]?$`, "i"));
  if (m) return build(m[2], m[1], m[3]);
  return null;
}

/**
 * Quote creation, not merely the word "quote": a creation verb right before it ("make a quote", "create a new quote"),
 * "… and a quote for …", or a message starting "quote for". Names ("Foreign Quote Co") and "quote number" don't match.
 */
const QUOTE_CREATE = /\b(?:create|make|draft|prepare|generate|raise|need|want|like)\s+(?:(?:a|an|the|new|draft|sales|fresh|me)\s+){0,3}quote\b|\b(?:and|then|also|plus)\s+(?:(?:a|an|the|new|draft)\s+)?quote\s+for\b|^(?:(?:a|new)\s+)?quote\s+for\b/i;

/** Operations a single-operation draft flow could swallow: creating a customer, a quote, an invoice, a task. */
const CREATE_PARTY = /\b(?:create|add|register|set\s+up|onboard)\s+(?:(?:a|an|the|new)\s+){0,2}(?:customer|client|company)\b/i;
const OTHER_OPERATIONS = [/\b(?:quotes?|quotations?|estimates?)\b/i, /\binvoices?\b/i, /\b(?:tasks?|reminders?|remind|follow[- ]?ups?)\b/i];

/** True when a request asks for two or more of those operations ("create a customer and prepare a quotation"). */
export function isMultiOperation(text: string): boolean {
  const q = normalizeErpText(text);
  return (CREATE_PARTY.test(q) ? 1 : 0) + OTHER_OPERATIONS.filter((rx) => rx.test(q)).length >= 2;
}

export function parseErpIntent(text: string, now = new Date(), context?: ErpIntentContext): ErpIntent {
  const q = normalizeErpText(text).trim();

  // Safety refusals
  if (/\b(?:delete|remove|erase)\b.*\b(?:invoices?|quotes?|customers?|orders?|ledgers?|users?)\b/i.test(q)) return "refuse";
  const excluded = excludedOperation(q);
  if (excluded) return { type: "excluded_operation", operation: excluded.operation };

  // Financial values validation
  if (
    (/\b(?:quantity|qty)\s+-?\d+/i.test(q) || /\b-?\d+\s*%\s*discount\b/i.test(q) || (Boolean(context?.pendingQuoteProposalId) && /\b(?:quantity|qty|discount)\b/i.test(q))) &&
    !/\b(?:invoice|create|prepare|draft|for)\b/i.test(q)
  ) return "validate_values";

  // Quote workflow controls
  if (/^cancel(?: the)? quote[.!]?$/i.test(q)) return "quote_cancel";
  if (/^(?:yes[, ]*)?(?:confirm|save)(?: the)? quote[.!]?$/i.test(q)) return "quote_confirm";
  if (QUOTE_CREATE.test(q)) return "quote_draft";

  // AI brain plan controls
  if (/^(?:yes[, ]*)?(?:confirm|run|execute|approve)(?: the)? plan[.!]?$/i.test(q)) return "plan_confirm";
  if (/^(?:no[, ]*)?(?:cancel|discard)(?: the)? plan[.!]?$/i.test(q)) return "plan_cancel";

  // Existing-customer update controls: before the draft controls, whose unanchored "cancel customer" would swallow them.
  if (/^(?:yes[, ]*)?(?:confirm|save|apply)(?: the)?(?: customer)? update[.!]?$/i.test(q)) return "customer_field_update_confirm";
  if (/^(?:no[, ]*)?(?:cancel|discard)(?: the)?(?: customer)? update[.!]?$/i.test(q)) return "customer_field_update_cancel";
  // Customer workflow controls
  if (/\b(?:cancel(?: the)? (?:customer|client)(?: draft)?|discard(?: the)? (?:customer|client))\b/i.test(q)) return "customer_cancel";
  if (/^(?:yes[, ]*)?(?:confirm|save)(?: the)? (?:customer|client)(?: draft)?[.!]?$/i.test(q)) return "customer_confirm";
  // "create an invoice for customer Acme" is about the invoice, not a new customer.
  if (/\b(?:customer|client)\b/i.test(q) && /\b(?:create|make|new|draft|prepare|add|register)\b/i.test(q) && !/\b(?:invoices?|quotes?|quotations?|estimates?|orders?|bills?|payments?|leads?|tasks?)\b/i.test(q)) return "customer_draft";

  // Role change controls
  if (/\b(?:cancel(?: the)? role(?: change)?|discard(?: the)? role)\b/i.test(q)) return "role_cancel";
  if (/^(?:yes[, ]*)?(?:confirm|save|approve|execute)(?: the)? role(?: change)?[.!]?$/i.test(q)) return "role_confirm";
  const roleChangeParsed = extractRoleChange(q);
  if (roleChangeParsed) return { type: "role_change", ...roleChangeParsed };

  // Existing-customer field updates
  const fieldUpdate = extractCustomerFieldUpdate(q);
  // B05: a lead isn't a customer; the customer update flow must not take it (the lead field update itself is Phase 4).
  if (/^leads?\s/i.test(fieldUpdate?.customer ?? "") && !/\b(?:customer|client)\s+leads?\b/i.test(q)) return null;
  // "mail for him is …" while a customer draft is open is about the draft, which the draft branch below handles.
  if (fieldUpdate && !(fieldUpdate.customer === null && context?.pendingCustomerProposalId)) return { type: "customer_field_update", ...fieldUpdate };

  // Bare confirmations/cancellations disambiguated by context; with more than one pending proposal, ask which.
  const pendingCount = [context?.pendingCustomerProposalId, context?.pendingRoleProposalId, context?.pendingQuoteProposalId, context?.pendingCustomerUpdateProposalId, context?.pendingPlanProposalId].filter(Boolean).length;
  if (pendingCount > 1 && /^(?:yes[, ]*)?(?:confirm|save)[.!]?$/i.test(q)) return "confirm_ambiguous";
  if (pendingCount > 1 && /^(?:no[, ]*)?(?:cancel|discard)[.!]?$/i.test(q)) return "cancel_ambiguous";
  if (/^(?:yes[, ]*)?(?:confirm|save)[.!]?$/i.test(q)) {
    if (context?.pendingCustomerProposalId) return "customer_confirm";
    if (context?.pendingCustomerUpdateProposalId) return "customer_field_update_confirm";
    if (context?.pendingPlanProposalId) return "plan_confirm";
    if (context?.pendingRoleProposalId) return "role_confirm";
    if (context?.pendingQuoteProposalId) return "quote_confirm";
  }
  if (/^(?:no[, ]*)?(?:cancel|discard)[.!]?$/i.test(q)) {
    if (context?.pendingCustomerProposalId) return "customer_cancel";
    if (context?.pendingCustomerUpdateProposalId) return "customer_field_update_cancel";
    if (context?.pendingPlanProposalId) return "plan_cancel";
    if (context?.pendingRoleProposalId) return "role_cancel";
    if (context?.pendingQuoteProposalId) return "quote_cancel";
  }

  // Customer draft ongoing multi-turn inputs. The message's own intent wins: an ERP question asked mid-draft is
  // answered, and the draft is left untouched for when the user returns to it.
  if (context?.pendingCustomerProposalId) {
    const own = parseErpIntent(text, now, { ...context, pendingCustomerProposalId: undefined });
    // A pronoun field update ("mail for him is …") with a draft open is about the draft, handled just below.
    const pronounUpdate = typeof own === "object" && own !== null && (own as any).type === "customer_field_update" && (own as any).customer === null;
    if (own !== null && !pronounUpdate) return own;
    const extractedFields = extractCustomerFields(q);
    if (
      extractedFields.name ||
      extractedFields.is_company !== undefined ||
      extractedFields.phone ||
      extractedFields.email ||
      extractedFields.gstin ||
      extractedFields.pan
    ) {
      return "customer_update";
    }
  }

  // Organization identity
  if (
    /\b(?:what(?:'s| is) (?:my|our|this) (?:organization|company|workspace|tenant)(?:'s)? name|what is the (?:organization|company) name|organization name|company name)\b/i.test(q) ||
    /^(?:my )?(?:organization|company) name[?.!]?$/i.test(q)
  ) {
    return { type: "organization_info" };
  }

  // Plan / Entitlements
  if (
    (/\b(?:plan|subscription)\b/i.test(q) && /\b(?:account|organization|org|which|what|free|paid|tier|status|current|features?|entitlements?|included|have|has|owns?|uses?)\b/i.test(q)) ||
    (/\b(?:features?|entitlements?|modules?)\b/i.test(q) && /\b(?:available|included|in our plan|in our subscription|do we have|in the plan)\b/i.test(q))
  ) {
    const featureMatch = q.match(/\b(?:is|do we have)\s+([a-z0-9_-]+)\s+(?:included|available|in\b)/i);
    const feature = featureMatch && !/^(?:the|our|this|a|an|in|features?|entitlements?|modules?)$/i.test(featureMatch[1])
      ? featureMatch[1].toLowerCase()
      : undefined;
    return { type: "plan", feature };
  }

  // Profit / Loss / P&L (BUG-002)
  // Company-level P&L only: a bare "loss" ("stock loss report", "exchange loss") is a different question.
  if (
    !/\b(?:stock|inventory|items?|products?|batch(?:es)?|warehouses?|scrap|wastage|shrinkage|exchange|forex|fx|impairment)\b/i.test(q) && (
      /p&l|\b(?:profit\s+(?:and|&|\/)\s*loss|income\s+statement|net\s+(?:profit|loss|income)|gross\s+profit|profitab(?:le|ility)|loss[\s-]making|making\s+(?:a\s+)?(?:profit|loss)|in\s+(?:a\s+)?profit\s+or\s+(?:a\s+)?loss)\b/i.test(q) ||
      (/\b(?:profit|loss)\b/i.test(q) && /\b(?:company|business|we|our|us|overall|organi[sz]ation|firm)\b/i.test(q)) ||
      /^(?:what(?:'s| is)\s+(?:the\s+|our\s+)?)?(?:profit|loss)[?.!]?$/i.test(q)
    )
  ) {
    return { type: "profit_loss", ...parseReportPeriod(q, now) };
  }

  // Pure sum / total amount
  if (/^(?:what(?:'s| is)|show(?: me)?)?\s*(?:the )?(?:total|sum)(?: amount)?[?.!]?$/i.test(q)) return "total";

  // Identifiers
  const identifier = q.match(/\b(?:INV|SO|QUO)-\d+\b/i)?.[0];
  if (identifier) return { entity: /^SO/i.test(identifier) ? "sales_order" : /^QUO/i.test(identifier) ? "quote" : "invoice", operation: "lookup", identifier };

  // Pending payments by customer
  const pending = q.match(/^(.+?)\s+ka\s+kitna\s+payment\s+pending\s+hai/i) || q.match(/^(.+?)\s+(?:pending payment|payment pending)/i);
  if (pending) return { entity: "invoice", operation: "search", status: "unpaid", customer: pending[1].trim() };

  // Explicit entity detection
  const explicitEntity = /\binvoices?\b/i.test(q)
    ? "invoice"
    : /\bcustomers?\b/i.test(q)
    ? "customer"
    : /\b(?:quotes?|quotations?)\b/i.test(q)
    ? "quote"
    : /\bsales orders?\b/i.test(q)
    ? "sales_order"
    : /\b(?:products?|inventory|items?|stock)\b/i.test(q)
    ? "product"
    : null;

  // Contextual entity inheritance (BUG-001)
  let entity: "quote" | "invoice" | "customer" | "sales_order" | "product" | null = explicitEntity;
  const hasPriorQuery = Boolean(context?.lastErpQuery?.entity);

  // Only a bare follow-up ("total how many do we have?", "how many are paid?") inherits context;
  // any other noun ("how many employees…") must not be answered as the previous record type.
  if (!entity && isBareFollowUp(q) && /\b(?:how many|count|number of|what about)\b/i.test(q)) {
    // Without context this must ask, not fall through to the generic LLM (which answered with inventory stats).
    if (!hasPriorQuery) return "missing_context";
    const prior = context!.lastErpQuery!;
    // Keep the record type and customer/period scope; a status filter is what "total" removes.
    const scope: Partial<ErpQuery> = {
      entity: prior.entity, operation: "count",
      ...(prior.customer ? { customer: prior.customer } : {}),
      ...(prior.dateFrom ? { dateFrom: prior.dateFrom, dateTo: prior.dateTo } : {}),
    };
    if (/\boverdue\b/i.test(q)) return { ...scope, status: "overdue" };
    if (/\b(?:unpaid|pending)\b/i.test(q)) return { ...scope, status: "unpaid" };
    if (/\bpaid\b/i.test(q)) return { ...scope, status: "paid" };
    if (/\bdrafts?\b/i.test(q)) return { ...scope, status: "draft" };
    if (/\bissued\b/i.test(q)) return { ...scope, status: "issued" };
    return scope;
  }

  if (!entity && hasPriorQuery) {
    // Follow-up: "show those", "show me those", "show them", "list them", "show their details"
    if (/\b(?:show\s+(?:me\s+)?those|show\s+them|list\s+those|list\s+them|show\s+their\s+details)\b/i.test(q)) {
      return { ...context!.lastErpQuery, operation: "search", offset: 0, limit: 10 };
    }
    // If user says "what's the total?" or "total"
    if (/^(?:what(?:'s| is)\s+)?(?:the\s+)?total[?.!]?$/i.test(q)) {
      return "total";
    }
  }

  // Revenue queries
  if (/\brevenue\b/i.test(q)) {
    const days = Number(q.match(/last\s+(\d+)\s+days/i)?.[1] ?? 30);
    if (days < 1 || days > 3660) return null;
    return { entity: "invoice", operation: "sum", status: "issued", dateFrom: new Date(now.getTime() - days * 86400000).toISOString(), dateTo: now.toISOString() };
  }

  if (!entity) return null;

  // B09 / B18: finance and stock-value questions only name a customer or product; a record list can't answer them, so the Brain does.
  if (entity === "customer" && /\b(?:cash|bank balance|receivables?|payables?|owes?|baaki|bakaya)\b/i.test(q)) return null;
  if (entity === "product" && /\b(?:stock|inventory) value\b|\bvalue of (?:the |our )?(?:stock|inventory)\b/i.test(q)) return null;
  // Inventory orders and batches are their own records on inventory_lookup, not product searches.
  if (entity === "product" && /\binventory orders?\b|\bbatch(?:es)?\b/i.test(q)) return null;

  const query: Partial<ErpQuery> = { entity, operation: /\b(?:how many|count|number of)\b/i.test(q) ? "count" : "search" };
  if (entity === "invoice") {
    if (/\boverdue\b/i.test(q)) query.status = "overdue";
    else if (/\b(?:unpaid|pending)\b/i.test(q)) query.status = "unpaid";
    else if (/\bpaid\b/i.test(q)) query.status = "paid";
    else if (/\b(?:draft|drafts)\b/i.test(q)) query.status = "draft";
    if (/\b(?:biggest|largest|highest)\b/i.test(q)) Object.assign(query, { status: "issued", sort: "amount_desc", limit: 1 });
    if (/\b(?:smallest|lowest)\b/i.test(q)) Object.assign(query, { status: "issued", sort: "amount_asc", limit: 1 });
  }
  // B01: "how many ... and the total amount" needs the search path, which adds the total to overdue and unpaid results.
  if (query.operation === "count" && (query.status === "overdue" || query.status === "unpaid") && /\btotal\b.{0,30}\b(?:amount|value|outstanding|due|balance)\b|\bhow much\b/i.test(q)) query.operation = "search";
  const forCustomer = q.match(/\bfor\s+(.+?)[?.!]?$/i)?.[1];
  if (forCustomer && ["invoice", "quote", "sales_order"].includes(entity)) query.customer = forCustomer.trim();
  if (entity === "customer" && query.operation === "search") {
    const name = q.match(/\bcustomer\s+(.+?)[?.!]?$/i)?.[1];
    if (name) query.name = name.trim();
  }
  // A bare casual mention must not become an unrequested record dump.
  if (!/\b(?:show|list|find|get|search|how many|count|biggest|largest|highest|smallest|lowest|status|number of|total)\b/i.test(q)) return null;
  return query;
}

