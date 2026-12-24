/**
 * JRN-05 (§61.12.7): Payment made, Payment received and Bank transfer from the New screen. One plan builds the entry for
 * the preview and for the post, so what posts is what was shown. A payment settles open bills or invoices oldest first in
 * one journal; what is left over is kept as an advance. Amounts are integer paise of the payment's currency.
 */
import crypto from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import Party from "@/models/shared/Party";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { bankCashFilter } from "@/lib/accounting/bankAccounts";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { inrMinor, invoiceDue, normalizeCurrency } from "@/lib/accounting/fxRate";
import { customersNotVendors } from "@/lib/accounting/journalParties";
import { applySettlement, customerPaymentLines, getPaymentResidualForPosting, settlementLines, settlementOf } from "@/lib/accounting/payments";
import { createPostedJournalEntry, deleteDraftJournalEntry, isAwaitingReview, journalOrigin, type PostingTx } from "@/lib/accounting/posting";
import { evaluateJournal, loadGuardFacts, resolveTenantGuardMode, toMinor, type JournalDraft, type JournalOrigin } from "@/lib/accounting/postingGuard";
import { businessDate, isValidDateOnly } from "@/lib/accounting/reportDate";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { OPEN_SALES_INVOICE } from "@/lib/analytics/metrics/ageing";
import { enqueueModuleEvent } from "@/lib/events/outbox";
import { applyOldestFirst, MONEY_KINDS, type MoneyKind, type MoneyParty, type MoneyPreview } from "@/lib/finance/moneyEntryForm";
import { validateAllocations } from "@/lib/sales/paymentAllocation";
import { paymentRateProblem } from "@/lib/sales/paymentForm";
import { checkReceipt, postReceipt } from "@/lib/sales/customerReceipt";
import { generatePaymentNumber } from "@/lib/sales/paymentNumbering";
import { DOCUMENT_STATUS, PAYMENT_STATE, PAYMENT_STATUS, PAYMENT_TYPE, VOUCHER_STATUS, VOUCHER_TYPE, type VoucherType } from "@/lib/constants/statuses";

export class MoneyEntryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "MoneyEntryError";
  }
}
const bad = (message: string) => new MoneyEntryError(400, "BAD_REQUEST", message);

export interface MoneyInput {
  kind: MoneyKind;
  bankAccountId: string;
  toAccountId: string;
  party: { type: MoneyParty; id: string } | null;
  amountMinor: number;
  tdsMinor: number;
  date: string;
  currencyId: string;
  exchangeRate?: string;
  /** Left out: oldest first. Given: exactly these, and the rest is an advance. */
  allocations?: Array<{ id: string; amountMinor: number }>;
  reference: string;
  replacesJournalId?: string;
}

const PARTIES: Record<MoneyKind, MoneyParty[]> = { payment_made: ["vendor", "employee", "account"], payment_received: ["customer", "account"], bank_transfer: [] };
const isId = (v: unknown): v is string => typeof v === "string" && /^[a-f\d]{24}$/i.test(v);
const isMinor = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Reads the request; anything it cannot use is a 400. */
export function parseMoneyInput(body: any): MoneyInput {
  const kind = body?.kind as MoneyKind;
  if (!MONEY_KINDS.includes(kind)) throw bad("Choose Payment made, Payment received or Bank transfer.");
  if (!isId(body.bankAccountId)) throw bad(kind === "payment_received" ? "Choose the account the money came into." : "Choose the account the money went from.");
  const transfer = kind === "bank_transfer";
  if (transfer && !isId(body.toAccountId)) throw bad("Choose the account the money went to.");
  if (transfer && body.toAccountId === body.bankAccountId) throw bad("Choose two different accounts.");
  if (!transfer && (!PARTIES[kind].includes(body.party?.type) || !isId(body.party?.id))) throw bad(kind === "payment_made" ? "Choose who was paid." : "Choose who paid you.");
  if (!isMinor(body.amountMinor) || body.amountMinor === 0) throw bad("Enter an amount greater than zero.");
  if (typeof body.date !== "string" || !isValidDateOnly(body.date)) throw bad("Enter a valid date.");
  const settles = !transfer && (body.party.type === "vendor" || body.party.type === "customer");
  const tdsMinor = body.tdsMinor ?? 0;
  if (!isMinor(tdsMinor)) throw bad("Enter a valid TDS amount.");
  if (tdsMinor > 0 && !(kind === "payment_received" && settles)) throw bad("TDS deducted applies only to money received from a customer.");
  const currencyId = normalizeCurrency(body.currencyId);
  if (currencyId !== "INR" && !settles) throw bad("Only payments to a vendor or from a customer can be in a foreign currency.");
  const exchangeRate = body.exchangeRate === undefined || body.exchangeRate === null ? undefined : String(body.exchangeRate);
  const rateProblem = paymentRateProblem(currencyId, exchangeRate ?? "");
  if (rateProblem) throw bad(rateProblem);
  let allocations: MoneyInput["allocations"];
  if (settles && body.allocations !== undefined) {
    if (!Array.isArray(body.allocations) || body.allocations.some((a: any) => !isId(a?.id) || !isMinor(a?.amountMinor))) throw bad("Enter a valid amount against each bill or invoice.");
    allocations = body.allocations.map((a: any) => ({ id: a.id, amountMinor: a.amountMinor }));
    if (new Set(allocations!.map((a) => a.id)).size !== allocations!.length) throw bad("Name each bill or invoice once.");
  }
  if (body.replacesJournalId && !isId(body.replacesJournalId)) throw bad("The journal to replace is not valid.");
  return {
    kind, bankAccountId: body.bankAccountId, toAccountId: transfer ? body.toAccountId : "", party: transfer ? null : { type: body.party.type, id: body.party.id },
    amountMinor: body.amountMinor, tdsMinor, date: body.date, currencyId, exchangeRate: currencyId === "INR" ? undefined : exchangeRate, allocations,
    reference: text(body.reference, 200), ...(body.replacesJournalId ? { replacesJournalId: body.replacesJournalId } : {}),
  };
}

type Source = "bill" | "sales" | "finance";
type OpenItem = { id: string; number: string; date: string; day: number; dueMinor: number; currencyId: string; source: Source; doc: any };
type Written = { journalId: unknown; paymentNumber?: string; heldForReview?: boolean };
type WriteCtx = { tx: PostingTx; userId: string; idempotency: { idempotencyKey: string; payloadHash: string }; receiptNumber: () => Promise<string> };
type Plan = {
  origin: JournalOrigin;
  voucherType: VoucherType;
  partyName: string;
  lines: any[];
  items: Array<OpenItem & { appliedMinor: number }>;
  otherCurrencies: string[];
  advanceMinor: number;
  write: (ctx: WriteCtx) => Promise<Written>;
};

const LOCK_MODULE = { purchase: "purchases", sales: "sales", banking: "banking", expenses: "accountant", manual: "accountant" } as const;
type MoneyOrigin = keyof typeof LOCK_MODULE;
const nameOf = (a: any) => String(a.accountName || a.name || "Account");
const ACTIVE = { isActive: { $ne: false }, isPosting: { $ne: false }, status: { $nin: ["inactive", "archived"] } };

async function moneyAccount(tenantId: string, id: string, session: ClientSession | null) {
  const account = await Account.findOne({ $and: [{ _id: id, tenantId, ...ACTIVE }, await bankCashFilter(tenantId)] }).session(session).lean<any>();
  if (!account) throw new MoneyEntryError(422, "INVALID_BANK_ACCOUNT", "Choose an active bank or cash account of this company.");
  return account;
}

/** The party's name, and every id the same vendor is stored under (bills keep a vendor as a Customer record). */
async function loadParty(tenantId: string, party: { type: MoneyParty; id: string }, session: ClientSession | null): Promise<{ name: string; ids: string[] }> {
  const own = { _id: party.id, tenantId };
  const missing = new MoneyEntryError(422, "PARTY_NOT_FOUND", `This ${party.type} was not found in this company.`);
  if (party.type === "employee") {
    const e = await Employee.findOne(own, "firstName lastName").session(session).lean<any>();
    if (!e) throw missing;
    return { name: `${e.firstName ?? ""} ${e.lastName ?? ""}`.trim() || "Employee", ids: [party.id] };
  }
  const customer = await Customer.findOne(own, "header.name").session(session).lean<any>();
  if (party.type === "customer") {
    if (!customer) throw missing;
    return { name: customer.header?.name || "Customer", ids: [party.id] };
  }
  const vendor = await Vendor.findOne(own, "name").session(session).lean<any>();
  const master = await Party.findOne({ tenantId, mergedInto: null, $or: [{ _id: party.id }, { "legacyRefs.vendorIds": party.id }, { "legacyRefs.customerIds": party.id }] }, "displayName legalName legacyRefs").session(session).lean<any>();
  if (!vendor && !master && (!customer || (await customersNotVendors(tenantId, [party.id])).length)) throw missing;
  const ids = [party.id, ...(master ? [String(master._id), ...(master.legacyRefs?.vendorIds ?? []), ...(master.legacyRefs?.customerIds ?? [])] : [])].filter(isId);
  return { name: vendor?.name || customer?.header?.name || master?.displayName || master?.legalName || "Vendor", ids: [...new Set(ids)] };
}

/** What is open with this party, oldest first. */
async function openItems(tenantId: string, type: "vendor" | "customer", ids: string[], session: ClientSession | null): Promise<OpenItem[]> {
  const row = (doc: any, source: Source, number: string, due: number): OpenItem => ({
    id: String(doc._id), number, date: businessDate(doc.invoiceDate) ?? "", day: +new Date(doc.invoiceDate ?? doc.dueDate ?? 0), dueMinor: toMinor(due), currencyId: normalizeCurrency(doc.currencyId), source, doc,
  });
  const docs = await Invoice.find({
    tenantId, moveType: type === "vendor" ? "in_invoice" : "out_invoice", state: DOCUMENT_STATUS.POSTED, paymentState: { $ne: PAYMENT_STATE.PAID }, isHistoryOnly: { $ne: true },
    $or: [{ partnerId: { $in: ids } }, ...(type === "vendor" ? [{ vendorId: { $in: ids } }] : [])],
  }).session(session);
  const items = docs.map((d) => row(d, type === "vendor" ? "bill" : "finance", d.name, getPaymentResidualForPosting(d)));
  if (type === "customer") {
    const sales = await SalesInvoice.find({ tenantId, customerId: ids[0], ...OPEN_SALES_INVOICE, isCreditNote: { $ne: true }, isHistoryOnly: { $ne: true } } as any).session(session).lean<any[]>();
    items.push(...sales.map((d) => row(d, "sales", d.number, invoiceDue(d))));
  }
  return items.filter((i) => i.dueMinor > 0).sort((a, b) => a.day - b.day || a.number.localeCompare(b.number));
}

/** How much goes to each item, and what is left. A receipt pays Sales invoices or Finance invoices, not both: they are kept in two registers. */
function allocate(input: MoneyInput, items: OpenItem[]) {
  const available = input.amountMinor + input.tdsMinor;
  let applied: number[];
  if (input.allocations) {
    const byId = new Map(input.allocations.map((a) => [a.id, a.amountMinor]));
    applied = items.map((i) => byId.get(i.id) ?? 0);
    const known = new Set(items.map((i) => i.id));
    if (input.allocations.some((a) => a.amountMinor > 0 && !known.has(a.id)) || items.some((i, n) => applied[n] > i.dueMinor)) {
      throw new MoneyEntryError(409, "BALANCE_CHANGED", "An amount is more than what is still open on that bill or invoice. Check the open amounts and try again.");
    }
    if (applied.reduce((s, v) => s + v, 0) > available) throw bad("The amounts against bills and invoices add up to more than the payment.");
    if (new Set(items.filter((_, n) => applied[n] > 0).map((i) => i.source)).size > 1) throw bad("Sales invoices and Finance invoices need two separate receipts.");
  } else {
    applied = applyOldestFirst(items.map((i) => (i.source === items[0].source ? i.dueMinor : 0)), available);
  }
  // `settlementOf` clears a last paisa, which would move more money than was typed.
  const paisa = items.find((i, n) => applied[n] > 0 && i.dueMinor - applied[n] === 1);
  if (paisa) throw bad(`This leaves 1 paisa open on ${paisa.number}. Settle it in full, or leave more open.`);
  return { applied, advanceMinor: available - applied.reduce((s, v) => s + v, 0) };
}

async function planMoneyEntry(tenantId: string, input: MoneyInput, session: ClientSession | null): Promise<Plan> {
  const date = new Date(input.date);
  const bank = await moneyAccount(tenantId, input.bankAccountId, session);
  const { party } = input;
  const out = input.kind !== "payment_received";
  const amount = input.amountMinor / 100;
  const origin: MoneyOrigin = !party ? "banking" : party.type === "vendor" ? "purchase" : party.type === "customer" ? "sales" : party.type === "employee" ? "expenses" : "manual";
  await assertFiscalYearsOpen(tenantId, [date], session, origin);
  await assertTransactionNotLocked(tenantId, LOCK_MODULE[origin], date);
  const voucherType = !party ? VOUCHER_TYPE.CONTRA : out ? VOUCHER_TYPE.PAYMENT : VOUCHER_TYPE.RECEIPT;

  const line = (accountId: unknown, label: string, signed: number, extra: object = {}) => ({ accountId, label, debit: Math.max(signed, 0), credit: Math.max(-signed, 0), ...extra });
  const post = async (ctx: WriteCtx, lines: any[], fallbackRef: string): Promise<Written> => {
    const journal = await createPostedJournalEntry(
      { tenantId, origin, voucherType, header: { date, ref: input.reference || fallbackRef, journalType: "bank" }, lineIds: lines, createdBy: ctx.userId, ...ctx.idempotency },
      ctx.tx, { reviewSoftFlags: origin === "manual" },
    );
    return { journalId: journal._id, heldForReview: isAwaitingReview(journal) };
  };
  const simple = (partyName: string, label: string, other: unknown, extra: object = {}): Plan => {
    const lines = [line(other, label, out ? amount : -amount, extra), line(bank._id, label, out ? -amount : amount, extra)];
    if (!out) lines.reverse();
    return { origin, voucherType, partyName, lines, items: [], otherCurrencies: [], advanceMinor: 0, write: (ctx) => post(ctx, lines, label) };
  };

  if (!party) {
    const to = await moneyAccount(tenantId, input.toAccountId, session);
    return simple("", `Transfer from ${nameOf(bank)} to ${nameOf(to)}`, to._id);
  }
  if (party.type === "account") {
    const account = await Account.findOne({ _id: party.id, tenantId, ...ACTIVE }).session(session).lean<any>();
    if (!account) throw new MoneyEntryError(422, "ACCOUNT_NOT_FOUND", "Choose an active account of this company.");
    if (account.accountClass === "bank" || account.accountClass === "cash") throw bad("Use Bank transfer to move money between your own accounts.");
    if (isAccountClassId(account.accountClass) && getAccountClass(account.accountClass).element === "EQUITY") throw bad(`Enter ${nameOf(account)} as a Journal.`);
    return simple(nameOf(account), `${out ? "Payment" : "Receipt"}: ${nameOf(account)}`, account._id);
  }
  const { name, ids } = await loadParty(tenantId, party, session);
  if (party.type === "employee") {
    // shortcut: salary journals name no employee, so what one person is owed is not known and nothing is split off as an advance; split it when payroll posts per employee.
    return simple(name, `Payment to ${name}`, (await getRoleAccount(tenantId, "salary_payable", { session }))._id, { partnerId: party.id });
  }

  const all = await openItems(tenantId, party.type, ids, session);
  const items = all.filter((i) => i.currencyId === input.currencyId);
  const { applied, advanceMinor } = allocate(input, items);
  const shown = items.map((i, n) => ({ ...i, appliedMinor: applied[n] }));
  const paid = shown.filter((i) => i.appliedMinor > 0);
  const base = { origin, voucherType, partyName: name, items: shown, advanceMinor, otherCurrencies: [...new Set(all.map((i) => i.currencyId))].filter((c) => c !== input.currencyId) };

  // Sales invoices, and money with nothing open: a Payment record, so its advance can be applied or voided in Sales.
  if (party.type === "customer" && !paid.some((i) => i.source === "finance")) {
    const allocations = paid.map((i) => ({ invoiceId: i.id, amount: i.appliedMinor / 100 }));
    const tdsAmount = input.tdsMinor / 100;
    validateAllocations(allocations, amount, 0, tdsAmount);
    const check = await checkReceipt({ tenantId, customerId: party.id, allocations, tdsAmount, currencyId: input.currencyId, exchangeRate: input.exchangeRate }, session);
    if (check.problem || !check.fx) throw bad(check.problem ?? "The invoices could not be checked.");
    const fields = {
      tenantId, customerId: party.id, paymentNumber: "New receipt", paymentDate: date, amountReceived: amount, bankCharges: 0, mode: bank.accountClass === "cash" ? "Cash" : "Bank Transfer",
      depositToAccountId: bank._id, reference: input.reference || undefined, taxDeducted: tdsAmount > 0, tdsAmount, allocations, unusedAmount: advanceMinor / 100,
      status: PAYMENT_STATUS.PAID, paymentType: PAYMENT_TYPE.INVOICE_PAYMENT, customFieldValues: {}, currencyId: check.fx.currencyId, exchangeRate: check.fx.exchangeRate,
    };
    const current = { allocatedTotal: paid.reduce((s, i) => s + i.appliedMinor, 0) / 100, unusedAmount: fields.unusedAmount, bankCharges: 0, tdsAmount, ...check.fx.snapshot };
    const built = await customerPaymentLines({ payment: fields as any, tenantId, current, invoiceNumbers: check.invoices.map((i) => i.number), tx: session ? { session, afterCommit: [] } : null });
    return {
      ...base, lines: built?.lines ?? [],
      write: async ({ tx, userId, idempotency, receiptNumber }) => {
        const payment = await postReceipt({ tenantId, createdBy: userId, fields: { ...fields, paymentNumber: await receiptNumber(), createdBy: userId }, check, tx, idempotency });
        return { journalId: payment.journalEntryIds[0], paymentNumber: payment.paymentNumber };
      },
    };
  }

  // Vendor bills and Finance invoices: every document's line, the advance and one bank line in one journal.
  const rate = input.currencyId === "INR" ? 1 : Number(input.exchangeRate);
  const rupees = (minor: number) => Number(((minor / 100) * rate).toFixed(2));
  const settled = paid.map((i) => ({ doc: i.doc, s: settlementOf(i.doc, i.appliedMinor / 100, input.exchangeRate) }));
  const lines: any[] = [];
  for (const { doc, s } of settled) {
    lines.push(...(await settlementLines({ invoice: doc, tenantId, settlement: s, label: `${out ? "Vendor payment" : "Customer receipt"} for ${doc.name}`, session })));
  }
  const side = out ? 1 : -1;
  const extra = { partnerId: party.id };
  if (advanceMinor > 0) {
    const advance = await getRoleAccount(tenantId, out ? "vendor_advance" : "customer_advance", { session });
    lines.push(line(advance._id, `Advance ${out ? "to" : "from"} ${name}`, side * rupees(advanceMinor), extra));
  }
  if (input.tdsMinor > 0) lines.push(line((await getRoleAccount(tenantId, "tds_receivable", { session }))._id, `TDS deducted by ${name}`, rupees(input.tdsMinor), extra));
  // The bank takes what the other lines leave, so the entry balances to the paisa.
  const bankMinor = lines.reduce((s, l) => s + toMinor(l.credit) - toMinor(l.debit), 0);
  const foreign = input.currencyId === "INR" ? {} : { currencyId: input.currencyId, amountCurrency: -side * amount };
  const label = `${out ? "Payment to" : "Receipt from"} ${name}`;
  lines.push(line(bank._id, label, bankMinor / 100, { ...extra, ...foreign }));
  return {
    ...base, lines,
    write: async (ctx) => {
      const written = await post(ctx, lines, `${label}${paid.length ? `: ${paid.map((i) => i.number).join(", ")}` : ""}`.slice(0, 300));
      for (const { doc, s } of settled) {
        applySettlement(doc, s, date, written.journalId);
        await doc.save({ session: ctx.tx.session });
        if (out) {
          await enqueueModuleEvent(tenantId, "purchase.bill.payment_posted", `${written.journalId}:${doc._id}`, {
            documentId: doc._id, documentNumber: doc.name, status: s.paymentState, journalEntryId: written.journalId, amountMinor: inrMinor(doc, s.amountApplied),
          }, ctx.tx.session);
        }
      }
      return written;
    },
  };
}

/** The posting guard on the planned lines. One-off accounts and transfers must pass it whatever the mode; party payments follow the company's mode, as on their own screens. */
async function checkPlan(tenantId: string, input: MoneyInput, plan: Plan, session: ClientSession | null, userId?: string) {
  const draft: JournalDraft = {
    date: new Date(input.date), origin: plan.origin, voucherType: plan.voucherType, createdBy: userId,
    lines: plan.lines.map((l) => ({ accountId: String(l.accountId), debitMinor: toMinor(l.debit), creditMinor: toMinor(l.credit), partyId: l.partnerId ? String(l.partnerId) : null })),
  };
  const facts = await loadGuardFacts(draft, { tenantId, session });
  const { violations, flags } = evaluateJournal(draft, facts);
  const strict = plan.origin === "manual" || plan.origin === "banking" || (await resolveTenantGuardMode(tenantId, { session })) === "enforce";
  const say = (v: { message: string; fix: string }) => `${v.message} ${v.fix}`;
  return { draft, facts, problems: strict ? violations.map(say) : [], warnings: [...(strict ? [] : violations), ...flags].map(say) };
}

export async function previewMoneyEntry(tenantId: string, input: MoneyInput): Promise<MoneyPreview> {
  const plan = await planMoneyEntry(tenantId, input, null);
  const { draft, facts, problems, warnings } = await checkPlan(tenantId, input, plan, null);
  const net = new Map<string, number>();
  for (const l of draft.lines) net.set(l.accountId, (net.get(l.accountId) ?? 0) + l.debitMinor - l.creditMinor);
  const accountName = (id: string) => facts.accounts.get(id)?.name ?? "Account";
  return {
    lines: draft.lines.map((l) => ({ accountName: accountName(l.accountId), debitMinor: l.debitMinor, creditMinor: l.creditMinor, partyName: l.partyId ? plan.partyName : undefined })),
    balances: [...net].map(([id, minor]) => ({ name: accountName(id), beforeMinor: facts.accounts.get(id)?.balanceMinor ?? 0, afterMinor: (facts.accounts.get(id)?.balanceMinor ?? 0) + minor })),
    items: plan.items.map(({ id, number, date, dueMinor, appliedMinor }) => ({ id, number, date, dueMinor, appliedMinor })),
    advanceMinor: plan.advanceMinor, currencyId: input.currencyId, otherCurrencies: plan.otherCurrencies, partyName: plan.partyName, problems, warnings,
  };
}

/** The draft journal this entry takes the place of: only a manual draft that is not waiting for anyone. */
async function removeReplacedDraft(tenantId: string, id: string, session: ClientSession) {
  const draft = await JournalEntry.findOne({ _id: id, tenantId }).session(session);
  if (!draft || draft.status !== DOCUMENT_STATUS.DRAFT || (draft.voucherStatus ?? VOUCHER_STATUS.DRAFT) !== VOUCHER_STATUS.DRAFT || draft.approvalRequired || journalOrigin(draft as any) !== "manual") {
    throw new MoneyEntryError(409, "JOURNAL_NOT_REPLACEABLE", "This journal is no longer a plain draft, so it cannot be turned into a payment. Reload it.");
  }
  await assertTransactionNotLocked(tenantId, "accountant", draft.header?.date);
  await deleteDraftJournalEntry(tenantId, id, draft, session);
}

export async function postMoneyEntry(tenantId: string, userId: string, input: MoneyInput, requestKey: string) {
  if (!requestKey.trim() || requestKey.length > 200) throw bad("An Idempotency-Key is required to post.");
  const idempotency = { idempotencyKey: `new-entry:${requestKey.trim()}`, payloadHash: crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex") };
  // The counter is outside the transaction (D-16.4), so a retried attempt keeps the number it took.
  let number = "";
  const receiptNumber = async () => (number ||= (await generatePaymentNumber(tenantId)).number);

  return runFinancialTransaction(async (tx) => {
    if (!tx) throw new FinancialTransactionError("Posting is unavailable: the database does not support transactions.", 503);
    const session = tx.session;
    const result = async (journalId: unknown, more: Partial<Written> = {}) => {
      const journal = await JournalEntry.findOne({ _id: journalId, tenantId }, "header.name status").session(session).lean<any>();
      return { journalId: String(journalId), journalNumber: String(journal?.header?.name ?? ""), paymentNumber: more.paymentNumber, heldForReview: Boolean(more.heldForReview) };
    };
    const earlier = await JournalEntry.findOne({ tenantId, idempotencyKey: idempotency.idempotencyKey }, "payloadHash status").session(session).lean<any>();
    if (earlier) {
      if (earlier.payloadHash !== idempotency.payloadHash) throw new MoneyEntryError(409, "IDEMPOTENCY_CONFLICT", "This request was already used for a different entry.");
      return { ...(await result(earlier._id, { heldForReview: earlier.status !== DOCUMENT_STATUS.POSTED })), replayed: true };
    }
    if (input.replacesJournalId) await removeReplacedDraft(tenantId, input.replacesJournalId, session);
    const plan = await planMoneyEntry(tenantId, input, session);
    const { problems } = await checkPlan(tenantId, input, plan, session, userId);
    if (problems.length) throw new MoneyEntryError(422, "POSTING_RULE_FAILED", problems.join(" "));
    const written = await plan.write({ tx, userId, idempotency, receiptNumber });
    return { ...(await result(written.journalId, written)), replayed: false };
  });
}
