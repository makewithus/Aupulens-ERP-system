import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { resolveRoleAccounts } from "@/lib/accounting/accountRoles";
import { builtInRates } from "@/lib/country-packs/rateTables";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { CommandError } from "@/lib/commands/errors";
import { registerCommand } from "@/lib/commands/registry";
import type {
  CommandCheck,
  CommandDefinition,
  DraftPreviewLine,
  DraftResult,
  MasterSnapshot,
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
      .select("_id name partnerId vendorId moveType invoiceDate dueDate amountTotal amountResidual")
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
    { name: "account", type: "account", required: false, description: "Expense or open bill account" },
    { name: "bank", type: "bank_account", required: true, description: "Payment bank or cash account", filter: { bankOnly: true } },
    { name: "date", type: "date", required: false, description: "Payment date (defaults to today)" },
    { name: "tax", type: "tax_words", required: false, description: "Optional explicit GST/TDS hint" },
    { name: "memo", type: "text", required: false, description: "Payment narration" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const amountMinor = Number(resolved.slots.amount?.value ?? 0);
    const partyId = String(resolved.slots.party?.targetId ?? "");
    const partyName = String(resolved.slots.party?.label ?? resolved.slots.party?.rawText ?? "Vendor");
    const bankAcc = findAccountInSnap(snap, resolved.slots.bank?.targetId);
    if (!amountMinor || !partyId || !bankAcc) {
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

    const tds = computeTdsForExpense(amountMinor, category, entryDate, roleRow?.tax, resolved.slots.tax?.rawText ?? null);
    const netPaidMinor = amountMinor - tds.tdsMinor;

    const openBillsForParty = (snap.openBills ?? []).filter(
      (b) => String(b.partnerId) === partyId || String(b.vendorId) === partyId,
    );

    const checks: CommandCheck[] = [];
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

    // Case A: Settling open unpaid vendor bills (`purchase.bill.paid`) when no expense category overrides it
    if (!explicitExpId && openBillsForParty.length > 0) {
      let remaining = amountMinor;
      const allocations: Array<{ billId: string; billName: string; settleMinor: number }> = [];
      for (const bill of openBillsForParty) {
        if (remaining <= 0) break;
        const resMinor = Math.round(Number(bill.amountResidual ?? 0) * 100);
        if (resMinor <= 0) continue;
        const take = Math.min(remaining, resMinor);
        allocations.push({ billId: String(bill._id), billName: String(bill.name), settleMinor: take });
        remaining -= take;
      }

      const allocatedMinor = amountMinor - remaining;
      const unallocatedMinor = remaining;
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
          narration: `Settle ${allocations.map((a) => a.billName).join(", ")}`,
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
          allocations,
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
        subject: { type: "finance.payment", id: partyId, label: `Payment to ${partyName}` },
        amountMinor,
        undoPlan: { undoClass: "U1", action: "reverse_entry" },
        async executePost({ tenantId, session }) {
          for (const alloc of allocations) {
            const bill = await Invoice.findOne({ _id: alloc.billId, tenantId }).session(session ?? null);
            if (bill) {
              const nextRes = Math.max(0, Number(((bill.amountResidual ?? 0) - moneyFmt(alloc.settleMinor)).toFixed(2)));
              bill.amountResidual = nextRes;
              bill.paymentState = nextRes <= 0 ? "paid" : "partial";
              await bill.save({ session: session ?? undefined });
            }
          }
          return { docType: "finance.payment", docId: allocations[0]?.billId ?? partyId };
        },
      };
    }

    // Case B: Immediate expense payment (`finance.expense.paid`, GT-DA-01)
    let expenseAcc = explicitExpId ? findAccountInSnap(snap, explicitExpId) : undefined;
    if (!expenseAcc && category !== "other") {
      expenseAcc = snap.accounts.find(
        (a) =>
          a.isPosting !== false &&
          a.accountClass !== "group" &&
          new RegExp(category, "i").test(`${a.accountName ?? ""} ${a.name ?? ""}`),
      );
    }
    if (!expenseAcc) {
      expenseAcc =
        snap.accounts.find((a) => a.isPosting !== false && a.accountClass === "other_expense") ??
        (await resolveRoleFallback(snap.tenantId, "default_expense"));
    }
    if (!expenseAcc) {
      throw new CommandError("ACCOUNTS_NOT_CONFIGURED", 422, "Missing active expense account in Chart of Accounts.");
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

    let tdsMinor = 0;
    const taxText = resolved.slots.tax?.rawText ?? "";
    const pctMatch = taxText.match(/(\d+(?:\.\d+)?)\s*%/);
    if (pctMatch) {
      tdsMinor = Math.round((netMinor * Number(pctMatch[1])) / 100);
    }
    const grossSettleMinor = netMinor + tdsMinor;

    const openInvs = (snap.openInvoices ?? []).filter((inv) => String(inv.partnerId) === partyId);
    let remaining = grossSettleMinor;
    const allocations: Array<{ invoiceId: string; invoiceName: string; settleMinor: number }> = [];
    for (const inv of openInvs) {
      if (remaining <= 0) break;
      const resMinor = Math.round(Number(inv.amountResidual ?? 0) * 100);
      if (resMinor <= 0) continue;
      const take = Math.min(remaining, resMinor);
      allocations.push({ invoiceId: String(inv._id), invoiceName: String(inv.name), settleMinor: take });
      remaining -= take;
    }

    const allocatedMinor = grossSettleMinor - remaining;
    const unallocatedMinor = remaining;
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
        ? [{ accountId: String(arAcc._id), accountCode: arAcc.code, accountName: acctLabel(arAcc), debitMinor: 0, creditMinor: allocatedMinor, partnerId: partyId, partyName, narration: `Settle ${allocations.map((a) => a.invoiceName).join(", ")}` }]
        : []),
      ...(unallocatedMinor > 0 && advAcc
        ? [{ accountId: String(advAcc._id), accountCode: advAcc.code, accountName: acctLabel(advAcc), debitMinor: 0, creditMinor: unallocatedMinor, partnerId: partyId, partyName, narration: `Customer advance - ${partyName}` }]
        : []),
    ];

    const docNumber = `RCPT-${isoDate.replace(/-/g, "")}`;
    return {
      draft: { partyId, partyName, bankAccountId: String(bankAcc._id), netMinor, tdsMinor, allocatedMinor, unallocatedMinor, allocations, date: isoDate },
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
      subject: { type: "finance.receipt", id: partyId, label: `Receipt from ${partyName} ₹${moneyFmt(netMinor).toLocaleString("en-IN")}` },
      amountMinor: netMinor,
      undoPlan: { undoClass: "U1", action: "reverse_entry" },
      async executePost({ tenantId, session }) {
        for (const alloc of allocations) {
          const inv = await Invoice.findOne({ _id: alloc.invoiceId, tenantId }).session(session ?? null);
          if (inv) {
            const nextRes = Math.max(0, Number(((inv.amountResidual ?? 0) - moneyFmt(alloc.settleMinor)).toFixed(2)));
            inv.amountResidual = nextRes;
            inv.paymentState = nextRes <= 0 ? "paid" : "partial";
            await inv.save({ session: session ?? undefined });
          }
        }
        return { docType: "finance.receipt", docId: allocations[0]?.invoiceId ?? partyId };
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

