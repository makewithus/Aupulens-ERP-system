import mongoose from "mongoose";
import PaymentRun, { type IPaymentRun } from "@/models/finance/PaymentRun";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { appendAudit } from "@/lib/audit/chain";
import { DOCUMENT_STATUS, PAYMENT_STATE, VOUCHER_TYPE } from "@/lib/constants/statuses";

/**
 * §67.17 FIN-E01 / GT-FIN-E01 / Guard I-13:
 * MSME-first vendor payment runs with verified beneficiary bank details,
 * strict maker-checker SoD, NEFT/RTGS bank file export, and per-line settlement confirmation.
 */

export class PaymentRunError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PaymentRunError";
  }
}

export interface VendorBankOverride {
  partyId: string;
  isMsme?: boolean;
  accountNumber: string;
  ifsc: string;
}

function maskAccount(acct: string): string {
  const clean = acct.replace(/\s+/g, "");
  return clean.length <= 4 ? clean : `${"*".repeat(Math.max(2, clean.length - 4))}${clean.slice(-4)}`;
}

export async function createPaymentRun(
  tenantId: string,
  input: {
    billIds: string[];
    bankAccountId: string;
    createdBy: string;
    bankDetailsByParty?: VendorBankOverride[];
  },
): Promise<IPaymentRun> {
  if (!input.billIds.length) throw new PaymentRunError(400, "NO_BILLS", "Pick at least one due vendor bill.");
  const bankDetailsMap = new Map((input.bankDetailsByParty ?? []).map((b) => [b.partyId, b]));

  const bills = await Invoice.find({
    _id: { $in: input.billIds.map((id) => new mongoose.Types.ObjectId(id)) },
    tenantId,
    state: DOCUMENT_STATUS.POSTED,
  }).lean<Array<Record<string, any>>>();
  if (bills.length !== input.billIds.length) {
    throw new PaymentRunError(404, "BILL_NOT_FOUND", "One or more posted vendor bills were not found.");
  }

  const partyIds = [...new Set(bills.map((b) => String(b.partnerId)).filter(Boolean))];
  const partners = partyIds.length
    ? await Customer.find({ _id: { $in: partyIds }, tenantId })
        .select("_id header.name otherInfo isMsme bankAccount accountNumber ifscCode")
        .lean<Array<Record<string, any>>>()
    : [];
  const partnerById = new Map(partners.map((p) => [String(p._id), p]));

  const builtItems = bills.map((b) => {
    const pid = String(b.partnerId);
    const partner = partnerById.get(pid);
    const ov = bankDetailsMap.get(pid);
    const accountNum = String(
      ov?.accountNumber || partner?.accountNumber || partner?.bankAccount?.accountNumber || "",
    ).trim();
    const ifsc = String(ov?.ifsc || partner?.ifscCode || partner?.bankAccount?.ifsc || "")
      .trim()
      .toUpperCase();
    const billNo = String(b.name || b.invoiceNumber || b._id);
    // I-13: beneficiary bank details must be present/verified before queueing
    if (!accountNum || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new PaymentRunError(
        422,
        "BANK_DETAILS_UNVERIFIED",
        `Vendor bank account/IFSC missing or invalid for bill ${billNo} (I-13).`,
      );
    }
    const residual = Number(b.amountResidual ?? b.amountTotal ?? 0);
    const amountMinor = Math.round(residual * 100);
    if (amountMinor <= 0) {
      throw new PaymentRunError(422, "BILL_ALREADY_PAID", `Bill ${billNo} has no balance due.`);
    }
    const isMsme = Boolean(ov?.isMsme ?? partner?.isMsme ?? partner?.otherInfo?.isMsme);
    return {
      billId: new mongoose.Types.ObjectId(String(b._id)),
      billNumber: billNo,
      partyId: new mongoose.Types.ObjectId(pid),
      partyName: String(partner?.header?.name || b.partnerName || "Vendor"),
      isMsme,
      dueDate: b.dueDate ? new Date(b.dueDate) : undefined,
      amountMinor,
      beneficiaryAccountMasked: maskAccount(accountNum),
      beneficiaryIfsc: ifsc,
      status: "pending" as const,
    };
  });

  // Sort MSME suppliers first, then earliest due date
  builtItems.sort((a, b) => {
    if (a.isMsme !== b.isMsme) return a.isMsme ? -1 : 1;
    return (a.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER);
  });

  const totalMinor = builtItems.reduce((s, i) => s + i.amountMinor, 0);
  const runNumber = `PAYRUN/${new mongoose.Types.ObjectId().toString().slice(-6).toUpperCase()}`;
  const run = await PaymentRun.create({
    tenantId,
    runNumber,
    bankAccountId: new mongoose.Types.ObjectId(input.bankAccountId),
    status: "draft",
    totalMinor,
    items: builtItems,
    createdBy: input.createdBy,
  });

  await appendAudit({
    tenantId,
    objectType: "payment_run",
    objectId: run._id,
    action: "create",
    actor: { kind: "user", id: input.createdBy },
    docNumber: runNumber,
    after: { totalMinor, count: builtItems.length, msmeCount: builtItems.filter((i) => i.isMsme).length },
  });

  return run.toObject();
}

export async function approvePaymentRun(
  tenantId: string,
  runId: string,
  approverId: string,
): Promise<IPaymentRun> {
  const existing = await PaymentRun.findOne({ _id: runId, tenantId }).lean<IPaymentRun | null>();
  if (!existing) throw new PaymentRunError(404, "RUN_NOT_FOUND", "Payment run not found.");
  if (existing.createdBy === approverId) {
    throw new PaymentRunError(403, "SOD_VIOLATION", "Creator cannot approve their own payment run (FIN-E01).");
  }
  if (existing.status !== "draft") {
    throw new PaymentRunError(409, "INVALID_STATUS", "Only draft payment runs can be approved.");
  }

  const csvRows = [
    "Bill,Vendor,MSME,IFSC,MaskedAccount,AmountINR",
    ...existing.items.map(
      (i) =>
        `${i.billNumber},${i.partyName.replace(/,/g, " ")},${i.isMsme ? "YES" : "NO"},${i.beneficiaryIfsc},${i.beneficiaryAccountMasked},${(i.amountMinor / 100).toFixed(2)}`,
    ),
  ];

  const updated = await PaymentRun.findOneAndUpdate(
    { _id: runId, tenantId, status: "draft" },
    {
      $set: {
        status: "exported",
        approvedBy: approverId,
        approvedAt: new Date(),
        bankFileCsv: csvRows.join("\n"),
      },
    },
    { new: true },
  ).lean<IPaymentRun>();

  await appendAudit({
    tenantId,
    objectType: "payment_run",
    objectId: existing._id,
    action: "approve",
    fromState: "draft",
    toState: "exported",
    actor: { kind: "user", id: approverId },
    docNumber: existing.runNumber,
  });

  return updated!;
}

export async function settlePaymentRunFeedback(
  tenantId: string,
  runId: string,
  feedback: Array<{ billId: string; status: "confirmed" | "rejected"; reason?: string }>,
  actorId: string,
  date = new Date(),
): Promise<IPaymentRun> {
  return runFinancialTransaction(async (tx) => {
    const run = await PaymentRun.findOne({ _id: runId, tenantId }).session(tx.session);
    if (!run) throw new PaymentRunError(404, "RUN_NOT_FOUND", "Payment run not found.");
    if (run.status !== "approved" && run.status !== "exported") {
      throw new PaymentRunError(409, "RUN_NOT_APPROVED", "Payment run must be approved/exported before settlement.");
    }

    const apRole = await getRoleAccount(tenantId, "ap_control", { session: tx.session });
    const feedbackMap = new Map(feedback.map((f) => [f.billId, f]));

    for (const item of run.items) {
      const fb = feedbackMap.get(String(item.billId));
      if (!fb || item.status !== "pending") continue;
      if (fb.status === "rejected") {
        item.status = "rejected";
        item.rejectionReason = fb.reason || "Bank rejected instruction";
        continue;
      }

      const amountRupees = item.amountMinor / 100;
      const je = await createPostedJournalEntry(
        {
          tenantId,
          origin: "purchase",
          voucherType: VOUCHER_TYPE.PAYMENT,
          header: { journalType: "bank", date, ref: `${run.runNumber}:${item.billNumber}` },
          lineIds: [
            {
              accountId: apRole._id as mongoose.Types.ObjectId,
              partnerId: item.partyId,
              debit: amountRupees,
              credit: 0,
              label: `Bill payment ${item.billNumber}`,
            },
            {
              accountId: run.bankAccountId,
              debit: 0,
              credit: amountRupees,
              label: `NEFT/RTGS ${run.runNumber}`,
            },
          ],
          createdBy: actorId,
        },
        tx,
        { emitEvent: false },
      );

      await Invoice.updateOne(
        { _id: item.billId, tenantId },
        { $inc: { amountResidual: -amountRupees }, $set: { paymentState: PAYMENT_STATE.PAID } },
        { session: tx.session },
      );
      item.status = "confirmed";
      item.journalId = je._id as mongoose.Types.ObjectId;
    }

    run.status = "settled";
    run.settledAt = new Date();
    await run.save({ session: tx.session });
    return run.toObject();
  });
}

