/**
 * SCR-03 (PRD §61.13.2): a vendor bill starts from an uploaded file or one sentence. This turns either into a draft for
 * the bill form plus the entry that approving it would post (`billJournalLines`, the same code), with a reason per line
 * and the checks. It writes nothing: the draft is saved by POST /api/finance/bills.
 */
import mongoose from "mongoose";
import type { LedgerPreviewLine } from "@/components/patterns/LedgerDrawer";
import { AccountRoleError } from "@/lib/accounting/accountRoles";
import { billJournalLines } from "@/lib/accounting/billPosting";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { PaymentValidationError, resolveFxRate } from "@/lib/accounting/fxRate";
import { GstValidationError, gstRound } from "@/lib/accounting/gst";
import { assertFiscalYearsOpen, FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { businessDate, formatBusinessDate } from "@/lib/accounting/reportDate";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import {
  detectCategory, detectGstRate, evaluateTaxChecks, expenseAccountQuestion, extractAmountMinor, extractCounterparty,
  isExpenseAccount, pickExpenseAccount, RecordBoxError, type RecordCheck,
} from "@/lib/agents/recordBox";
import { GST_STATE_CODES } from "@/lib/constants/indianStates";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { coerceVendorBill, DOC_INTEL_STATUS, DOC_INTEL_TYPE } from "@/lib/docIntel/extractionSchemas";
import { escapeRegex } from "@/lib/utils/regex";
import Organization from "@/models/admin/Organization";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";

export interface BillDraftLine {
  productId?: string | null;
  name: string;
  quantity: number;
  priceUnit: number;
  priceSubtotal: number;
  accountId?: string;
}

/** The fields the bill form and POST /api/finance/bills already use. */
export interface BillDraft {
  moveType: "in_invoice";
  state: "draft";
  extractedDocumentId?: string;
  partnerId?: string;
  vendorName: string;
  vendorGstin?: string;
  sourceDocument?: string;
  poReference?: string;
  invoiceDate: string;
  dueDate: string;
  currencyId: string;
  exchangeRate?: number;
  gstInputEligible: boolean;
  supplierState?: string;
  placeOfSupply?: string;
  invoiceLines: BillDraftLine[];
  amountUntaxed: number;
  amountTax: number;
  amountTotal: number;
}

export interface BillProposal {
  draft: BillDraft;
  /** Null while a question is open or the entry can't be built; `problem` then says why. */
  lines: LedgerPreviewLine[] | null;
  checks: RecordCheck[];
  question: { slot: "expenseAccountId"; message: string; options: Array<{ id: string; code?: string; label: string }> } | null;
  problem: string | null;
  duplicate: { id: string; number: string } | null;
}

export interface BillAnswers {
  expenseAccountId?: string;
  claimGst?: boolean;
}

const DAY_MS = 86_400_000;
const LIVE_BILL = { moveType: "in_invoice", state: { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] } };
const minor = (rupees: number) => Math.round(rupees * 100);
const inr = (rupees: number) => `₹${rupees.toLocaleString("en-IN")}`;
const stateOfGstin = (gstin?: string) => GST_STATE_CODES[String(gstin ?? "").slice(0, 2)];
const isoDay = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null);

/** The vendor a bill names: by GSTIN, else by its exact name in any letter case. A near match is never taken. */
export async function findPartnerByName(tenantId: string, name: string | null | undefined, gstin?: string) {
  const byGstin = gstin?.trim() ? await Customer.findOne({ tenantId, gstin: gstin.trim().toUpperCase() }) : null;
  if (byGstin || !name?.trim()) return byGstin;
  return Customer.findOne({ tenantId, "header.name": { $regex: `^\\s*${escapeRegex(name.trim())}\\s*$`, $options: "i" } });
}

interface Source {
  draft: BillDraft;
  /** Extra text for matching accounts, beside each line's own name. */
  text: string;
  checks: RecordCheck[];
  fileHash?: string;
}

function fromSentence(text: string, date: string | undefined): Source {
  const today = businessDate(new Date())!;
  const day = date ? isoDay(date) : today;
  if (!day) throw new RecordBoxError("BAD_REQUEST", 400, "Invalid date.");
  const amount = extractAmountMinor(text) / 100;
  // Names are read by their capital letter, and people type "from sharma traders" too; a bill always comes from its vendor.
  const vendorName = extractCounterparty(text.replace(/\bfrom\s+[a-z]/i, (m) => m.toUpperCase().replace("FROM", "from")), "vendor_bill").name;
  if (!vendorName) throw new RecordBoxError("VENDOR_REQUIRED", 422, 'Who is the bill from? Add it to the sentence, such as "Bill from Sharma Traders ₹12,000 for office rent".');
  const gst = detectGstRate(text);
  const untaxed = gst.inclusive ? gstRound(amount / (1 + gst.ratePct / 100)) : amount;
  const tax = gst.inclusive ? gstRound(amount - untaxed) : gstRound((amount * gst.ratePct) / 100);
  const checks: RecordCheck[] =
    /\bgst\b/i.test(text) && !gst.ratePct
      ? [{ id: "gst-rate", label: "GST", status: "warn", value: "Rate not given", detail: 'Say the rate, such as "including 18% GST", to split the tax out.' }]
      : [];
  return {
    text,
    checks,
    draft: {
      moveType: "in_invoice", state: "draft", vendorName, invoiceDate: day, dueDate: day, currencyId: "INR", gstInputEligible: false,
      invoiceLines: [{ name: text.slice(0, 200), quantity: 1, priceUnit: untaxed, priceSubtotal: untaxed }],
      amountUntaxed: untaxed, amountTax: tax, amountTotal: gstRound(untaxed + tax),
    },
  };
}

async function fromDocument(tenantId: string, documentId: string): Promise<Source> {
  const doc = mongoose.isValidObjectId(documentId)
    ? await ExtractedDocument.findOne({ _id: documentId, tenantId, docType: DOC_INTEL_TYPE.VENDOR_BILL }).lean()
    : null;
  if (!doc) throw new RecordBoxError("NOT_FOUND", 404, "Uploaded bill not found.");
  if (doc.status !== DOC_INTEL_STATUS.EXTRACTED) throw new RecordBoxError("ALREADY_CONFIRMED", 409, "A bill was already made from this document. Open it in the list below.");
  const ext = coerceVendorBill(doc.extraction);
  if (!(ext.totalAmount > 0)) throw new RecordBoxError("AMOUNT_REQUIRED", 422, "No total could be read from this file. Try a clearer copy, or type the bill as a sentence.");
  if (!ext.vendorName && !ext.vendorGstin) throw new RecordBoxError("VENDOR_REQUIRED", 422, "No vendor could be read from this file. Try a clearer copy, or type the bill as a sentence.");

  const today = businessDate(new Date())!;
  const billDay = isoDay(ext.billDate);
  const total = gstRound(ext.totalAmount);
  const tax = Math.min(gstRound(Math.max(ext.taxAmount, 0)), total);
  const untaxed = gstRound(total - tax);
  const read = ext.lineItems.length ? ext.lineItems : [{ description: `Bill ${ext.billNumber || "from file"}`, quantity: 1, unitPrice: untaxed, amount: untaxed }];
  const lineSum = gstRound(read.reduce((s, l) => s + l.amount, 0));
  const checks: RecordCheck[] = [];
  if (!billDay) checks.push({ id: "bill-date", label: "Bill date", status: "warn", value: "Not read", detail: "Today's date is filled in. Change it in Edit details." });
  if (Math.abs(lineSum - untaxed) > 1) {
    checks.push({ id: "totals", label: "Lines add up to the bill", status: "warn", value: "No", detail: `The lines add up to ${inr(lineSum)}, the bill says ${inr(untaxed)} before tax.` });
  }
  if (doc.promptInjectionFlagged) checks.push({ id: "document", label: "Document text", status: "warn", value: "Check by hand", detail: "It contains text that looks like instructions to the assistant." });
  return {
    text: "",
    checks,
    fileHash: doc.fileHash,
    draft: {
      moveType: "in_invoice", state: "draft", extractedDocumentId: String(doc._id),
      vendorName: ext.vendorName || ext.vendorGstin, vendorGstin: ext.vendorGstin || undefined,
      sourceDocument: ext.billNumber || undefined, poReference: ext.poReference || undefined,
      invoiceDate: billDay ?? today, dueDate: isoDay(ext.dueDate) ?? billDay ?? today,
      currencyId: ext.currency.toUpperCase(), gstInputEligible: false,
      invoiceLines: read.map((l) => ({ name: l.description || "Bill line", quantity: l.quantity || 1, priceUnit: l.unitPrice || gstRound(l.amount / (l.quantity || 1)), priceSubtotal: l.amount })),
      amountUntaxed: untaxed, amountTax: tax, amountTotal: total,
    },
  };
}

/** The one expense account this vendor's earlier bills used, when they all agree. */
async function usualAccount(tenantId: string, partnerId: string) {
  const bills = await Invoice.find({ tenantId, partnerId, ...LIVE_BILL }).sort({ createdAt: -1 }).limit(20).select("invoiceLines.accountId").lean<any[]>();
  const used = bills.map((b) => new Set((b.invoiceLines ?? []).map((l: any) => String(l.accountId ?? "")).filter(Boolean))).filter((s) => s.size);
  const ids = new Set(used.flatMap((s) => [...s]));
  return ids.size === 1 ? { id: String([...ids][0]), times: used.length } : null;
}

async function findDuplicateBill(tenantId: string, draft: BillDraft) {
  if (!draft.partnerId) return null;
  const day = new Date(draft.invoiceDate).getTime();
  const same = await Invoice.findOne({
    tenantId, partnerId: draft.partnerId, ...LIVE_BILL,
    $or: [
      ...(draft.sourceDocument ? [{ sourceDocument: { $regex: `^${escapeRegex(draft.sourceDocument)}$`, $options: "i" } }] : []),
      { amountTotal: draft.amountTotal, invoiceDate: { $gte: new Date(day - 15 * DAY_MS), $lte: new Date(day + 15 * DAY_MS) } },
    ],
  }).select("name amountTotal invoiceDate").lean<any>();
  return same ? { id: String(same._id), number: String(same.name), detail: `${same.name} for ${Number(same.amountTotal).toLocaleString("en-IN")} dated ${formatBusinessDate(same.invoiceDate)}` } : null;
}

/** Why the entry can't be built yet, for refusals that a person can fix; anything else is a real error. */
function problemOf(err: unknown): string {
  if (err instanceof FinancialTransactionError || err instanceof GstValidationError || err instanceof AccountRoleError || err instanceof PaymentValidationError) return err.message;
  throw err;
}

export async function proposeBill(
  tenantId: string,
  input: { text?: string; date?: string; extractedDocumentId?: string } & BillAnswers,
): Promise<BillProposal> {
  const { draft, text, checks: readChecks, fileHash } = input.extractedDocumentId
    ? await fromDocument(tenantId, input.extractedDocumentId)
    : fromSentence(String(input.text ?? "").trim(), input.date);

  const vendor = await findPartnerByName(tenantId, draft.vendorName, draft.vendorGstin);
  if (vendor) Object.assign(draft, { partnerId: String(vendor._id), vendorName: vendor.header?.name ?? draft.vendorName });

  const [duplicate, usedFile, accounts, usual, org, po] = await Promise.all([
    findDuplicateBill(tenantId, draft),
    fileHash ? ExtractedDocument.exists({ tenantId, fileHash, status: DOC_INTEL_STATUS.CONFIRMED }) : null,
    Account.find({ tenantId, isPosting: { $ne: false }, isActive: { $ne: false }, status: { $ne: "archived" } })
      .select("_id code name accountName accountClass account_type type element").lean<any[]>(),
    draft.partnerId ? usualAccount(tenantId, draft.partnerId) : null,
    Organization.findOne({ subdomain: tenantId }).select("settings.gstin settings.state").lean<any>(),
    draft.poReference ? PurchaseOrder.findOne({ tenantId, name: draft.poReference }).select("name partnerId orderLines").lean<any>() : null,
  ]);

  // Goods on an order keep their product, so the bill clears the receipt instead of booking the goods twice.
  const poLine = (name: string) => {
    const hits = (po?.orderLines ?? []).filter((l: any) => String(l.name).trim().toLowerCase() === name.trim().toLowerCase());
    return hits.length === 1 ? hits[0] : null;
  };
  const expenses = accounts.filter(isExpenseAccount);
  const whyOf = new Map<string, string>();
  let question: BillProposal["question"] = null;
  for (const line of draft.invoiceLines) {
    const ordered = poLine(line.name);
    if (ordered) {
      line.productId = String(ordered.productId);
      if (ordered.accountId) {
        line.accountId = String(ordered.accountId);
        whyOf.set(line.accountId, `Set on purchase order ${po.name}`);
      }
      continue;
    }
    const words = `${line.name} ${text}`;
    const category = detectCategory(words);
    const usualAcct = usual && expenses.find((a) => String(a._id) === usual.id);
    const picked = input.expenseAccountId
      ? pickExpenseAccount(expenses, words, category, input.expenseAccountId)
      : pickExpenseAccount(expenses, words, category);
    const account = picked.account ?? usualAcct;
    if (account) {
      line.accountId = String(account._id);
      whyOf.set(line.accountId, picked.account
        ? input.expenseAccountId ? picked.why : `"${category}" on the bill matches this account`
        : `Used on ${usual!.times} earlier ${usual!.times === 1 ? "bill" : "bills"} from this vendor`);
    } else if (!question) {
      const asked = expenseAccountQuestion(picked.matches, expenses, category);
      question = { slot: "expenseAccountId", message: asked.message, options: (asked.details?.options ?? []) as any };
    }
  }

  if (draft.amountTax > 0) {
    draft.supplierState = stateOfGstin(draft.vendorGstin ?? vendor?.gstin) ?? (vendor?.address_tab?.state_name || undefined);
    draft.placeOfSupply = stateOfGstin(org?.settings?.gstin) ?? (org?.settings?.state || undefined);
    // Claiming credit is the person's call: it needs a valid tax invoice and a business use.
    draft.gstInputEligible = input.claimGst === true;
  }

  let lines: LedgerPreviewLine[] | null = null;
  let problem: string | null = null;
  try {
    Object.assign(draft, await resolveFxRate(tenantId, draft.currencyId, undefined));
    if (!question) {
      const bill = { ...draft, name: draft.sourceDocument || "this bill", invoiceLines: draft.invoiceLines.map((l) => ({ ...l })) };
      const { lineIds } = await billJournalLines(bill, tenantId, null, { lock: false });
      const posted = await Account.find({ tenantId, _id: { $in: lineIds.map((l) => l.accountId) } }).select("code name accountName").lean<any[]>();
      const byId = new Map(posted.map((a) => [String(a._id), a]));
      const payableAt = lineIds.length - 1;
      lines = lineIds.map((l: any, i) => {
        const account = byId.get(String(l.accountId));
        return {
          accountCode: account?.code, accountName: account?.accountName || account?.name || "Account",
          debitMinor: minor(l.debit), creditMinor: minor(l.credit),
          ...(i === payableAt ? { partyName: draft.vendorName } : {}),
          why: i === payableAt ? "What you owe this vendor until it is paid"
            : /input credit/.test(l.label) ? "GST you can set off against the GST you collect"
            : /^Goods received:/.test(l.label) ? `Goods already received on ${draft.poReference}`
            : whyOf.get(String(l.accountId)) ?? "Your default expense account",
        };
      });
    }
  } catch (err) {
    problem = problemOf(err);
  }

  return {
    draft, lines, question, problem,
    duplicate: duplicate && { id: duplicate.id, number: duplicate.number },
    checks: [...(await billChecks()), ...readChecks],
  };

  async function billChecks(): Promise<RecordCheck[]> {
    const day = new Date(draft.invoiceDate);
    const period = day.toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
    let locked: string | null = null;
    try {
      await assertTransactionNotLocked(tenantId, "purchases", day);
      await assertFiscalYearsOpen(tenantId, [day]);
    } catch (err) {
      if (!(err instanceof TransactionLockError || err instanceof FiscalYearClosedError)) throw err;
      locked = err.message;
    }
    const tds = evaluateTaxChecks(minor(draft.amountUntaxed), detectCategory(`${text} ${draft.invoiceLines.map((l) => l.name).join(" ")}`), "", day);
    const checks: RecordCheck[] = [
      locked ? { id: "period", label: `Period ${period}`, status: "fail", value: "Locked", detail: locked } : { id: "period", label: `Period ${period} open`, status: "pass", value: "Pass" },
      duplicate || usedFile
        ? { id: "duplicate", label: "Duplicate of an existing bill", status: "warn", value: "Possible", detail: duplicate ? `${duplicate.detail}.` : "A bill was already made from this same file." }
        : { id: "duplicate", label: "Duplicate of an existing bill", status: "pass", value: "None found" },
      { id: "party", label: `Vendor: ${draft.vendorName}`, status: vendor ? "pass" : "warn", value: vendor ? "Known" : "New", ...(vendor ? {} : { detail: "Saving the bill adds this vendor." }) },
    ];
    // The bill posts the full amount; TDS is taken when the vendor is paid.
    checks.push(
      draft.currencyId !== "INR"
        ? { id: "tds", label: "TDS", status: "info", value: "Not checked", detail: "The bill is not in rupees." }
        : tds.tdsDueMinor > 0
          ? { id: "tds", label: `TDS (section ${tds.tdsSection})`, status: "warn", value: `${inr(tds.tdsDueMinor / 100)} when you pay`, detail: `${tds.tdsRatePct}% on ${inr(draft.amountUntaxed)}. The bill is booked in full; deduct this from the payment.` }
          : { id: "tds", label: tds.tdsSection === "none" ? "TDS" : `TDS (section ${tds.tdsSection})`, status: "info", value: "Not due", detail: tds.tdsNote },
      draft.amountTax > 0
        ? { id: "gst", label: "GST", status: draft.gstInputEligible ? "pass" : "warn", value: draft.amountTax.toLocaleString("en-IN"), detail: draft.gstInputEligible ? "Claimed as input credit." : "Booked as part of the cost. Tick the box below if you can claim it." }
        : { id: "gst", label: "GST", status: "info", value: "None" },
    );
    if (draft.poReference) {
      const unmatched = po ? draft.invoiceLines.filter((l) => !l.productId).length : 0;
      checks.push(!po
        ? { id: "po", label: `Purchase order ${draft.poReference}`, status: "warn", value: "Not found", detail: "Correct the order number in Edit details before you send it for approval." }
        : unmatched
          ? { id: "po", label: `Purchase order ${po.name}`, status: "warn", value: `${unmatched} ${unmatched === 1 ? "line" : "lines"} not matched`, detail: "Pick the product on these lines in Edit details." }
          : { id: "po", label: `Purchase order ${po.name}`, status: "pass", value: "Lines found" });
    }
    return checks;
  }
}
