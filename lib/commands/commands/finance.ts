import { documentFxRate, inrMinor, normalizeCurrency } from "@/lib/accounting/fxRate";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { resolveRoleAccounts } from "@/lib/accounting/accountRoles";
import { builtInRates } from "@/lib/country-packs/rateTables";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { CommandError } from "@/lib/commands/errors";
import { registerCommand } from "@/lib/commands/registry";
import type {
  AllocationDelta,
  CommandCheck,
  CommandDefinition,
  DraftPreviewLine,
  DraftResult,
  MasterSnapshot,
  Question,
  ResolvedCommand,
} from "@/lib/commands/types";

/**
 * PRD §70 / FTG §70.7 Launch Finance Commands:
 * - `fin.payment.make` (open bill settlement or immediate expense w/ TDS Sec 194I/194J/194C)
 * - `fin.receipt.record` (customer receipt allocation or customer advance)
 * - `fin.transfer.bank` (contra transfer)
 * - `fin.accrual.create` (accrual journal w/ U1 mirror undo)
 * - `fin.journal.reclass` (SoD-enforced reclassification journal)
 */

/** "TDS 10%", "TDS @ 7.5%", "TDS of 2%" or "10% TDS". */
const TDS_RATE_RE = /\btds\s*(?:@|at|of|:)?\s*(\d+(?:\.\d+)?)\s*%|(\d+(?:\.\d+)?)\s*%\s*tds\b/i;

function acctLabel(a: Record<string, any> | undefined): string {
  if (!a) return "Account";
  return String(a.accountName || a.name || a.code || "Account");
}

function moneyFmt(minor: number): number {
  return Number((minor / 100).toFixed(2));
}

function detectExpenseCategory(text: string): "rent" | "professional" | "contractor" | "other" {
  const lower = text.toLowerCase();
  if (/\b(rent|lease)\b/.test(lower)) return "rent";
  if (/\b(legal|audit|consult|advisory|professional|accountant|ca fee)\b/.test(lower)) return "professional";
  if (/\b(contractor|maintenance|repair|cleaning|security)\b/.test(lower)) return "contractor";
  return "other";
}

function computeTdsForExpense(
  amountMinor: number,
  category: string,
  asOf: Date,
  partyTax?: { tdsSection?: string; tdsRate?: number; lowerDeductionCert?: { rate: number; validTo: Date } },
  explicitTaxText?: string | null,
): { tdsMinor: number; section: string; ratePct: number; note: string } {
  if (explicitTaxText && /\b(no\s*tds|tds\s*0|exempt)\b/i.test(explicitTaxText)) {
    return { tdsMinor: 0, section: "none", ratePct: 0, note: "TDS explicitly omitted by instruction" };
  }

  // Active Lower Deduction Certificate overrides default statutory rate
  if (partyTax?.lowerDeductionCert && new Date(partyTax.lowerDeductionCert.validTo) >= asOf) {
    const rate = Number(partyTax.lowerDeductionCert.rate ?? 0);
    const tdsMinor = Math.round((amountMinor * rate) / 100);
    return {
      tdsMinor,
      section: partyTax.tdsSection ?? "197",
      ratePct: rate,
      note: `TDS Sec ${partyTax.tdsSection ?? "197"} (${rate}%) per Lower Deduction Certificate`,
    };
  }

  const tdsRows = builtInRates<{ legacy?: string; rate?: number }>("IN", "tds_rates", asOf);

  if (category === "rent" || partyTax?.tdsSection === "194I") {
    const row = tdsRows.find((r) => r.key === "393(1):194I:rent_land_building");
    const rate = partyTax?.tdsRate ?? row?.value.rate ?? 10;
    const section = row?.value.legacy ?? "194I";
    const thresholdMinor = 5_000_000; // ₹50,000 monthly rent threshold
    if (amountMinor > thresholdMinor) {
      const tdsMinor = Math.round((amountMinor * rate) / 100);
      return { tdsMinor, section, ratePct: rate, note: `TDS Sec ${section} (${rate}%) deducted above ₹50,000 threshold` };
    }
    return { tdsMinor: 0, section, ratePct: rate, note: `TDS Sec ${section} (${rate}%) not due (<= ₹50,000 threshold)` };
  }

  if (category === "professional" || partyTax?.tdsSection === "194J") {
    const row = tdsRows.find((r) => r.key === "393(1):194J:professional_fees_other_royalty");
    const rate = partyTax?.tdsRate ?? row?.value.rate ?? 10;
    const section = row?.value.legacy ?? "194J";
    if (amountMinor > 3_000_000) {
      const tdsMinor = Math.round((amountMinor * rate) / 100);
      return { tdsMinor, section, ratePct: rate, note: `TDS Sec ${section} (${rate}%) deducted above ₹30,000 threshold` };
    }
    return { tdsMinor: 0, section, ratePct: rate, note: `TDS Sec ${section} not due (<= ₹30,000 threshold)` };
  }

  if (category === "contractor" || partyTax?.tdsSection === "194C") {
    const row = tdsRows.find((r) => r.key === "393(1):194C:contractor_others");
    const rate = partyTax?.tdsRate ?? row?.value.rate ?? 2;
    const section = row?.value.legacy ?? "194C";
    if (amountMinor > 3_000_000) {
      const tdsMinor = Math.round((amountMinor * rate) / 100);
      return { tdsMinor, section, ratePct: rate, note: `TDS Sec ${section} (${rate}%) deducted above ₹30,000 threshold` };
    }
    return { tdsMinor: 0, section, ratePct: rate, note: `TDS Sec ${section} not due (<= ₹30,000 threshold)` };
  }

  return { tdsMinor: 0, section: "none", ratePct: 0, note: "No TDS triggered" };
}

export async function loadMasterSnapshot(
  tenantId: string,
  actor: MasterSnapshot["actor"],
  now: Date = new Date(),
): Promise<MasterSnapshot> {
  const [accounts, parties, openInvoicesAndBills] = await Promise.all([
    Account.find({ tenantId, isActive: { $ne: false }, status: { $ne: "archived" } })
      .select("_id code accountCode name accountName accountClass element controlRole account_type isPosting isSystemSeeded")
      .lean<Array<Record<string, any>>>(),
    Party.find({ tenantId, $or: [{ mergedInto: { $exists: false } }, { mergedInto: null }] })
      .select("_id displayName legalName nameNorm gstins tags")
      .lean<Array<Record<string, any>>>(),
    Invoice.find({
      tenantId,
      state: DOCUMENT_STATUS.POSTED,
      paymentState: { $ne: "paid" },
      amountResidual: { $gt: 0 },
      moveType: { $in: ["in_invoice", "out_invoice"] },
    })
      .select("_id name partnerId vendorId moveType invoiceDate dueDate amountUntaxed amountTotal amountResidual currencyId exchangeRate journalId")
      .sort({ dueDate: 1, invoiceDate: 1 })
      .lean<Array<Record<string, any>>>(),
  ]);

  return {
    tenantId,
    actor,
    now,
    accounts,
    parties,
    openBills: openInvoicesAndBills.filter((d) => d.moveType === "in_invoice"),
    openInvoices: openInvoicesAndBills.filter((d) => d.moveType === "out_invoice"),
  };
}

function findAccountInSnap(snap: MasterSnapshot, id?: string): Record<string, any> | undefined {
  if (!id) return undefined;
  return snap.accounts.find((a) => String(a._id) === id);
}

async function resolveRoleFallback(tenantId: string, roleId: Parameters<typeof resolveRoleAccounts>[1][number]): Promise<Record<string, any> | undefined> {
  try {
    const map = await resolveRoleAccounts(tenantId, [roleId], { persist: false });
    const a = map.get(roleId);
    return a ? (a as unknown as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}

/** What is due on a document, in rupees as the ledger holds it (COR-18: a foreign document converts at its own rate). */
const dueMinor = (doc: Record<string, any>) => inrMinor(doc, doc.amountResidual);
const isForeign = (doc: Record<string, any>) => normalizeCurrency(doc.currencyId) !== "INR";

/** A command carries rupees only, so a foreign document settles here in full at its own rate; the payment form takes the bank's rate and part payments. */
function assertSettlesHere(doc: Record<string, any>, settleMinor: number) {
  if (!isForeign(doc)) return;
  documentFxRate(doc);
  if (settleMinor !== dueMinor(doc)) {
    throw new CommandError("FX_PART_PAYMENT", 422, `${doc.name} is in ${doc.currencyId}. Record a part payment, or a payment at another exchange rate, on the document itself.`);
  }
}
const inr = (minor: number) => `₹${moneyFmt(minor).toLocaleString("en-IN")}`;

const SETTLE_OLDEST = "settle:oldest";
const SETTLE_NONE = "settle:none";

type Settlement =
  | { question: Question }
  | { amountMinor: number; allocations: Array<{ doc: Record<string, any>; settleMinor: number }>; unallocatedMinor: number };

/**
 * DA-C08: open bills/invoices win over new documents. An exact amount matches on its own; anything else is the
 * person's choice. `docs` are oldest first. Paying a picked bill pays what is due on it; a receipt keeps the amount received.
 */
function settleOpenDocuments(
  kind: "payment" | "receipt",
  docs: Array<Record<string, any>>,
  statedMinor: number,
  partyName: string,
  choice: unknown,
): Settlement {
  const open = docs.filter((d) => dueMinor(d) > 0);
  const fill = (targets: Array<Record<string, any>>, amountMinor: number): Settlement => {
    let left = amountMinor;
    const allocations: Array<{ doc: Record<string, any>; settleMinor: number }> = [];
    for (const doc of targets) {
      const settleMinor = Math.min(left, dueMinor(doc));
      if (settleMinor <= 0) break;
      assertSettlesHere(doc, settleMinor);
      allocations.push({ doc, settleMinor });
      left -= settleMinor;
    }
    return { amountMinor, allocations, unallocatedMinor: left };
  };

  if (open.length === 0 || choice === SETTLE_NONE) return fill([], statedMinor);
  if (choice === SETTLE_OLDEST) return fill(open, statedMinor);
  const picked = open.find((d) => choice === `settle:${String(d._id)}`);
  if (picked) return fill([picked], kind === "payment" ? dueMinor(picked) : statedMinor);

  const exact = open.filter((d) => dueMinor(d) === statedMinor);
  if (exact.length === 1) return fill(exact, statedMinor);
  const totalDue = open.reduce((sum, d) => sum + dueMinor(d), 0);
  if (totalDue === statedMinor) return fill(open, statedMinor);

  const extra = statedMinor - totalDue;
  const shown = (exact.length > 1 ? exact : open).slice(0, 3);
  const option = (id: string, label: string) => ({ id, label, score: 1 });
  return {
    question: {
      id: "q_settlement",
      slot: "settlement",
      kind: "pick",
      prompt: `${partyName} has ${inr(totalDue)} open on ${open.length === 1 ? String(open[0].name) : `${open.length} documents`}, not ${inr(statedMinor)}. What is this for?`,
      options: [
        ...shown.map((d) =>
          option(`settle:${String(d._id)}`, kind === "payment" ? `Pay ${inr(dueMinor(d))} due on ${d.name}` : `Apply ${inr(statedMinor)} to ${d.name} (${inr(dueMinor(d))} due)`),
        ),
        option(SETTLE_OLDEST, `Settle ${inr(Math.min(statedMinor, totalDue))}, oldest first${extra > 0 ? `, and keep ${inr(extra)} as an advance` : ""}`),
        option(SETTLE_NONE, kind === "payment" ? "None of these: record a new expense" : "None of these: record a customer advance"),
      ],
    },
  };
}

/** A builder result that only asks: no event and no lines, so nothing can post from it. */
function askInstead(question: Question, subject: DraftResult["subject"], draft: Record<string, unknown>): DraftResult {
  return { draft: { ...draft, needs: question.slot }, questions: [question], checks: [], subject };
}

/** Applies the previewed allocations in the posting transaction; a document that moved since the preview stops it. */
async function applyAllocations(
  tenantId: string,
  allocations: Array<{ doc: Record<string, any>; settleMinor: number }>,
  session: mongoose.ClientSession | null,
): Promise<AllocationDelta[]> {
  const deltas: AllocationDelta[] = [];
  for (const { doc, settleMinor } of allocations) {
    const row = await Invoice.findOne({ _id: doc._id, tenantId }).session(session);
    const before = row ? dueMinor(row) : -1;
    if (!row || before !== dueMinor(doc)) {
      throw new CommandError("PREVIEW_STALE", 409, `${doc.name} changed since this preview was prepared. Please review it again.`);
    }
    assertSettlesHere(row, settleMinor);
    // The undo restores the document's own currency, so its deltas are kept in it.
    const ownBefore = Math.round(Number(row.amountResidual ?? 0) * 100);
    const ownSettled = isForeign(row) ? ownBefore : settleMinor;
    deltas.push({ invoiceId: String(row._id), settleMinor: ownSettled, residualBeforeMinor: ownBefore, paymentStateBefore: row.paymentState });
    row.amountResidual = moneyFmt(ownBefore - ownSettled);
    row.paymentState = before === settleMinor ? PAYMENT_STATE.PAID : PAYMENT_STATE.PARTIAL;
    await row.save({ session: session ?? undefined });
  }
  return deltas;
}

type TdsInfo = ReturnType<typeof computeTdsForExpense>;

/**
 * F31: bills that already had TDS withheld when they were booked. Proof is a TDS payable credit on the bill's own
 * journal, or (imported bills have no journal) an unpaid balance short of the total by exactly the TDS due on it.
 */
async function billsWithTdsWithheld(
  tenantId: string,
  bills: Array<Record<string, any>>,
  tdsAccountId: string | undefined,
  tdsFor: (amountMinor: number) => TdsInfo,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const bill of bills) {
    const id = String(bill._id);
    const totalMinor = inrMinor(bill, bill.amountTotal);
    const gap = totalMinor - dueMinor(bill);
    const bases = [totalMinor, inrMinor(bill, bill.amountUntaxed)];
    if (gap > 0 && bases.some((base) => tdsFor(base).tdsMinor === gap)) {
      out.add(id);
      continue;
    }
    if (!tdsAccountId) continue;
    const booked = await JournalEntry.exists({
      tenantId,
      status: DOCUMENT_STATUS.POSTED,
      isReversed: { $ne: true },
      "source.eventType": { $ne: "purchase.bill.paid" },
      $or: [
        ...(bill.journalId ? [{ _id: bill.journalId }] : []),
        { "source.docId": id },
        { "header.name": `JE/${bill.name}` },
        { "header.ref": String(bill.name) },
      ],
      lineIds: { $elemMatch: { accountId: new mongoose.Types.ObjectId(tdsAccountId), credit: { $gt: 0 } } },
    });
    if (booked) out.add(id);
  }
  return out;
}

export const finPaymentMake: CommandDefinition = {
  id: "fin.payment.make",
  module: "finance",
  kind: "write",
  version: 1,
  permission: "finance.payment.release",
  eventType: "finance.expense.paid",
  sensitivity: "sensitive",
  undoClass: "U1",
  confidenceThreshold: 0.78,
  formHref: "/finance/accounting/payables",
  examples: ["Paid ₹60,000 rent to Sharma from HDFC"],
  slots: [
    { name: "amount", type: "money", required: true, description: "Payment gross amount" },
    { name: "party", type: "party", required: true, description: "Payee vendor/landlord", filter: { partyRole: "vendor" } },
    { name: "account", type: "account", required: false, description: "Expense account", filter: { disallowControl: true } },
    { name: "bank", type: "bank_account", required: true, description: "Payment bank or cash account", filter: { bankOnly: true } },
    { name: "date", type: "date", required: false, description: "Payment date (defaults to today)" },
    { name: "tax", type: "tax_words", required: false, description: "Optional explicit GST/TDS hint" },
    { name: "memo", type: "text", required: false, description: "Payment narration" },
    { name: "settlement", type: "selector", required: false, description: "Which open document this settles (asked, never guessed)" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const statedMinor = Number(resolved.slots.amount?.value ?? 0);
    const partyId = String(resolved.slots.party?.targetId ?? "");
    const partyName = String(resolved.slots.party?.label ?? resolved.slots.party?.rawText ?? "Vendor");
    const bankAcc = findAccountInSnap(snap, resolved.slots.bank?.targetId);
    if (!statedMinor || !partyId || !bankAcc) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Amount, party, and bank account are required to build payment preview.");
    }

    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const entryDate = new Date(`${isoDate}T00:00:00.000Z`);
    const explicitExpId = resolved.slots.account?.targetId;
    const explicitExpText = resolved.slots.account?.rawText ?? "";
    const memoText = String(resolved.slots.memo?.value ?? "").trim();
    const category = detectExpenseCategory(`${explicitExpText} ${memoText}`);

    const roleRow = await PartyRole.findOne({ tenantId: snap.tenantId, partyId, role: "vendor" })
      .select("tax")
      .lean<{ tax?: { tdsSection?: string; tdsRate?: number; lowerDeductionCert?: { rate: number; validTo: Date } } } | null>();

    const tdsFor = (baseMinor: number) =>
      computeTdsForExpense(baseMinor, category, entryDate, roleRow?.tax, resolved.slots.tax?.rawText ?? null);

    const openBillsForParty = (snap.openBills ?? []).filter(
      (b) => String(b.partnerId) === partyId || String(b.vendorId) === partyId,
    );

    const subject = { type: "finance.payment", id: partyId, label: `Payment to ${partyName}` };
    const settlement = settleOpenDocuments("payment", openBillsForParty, statedMinor, partyName, resolved.slots.settlement?.value);
    if ("question" in settlement) return askInstead(settlement.question, subject, { partyId, partyName, statedMinor });
    const { amountMinor, allocations, unallocatedMinor } = settlement;

    const checks: CommandCheck[] = [];
    let tdsBaseMinor = amountMinor;
    if (allocations.length > 0) {
      const withheld = await billsWithTdsWithheld(
        snap.tenantId,
        allocations.map((a) => a.doc),
        (await resolveRoleFallback(snap.tenantId, "tds_payable"))?._id?.toString(),
        tdsFor,
      );
      const done = allocations.filter((a) => withheld.has(String(a.doc._id)));
      tdsBaseMinor -= done.reduce((sum, a) => sum + a.settleMinor, 0);
      if (done.length > 0) {
        checks.push({
          code: "TDS_ALREADY_WITHHELD",
          severity: "info",
          message: `TDS was already withheld on ${done.map((a) => a.doc.name).join(", ")}; none is deducted again.`,
        });
      }
    }
    const tds = tdsFor(tdsBaseMinor);
    const netPaidMinor = amountMinor - tds.tdsMinor;
    if (tds.tdsMinor > 0) {
      checks.push({
        code: `TDS_${tds.section}`,
        severity: "info",
        message: tds.note,
      });
    }

    // Duplicate check (same gross amount in past 7 days on posted journals)
    const sevenDaysAgo = new Date(entryDate.getTime() - 7 * 86_400_000);
    const recentSimilar = await JournalEntry.exists({
      tenantId: snap.tenantId,
      status: DOCUMENT_STATUS.POSTED,
      "header.date": { $gte: sevenDaysAgo, $lte: entryDate },
      "lineIds.debit": moneyFmt(amountMinor),
    });
    if (recentSimilar) {
      checks.push({
        code: "DUPLICATE_AMOUNT_WARNING",
        severity: "warn",
        message: `Another posted journal of ₹${moneyFmt(amountMinor).toLocaleString("en-IN")} exists within 7 days.`,
      });
    }

    // Case A: settling open vendor bills (`purchase.bill.paid`), whatever purpose was named (DA-C08)
    if (allocations.length > 0) {
      const allocatedMinor = amountMinor - unallocatedMinor;
      const apAcc =
        findAccountInSnap(snap, snap.accounts.find((a) => a.controlRole === "AP")?._id) ??
        (await resolveRoleFallback(snap.tenantId, "ap_control"));
      const advAcc = snap.accounts.find((a) => a.isPosting !== false && a.accountClass === "advance_to_supplier") ?? apAcc;
      const tdsAcc = tds.tdsMinor > 0 ? await resolveRoleFallback(snap.tenantId, "tds_payable") : undefined;

      const lines: DraftPreviewLine[] = [];
      if (allocatedMinor > 0 && apAcc) {
        lines.push({
          accountId: String(apAcc._id),
          accountCode: apAcc.code,
          accountName: acctLabel(apAcc),
          debitMinor: allocatedMinor,
          creditMinor: 0,
          partnerId: partyId,
          partyName: partyName,
          narration: `Settle ${allocations.map((a) => a.doc.name).join(", ")}`,
        });
      }
      if (unallocatedMinor > 0 && advAcc) {
        lines.push({
          accountId: String(advAcc._id),
          accountCode: advAcc.code,
          accountName: acctLabel(advAcc),
          debitMinor: unallocatedMinor,
          creditMinor: 0,
          partnerId: partyId,
          partyName: partyName,
          narration: `Supplier advance - ${partyName}`,
        });
      }
      if (tds.tdsMinor > 0 && tdsAcc) {
        lines.push({
          accountId: String(tdsAcc._id),
          accountCode: tdsAcc.code,
          accountName: acctLabel(tdsAcc),
          debitMinor: 0,
          creditMinor: tds.tdsMinor,
          narration: `TDS ${tds.section} - ${partyName}`,
        });
      }
      lines.push({
        accountId: String(bankAcc._id),
        accountCode: bankAcc.code,
        accountName: acctLabel(bankAcc),
        debitMinor: 0,
        creditMinor: netPaidMinor,
        partnerId: partyId,
        partyName: partyName,
        narration: memoText || `Payment to ${partyName}`,
      });

      const docNumber = `PAY-${isoDate.replace(/-/g, "")}`;
      return {
        draft: {
          mode: "bill_settlement",
          partyId,
          partyName,
          bankAccountId: String(bankAcc._id),
          bankName: acctLabel(bankAcc),
          grossMinor: amountMinor,
          tdsMinor: tds.tdsMinor,
          tdsSection: tds.section,
          netPaidMinor,
          allocations: allocations.map((a) => ({ billId: String(a.doc._id), billName: String(a.doc.name), settleMinor: a.settleMinor })),
          date: isoDate,
        },
        event: {
          type: "purchase.bill.paid",
          version: 1,
          docId: "", // populated with commandRunId by preview/execute
          docNumber,
          occurredAt: entryDate,
          module: "finance",
          payload: {
            docNumber,
            partnerId: partyId,
            allocated: moneyFmt(allocatedMinor),
            unallocated: moneyFmt(unallocatedMinor),
            tds: moneyFmt(tds.tdsMinor),
            netPaid: moneyFmt(netPaidMinor),
            paymentAccountId: String(bankAcc._id),
          },
        },
        lines,
        checks,
        subject,
        amountMinor,
        undoPlan: { undoClass: "U1", action: "reverse_entry" },
        async executePost({ tenantId, session }) {
          return {
            docType: "finance.payment",
            docId: String(allocations[0].doc._id),
            allocations: await applyAllocations(tenantId, allocations, session),
          };
        },
      };
    }

    // Case B: Immediate expense payment (`finance.expense.paid`, GT-DA-01)
    let expenseAcc = explicitExpId ? findAccountInSnap(snap, explicitExpId) : undefined;
    if (!expenseAcc && category !== "other") {
      const named = snap.accounts.filter(
        (a) => a.isPosting !== false && a.element === "EXPENSE" && new RegExp(`\\b${category}\\b`, "i").test(`${a.accountName ?? ""} ${a.name ?? ""}`),
      );
      if (named.length === 1) expenseAcc = named[0];
    }
    if (!expenseAcc) {
      // DEC-DA-03: an unstated or unmatched purpose is asked for, never defaulted.
      return askInstead(
        {
          id: "q_account",
          slot: "account",
          kind: "input",
          prompt: `What was the ${inr(amountMinor)} to ${partyName} for? Name the expense account.`,
        },
        subject,
        { partyId, partyName, statedMinor },
      );
    }

    const tdsAcc = tds.tdsMinor > 0 ? await resolveRoleFallback(snap.tenantId, "tds_payable") : undefined;
    const narration = memoText || `${category === "other" ? "Expense" : category[0].toUpperCase() + category.slice(1)} — ${partyName}`;

    const lines: DraftPreviewLine[] = [
      {
        accountId: String(expenseAcc._id),
        accountCode: expenseAcc.code,
        accountName: acctLabel(expenseAcc),
        debitMinor: amountMinor,
        creditMinor: 0,
        partnerId: partyId,
        partyName,
        narration,
      },
      ...(tds.tdsMinor > 0 && tdsAcc
        ? [
            {
              accountId: String(tdsAcc._id),
              accountCode: tdsAcc.code,
              accountName: acctLabel(tdsAcc),
              debitMinor: 0,
              creditMinor: tds.tdsMinor,
              narration: `TDS Sec ${tds.section}`,
            },
          ]
        : []),
      {
        accountId: String(bankAcc._id),
        accountCode: bankAcc.code,
        accountName: acctLabel(bankAcc),
        debitMinor: 0,
        creditMinor: netPaidMinor,
        partnerId: partyId,
        partyName,
        narration,
      },
    ];

    const docNumber = `EXP-${isoDate.replace(/-/g, "")}`;
    return {
      draft: {
        mode: "expense_payment",
        partyId,
        partyName,
        expenseAccountId: String(expenseAcc._id),
        expenseAccountName: acctLabel(expenseAcc),
        bankAccountId: String(bankAcc._id),
        bankName: acctLabel(bankAcc),
        grossMinor: amountMinor,
        tdsMinor: tds.tdsMinor,
        tdsSection: tds.section,
        tdsRatePct: tds.ratePct,
        netPaidMinor,
        date: isoDate,
        narration,
      },
      event: {
        type: "finance.expense.paid",
        version: 1,
        docId: "",
        docNumber,
        occurredAt: entryDate,
        module: "finance",
        payload: {
          docNumber,
          partnerId: partyId,
          expenseAccountId: String(expenseAcc._id),
          paymentAccountId: String(bankAcc._id),
          gross: moneyFmt(amountMinor),
          tds: moneyFmt(tds.tdsMinor),
          netPaid: moneyFmt(netPaidMinor),
          tdsSection: tds.section,
          narration,
        },
      },
      lines,
      checks,
      subject: { type: "finance.expense_payment", id: partyId, label: `${narration} ₹${moneyFmt(amountMinor).toLocaleString("en-IN")}` },
      amountMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
    };
  },
};

export const finReceiptRecord: CommandDefinition = {
  id: "fin.receipt.record",
  module: "finance",
  kind: "write",
  version: 1,
  permission: "finance.payment.release",
  eventType: "sales.payment.received",
  sensitivity: "routine",
  undoClass: "U1",
  confidenceThreshold: 0.78,
  formHref: "/finance/accounting/receivables",
  examples: ["Received ₹1,50,000 from Acme Traders into HDFC"],
  slots: [
    { name: "amount", type: "money", required: true, description: "Receipt amount" },
    { name: "party", type: "party", required: true, description: "Customer", filter: { partyRole: "customer" } },
    { name: "bank", type: "bank_account", required: true, description: "Deposit bank or cash account", filter: { bankOnly: true } },
    { name: "date", type: "date", required: false, description: "Receipt date" },
    { name: "tax", type: "tax_words", required: false, description: "Optional TDS deducted by customer" },
    { name: "memo", type: "text", required: false, description: "Receipt narration" },
    { name: "settlement", type: "selector", required: false, description: "Which open document this settles (asked, never guessed)" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const netMinor = Number(resolved.slots.amount?.value ?? 0);
    const partyId = String(resolved.slots.party?.targetId ?? "");
    const partyName = String(resolved.slots.party?.label ?? "Customer");
    const bankAcc = findAccountInSnap(snap, resolved.slots.bank?.targetId);
    if (!netMinor || !partyId || !bankAcc) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Amount, customer, and deposit bank account are required.");
    }

    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const entryDate = new Date(`${isoDate}T00:00:00.000Z`);

    const subject = { type: "finance.receipt", id: partyId, label: `Receipt from ${partyName} ${inr(netMinor)}` };
    // Only a TDS phrase is TDS; a GST % never is. The rate applies to the gross settled, and the amount received is net of it.
    const taxText = resolved.slots.tax?.rawText ?? "";
    let grossSettleMinor = netMinor;
    if (/\btds\b/i.test(taxText) && !/\b(no|without)\s+tds\b/i.test(taxText)) {
      const m = taxText.match(TDS_RATE_RE);
      const rate = Number(m?.[1] ?? m?.[2] ?? NaN);
      if (!(rate >= 0 && rate < 100)) {
        return askInstead(
          { id: "q_tax", slot: "tax", kind: "input", prompt: `What TDS rate did ${partyName} deduct? For example "TDS 10%", or "no TDS".` },
          subject,
          { partyId, partyName, netMinor },
        );
      }
      grossSettleMinor = Math.round((netMinor * 100) / (100 - rate));
    }
    const tdsMinor = grossSettleMinor - netMinor;

    const openInvs = (snap.openInvoices ?? []).filter((inv) => String(inv.partnerId) === partyId);
    const settlement = settleOpenDocuments("receipt", openInvs, grossSettleMinor, partyName, resolved.slots.settlement?.value);
    if ("question" in settlement) return askInstead(settlement.question, subject, { partyId, partyName, netMinor, tdsMinor });
    const { allocations, unallocatedMinor } = settlement;
    const allocatedMinor = grossSettleMinor - unallocatedMinor;
    const arAcc = allocatedMinor > 0 ? await resolveRoleFallback(snap.tenantId, "ar_control") : undefined;
    const advAcc = unallocatedMinor > 0 ? await resolveRoleFallback(snap.tenantId, "customer_advance") : undefined;
    const tdsAcc = tdsMinor > 0 ? await resolveRoleFallback(snap.tenantId, "tds_receivable") : undefined;

    const lines: DraftPreviewLine[] = [
      {
        accountId: String(bankAcc._id),
        accountCode: bankAcc.code,
        accountName: acctLabel(bankAcc),
        debitMinor: netMinor,
        creditMinor: 0,
        partnerId: partyId,
        partyName,
        narration: `Receipt from ${partyName}`,
      },
      ...(tdsMinor > 0 && tdsAcc
        ? [{ accountId: String(tdsAcc._id), accountCode: tdsAcc.code, accountName: acctLabel(tdsAcc), debitMinor: tdsMinor, creditMinor: 0, narration: `TDS receivable - ${partyName}` }]
        : []),
      ...(allocatedMinor > 0 && arAcc
        ? [{ accountId: String(arAcc._id), accountCode: arAcc.code, accountName: acctLabel(arAcc), debitMinor: 0, creditMinor: allocatedMinor, partnerId: partyId, partyName, narration: `Settle ${allocations.map((a) => a.doc.name).join(", ")}` }]
        : []),
      ...(unallocatedMinor > 0 && advAcc
        ? [{ accountId: String(advAcc._id), accountCode: advAcc.code, accountName: acctLabel(advAcc), debitMinor: 0, creditMinor: unallocatedMinor, partnerId: partyId, partyName, narration: `Customer advance - ${partyName}` }]
        : []),
    ];

    const docNumber = `RCPT-${isoDate.replace(/-/g, "")}`;
    return {
      draft: { partyId, partyName, bankAccountId: String(bankAcc._id), netMinor, tdsMinor, allocatedMinor, unallocatedMinor, allocations: allocations.map((a) => ({ invoiceId: String(a.doc._id), invoiceName: String(a.doc.name), settleMinor: a.settleMinor })), date: isoDate },
      event: {
        type: "sales.payment.received",
        version: 1,
        docId: "",
        docNumber,
        occurredAt: entryDate,
        module: "finance",
        payload: {
          docNumber,
          partnerId: partyId,
          netReceived: moneyFmt(netMinor),
          allocated: moneyFmt(allocatedMinor),
          unallocated: moneyFmt(unallocatedMinor),
          charges: 0,
          tds: moneyFmt(tdsMinor),
          depositAccountId: String(bankAcc._id),
        },
      },
      lines,
      checks: [],
      subject,
      amountMinor: netMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
      async executePost({ tenantId, session }) {
        return {
          docType: "finance.receipt",
          docId: allocations[0] ? String(allocations[0].doc._id) : partyId,
          allocations: await applyAllocations(tenantId, allocations, session),
        };
      },
    };
  },
};

export const finTransferBank: CommandDefinition = {
  id: "fin.transfer.bank",
  module: "finance",
  kind: "write",
  version: 1,
  permission: "finance.journal.post",
  eventType: "finance.bank.transferred",
  sensitivity: "routine",
  undoClass: "U1",
  confidenceThreshold: 0.82,
  formHref: "/finance/accounting/banking",
  examples: ["Transfer ₹2,00,000 from HDFC to ICICI"],
  slots: [
    { name: "amount", type: "money", required: true, description: "Transfer amount" },
    { name: "fromBank", type: "bank_account", required: true, description: "Source bank/cash", filter: { bankOnly: true } },
    { name: "toBank", type: "bank_account", required: true, description: "Destination bank/cash", filter: { bankOnly: true } },
    { name: "date", type: "date", required: false, description: "Transfer date" },
    { name: "memo", type: "text", required: false, description: "Contra narration" },
  ],
  build(resolved: ResolvedCommand, snap: MasterSnapshot): DraftResult {
    const amountMinor = Number(resolved.slots.amount?.value ?? 0);
    const fromAcc = findAccountInSnap(snap, resolved.slots.fromBank?.targetId);
    const toAcc = findAccountInSnap(snap, resolved.slots.toBank?.targetId);
    if (!amountMinor || !fromAcc || !toAcc) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Amount, source bank, and destination bank are required.");
    }
    if (String(fromAcc._id) === String(toAcc._id)) {
      throw new CommandError("SAME_ACCOUNT", 422, "Source and destination bank accounts must be different.");
    }

    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const entryDate = new Date(`${isoDate}T00:00:00.000Z`);
    const docNumber = `XFER-${isoDate.replace(/-/g, "")}`;

    const lines: DraftPreviewLine[] = [
      { accountId: String(toAcc._id), accountCode: toAcc.code, accountName: acctLabel(toAcc), debitMinor: amountMinor, creditMinor: 0, narration: `Transfer from ${acctLabel(fromAcc)}` },
      { accountId: String(fromAcc._id), accountCode: fromAcc.code, accountName: acctLabel(fromAcc), debitMinor: 0, creditMinor: amountMinor, narration: `Transfer to ${acctLabel(toAcc)}` },
    ];

    return {
      draft: { fromBankId: String(fromAcc._id), fromBankName: acctLabel(fromAcc), toBankId: String(toAcc._id), toBankName: acctLabel(toAcc), amountMinor, date: isoDate },
      event: {
        type: "finance.bank.transferred",
        version: 1,
        docId: "",
        docNumber,
        occurredAt: entryDate,
        module: "finance",
        payload: { docNumber, fromBankAccountId: String(fromAcc._id), toBankAccountId: String(toAcc._id), amount: moneyFmt(amountMinor) },
      },
      lines,
      checks: [],
      subject: { type: "finance.bank_transfer", id: String(fromAcc._id), label: `Transfer ₹${moneyFmt(amountMinor).toLocaleString("en-IN")} ${acctLabel(fromAcc)} → ${acctLabel(toAcc)}` },
      amountMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
    };
  },
};

export const finAccrualCreate: CommandDefinition = {
  id: "fin.accrual.create",
  module: "finance",
  kind: "write",
  version: 1,
  permission: "finance.journal.post",
  eventType: "finance.accrual.created",
  sensitivity: "routine",
  undoClass: "U1",
  confidenceThreshold: 0.78,
  formHref: "/finance/accounting/journals/new",
  examples: ["Accrue ₹45,000 audit fee expense"],
  slots: [
    { name: "amount", type: "money", required: true, description: "Accrual amount" },
    { name: "account", type: "account", required: true, description: "Expense account", filter: { disallowControl: true } },
    { name: "party", type: "party", required: false, description: "Optional vendor" },
    { name: "date", type: "date", required: false, description: "Accrual date" },
    { name: "memo", type: "text", required: false, description: "Accrual narration" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const amountMinor = Number(resolved.slots.amount?.value ?? 0);
    const expAcc = findAccountInSnap(snap, resolved.slots.account?.targetId);
    if (!amountMinor || !expAcc) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Amount and expense account are required for accrual.");
    }
    const accruedAcc =
      snap.accounts.find((a) => a.isPosting !== false && a.accountClass === "accrued_expense") ??
      (await resolveRoleFallback(snap.tenantId, "grni"));
    if (!accruedAcc) {
      throw new CommandError("ACCOUNTS_NOT_CONFIGURED", 422, "No accrued expenses account found in Chart of Accounts.");
    }

    const partyId = resolved.slots.party?.targetId ? String(resolved.slots.party.targetId) : undefined;
    const partyName = resolved.slots.party?.label ? String(resolved.slots.party.label) : undefined;
    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const entryDate = new Date(`${isoDate}T00:00:00.000Z`);
    const docNumber = `ACCR-${isoDate.replace(/-/g, "")}`;
    const narration = String(resolved.slots.memo?.value ?? `${acctLabel(expAcc)}${partyName ? ` — ${partyName}` : ""}`);

    const lines: DraftPreviewLine[] = [
      { accountId: String(expAcc._id), accountCode: expAcc.code, accountName: acctLabel(expAcc), debitMinor: amountMinor, creditMinor: 0, ...(partyId ? { partnerId: partyId, partyName } : {}), narration },
      { accountId: String(accruedAcc._id), accountCode: accruedAcc.code, accountName: acctLabel(accruedAcc), debitMinor: 0, creditMinor: amountMinor, ...(partyId ? { partnerId: partyId, partyName } : {}), narration: `Accrued expense - ${docNumber}` },
    ];

    return {
      draft: { expenseAccountId: String(expAcc._id), accruedAccountId: String(accruedAcc._id), partyId, amountMinor, date: isoDate, narration },
      event: {
        type: "finance.accrual.created",
        version: 1,
        docId: "",
        docNumber,
        occurredAt: entryDate,
        module: "finance",
        payload: {
          docNumber,
          expenseAccountId: String(expAcc._id),
          accruedAccountId: String(accruedAcc._id),
          ...(partyId ? { partnerId: partyId } : {}),
          amount: moneyFmt(amountMinor),
          narration,
        },
      },
      lines,
      checks: [],
      subject: { type: "finance.accrual", id: String(expAcc._id), label: `Accrual ₹${moneyFmt(amountMinor).toLocaleString("en-IN")} (${acctLabel(expAcc)})` },
      amountMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
    };
  },
};

export const finJournalReclass: CommandDefinition = {
  id: "fin.journal.reclass",
  module: "finance",
  kind: "write",
  version: 1,
  permission: "finance.journal.post",
  eventType: "journal.manual.posted",
  sensitivity: "sensitive",
  undoClass: "U1",
  confidenceThreshold: 0.82,
  formHref: "/finance/accounting/journals/new",
  examples: ["Reclassify ₹25,000 from Office Supplies to Software Subscriptions"],
  slots: [
    { name: "amount", type: "money", required: true, description: "Reclassification amount" },
    { name: "fromAccount", type: "account", required: true, description: "Source posting account", filter: { disallowControl: true } },
    { name: "toAccount", type: "account", required: true, description: "Destination posting account", filter: { disallowControl: true } },
    { name: "date", type: "date", required: false, description: "Journal date" },
    { name: "memo", type: "text", required: false, description: "Reason for reclassification" },
  ],
  build(resolved: ResolvedCommand, snap: MasterSnapshot): DraftResult {
    const amountMinor = Number(resolved.slots.amount?.value ?? 0);
    const fromAcc = findAccountInSnap(snap, resolved.slots.fromAccount?.targetId);
    const toAcc = findAccountInSnap(snap, resolved.slots.toAccount?.targetId);
    if (!amountMinor || !fromAcc || !toAcc) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Amount, source account, and destination account are required.");
    }
    if (String(fromAcc._id) === String(toAcc._id)) {
      throw new CommandError("SAME_ACCOUNT", 422, "From and to accounts must be different.");
    }

    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const entryDate = new Date(`${isoDate}T00:00:00.000Z`);
    const docNumber = `RECLS-${isoDate.replace(/-/g, "")}`;
    const narration = String(resolved.slots.memo?.value ?? `Reclassify ${acctLabel(fromAcc)} → ${acctLabel(toAcc)}`);

    const lines: DraftPreviewLine[] = [
      { accountId: String(toAcc._id), accountCode: toAcc.code, accountName: acctLabel(toAcc), debitMinor: amountMinor, creditMinor: 0, narration },
      { accountId: String(fromAcc._id), accountCode: fromAcc.code, accountName: acctLabel(fromAcc), debitMinor: 0, creditMinor: amountMinor, narration },
    ];

    return {
      draft: { fromAccountId: String(fromAcc._id), toAccountId: String(toAcc._id), amountMinor, date: isoDate, narration, requiresApproval: true },
      event: {
        type: "journal.manual.posted",
        version: 1,
        docId: "",
        docNumber,
        occurredAt: entryDate,
        module: "finance",
        payload: {
          docNumber,
          requiresApproval: true,
          lines: [
            { accountId: String(toAcc._id), debit: moneyFmt(amountMinor), credit: 0, label: narration },
            { accountId: String(fromAcc._id), debit: 0, credit: moneyFmt(amountMinor), label: narration },
          ],
        },
      },
      lines,
      checks: [
        { code: "SOD_REQUIRED", severity: "info", message: "Manual reclassification requires sign-off from a different approver (SoD)." },
      ],
      subject: { type: "finance.journal", id: String(toAcc._id), label: `Reclassify ₹${moneyFmt(amountMinor).toLocaleString("en-IN")} ${acctLabel(fromAcc)} → ${acctLabel(toAcc)}` },
      amountMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
    };
  },
};

export const FINANCE_COMMANDS: CommandDefinition[] = [
  finPaymentMake,
  finReceiptRecord,
  finTransferBank,
  finAccrualCreate,
  finJournalReclass,
];

export function registerFinanceCommands(): void {
  for (const def of FINANCE_COMMANDS) registerCommand(def);
}

export function isValidObjectIdString(id: unknown): id is string {
  return typeof id === "string" && mongoose.isValidObjectId(id);
}

