import mongoose from "mongoose";
import PaymentRun, { type IPaymentRun, type IPaymentRunItem } from "@/models/finance/PaymentRun";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { decrypt, encryptVersioned } from "@/lib/crypto";
import { normalizeCurrency, paymentFxRate } from "@/lib/accounting/fxRate";
import { postInvoicePayment } from "@/lib/accounting/payments";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { appendAudit } from "@/lib/audit/chain";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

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

function sanitizeRunForCaller(run: IPaymentRun): IPaymentRun {
  return {
    ...run,
    items: (run.items ?? []).map((item) => {
      const rest = { ...item };
      delete rest.beneficiaryAccountEncrypted;
      return rest;
    }),
  };
}

export async function createPaymentRun(
  tenantId: string,
  input: {
    billIds: string[];
    bankAccountId: string;
    createdBy: string;
    bankDetailsByParty?: VendorBankOverride[];
    /** COR-18: the bank's rate per currency for foreign bills; without one a bill pays at its own rate. */
    fxRates?: Record<string, unknown>;
  },
): Promise<IPaymentRun> {
  if (!input.billIds.length) throw new PaymentRunError(400, "NO_BILLS", "Pick at least one due vendor bill.");
  const uniqueBillIds = [...new Set(input.billIds.map((id) => String(id).trim()))];
  if (uniqueBillIds.length !== input.billIds.length) {
    throw new PaymentRunError(400, "DUPLICATE_BILL_IDS", "Each vendor bill may appear only once in a payment run.");
  }
  if (uniqueBillIds.some((id) => !mongoose.isValidObjectId(id))) {
    throw new PaymentRunError(400, "INVALID_BILL_ID", "One or more bill IDs are invalid.");
  }
  if (!mongoose.isValidObjectId(input.bankAccountId)) {
    throw new PaymentRunError(422, "INVALID_BANK_ACCOUNT", "A valid company bank or cash account is required.");
  }
  const sourceBank = await Account.findOne({
    _id: new mongoose.Types.ObjectId(input.bankAccountId),
    tenantId,
    isActive: { $ne: false },
    isPosting: { $ne: false },
    accountClass: { $in: ["bank", "cash"] },
  })
    .select("_id")
    .lean();
  if (!sourceBank) {
    throw new PaymentRunError(422, "INVALID_BANK_ACCOUNT", "Payment run bank account must be an active bank or cash posting account in this workspace.");
  }

  const billOids = uniqueBillIds.map((id) => new mongoose.Types.ObjectId(id));
  const overlap = await PaymentRun.findOne({
    tenantId,
    status: { $in: ["draft", "approved", "exported"] },
    items: { $elemMatch: { billId: { $in: billOids }, status: "pending" } },
  })
    .select("runNumber")
    .lean<{ runNumber?: string } | null>();
  if (overlap) {
    throw new PaymentRunError(
      409,
      "BILL_ALREADY_IN_RUN",
      `One or more bills are already pending in open payment run ${overlap.runNumber ?? ""}.`,
    );
  }

  const bankDetailsMap = new Map((input.bankDetailsByParty ?? []).map((b) => [b.partyId, b]));

  const bills = await Invoice.find({
    _id: { $in: billOids },
    tenantId,
    moveType: "in_invoice",
    state: DOCUMENT_STATUS.POSTED,
  }).lean<Array<Record<string, any>>>();
  if (bills.length !== billOids.length) {
    throw new PaymentRunError(404, "BILL_NOT_FOUND", "One or more posted vendor bills (in_invoice) were not found.");
  }

  const partyIds = [...new Set(bills.map((b) => String(b.partnerId)).filter(Boolean))];
  const partners = partyIds.length
    ? await Customer.find({ _id: { $in: partyIds }, tenantId })
        .select("_id header.name otherInfo isMsme bankAccount accountNumber ifscCode")
        .lean<Array<Record<string, any>>>()
    : [];
  const partnerById = new Map(partners.map((p) => [String(p._id), p]));

  const builtItems: IPaymentRunItem[] = bills.map((b) => {
    const pid = String(b.partnerId);
    const partner = partnerById.get(pid);
    const ov = bankDetailsMap.get(pid);
    const storedAcct = String(partner?.accountNumber || partner?.bankAccount?.accountNumber || "").trim();
    const storedIfsc = String(partner?.ifscCode || partner?.bankAccount?.ifsc || "")
      .trim()
      .toUpperCase();
    const accountNum = String(ov?.accountNumber || storedAcct).trim();
    const ifsc = String(ov?.ifsc || storedIfsc)
      .trim()
      .toUpperCase();
    const bankDetailsOverridden = Boolean(ov && (accountNum !== storedAcct || ifsc !== storedIfsc));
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
    const currencyId = normalizeCurrency(b.currencyId);
    const paymentRate = paymentFxRate(b, input.fxRates?.[currencyId]);
    const amountMinor = Math.round(Number((residual * paymentRate * 100).toFixed(4)));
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
      ...(currencyId === "INR" ? {} : { currencyId, foreignAmountMinor: Math.round(residual * 100), paymentRate }),
      beneficiaryAccountMasked: maskAccount(accountNum),
      beneficiaryAccountEncrypted: encryptVersioned(accountNum),
      beneficiaryIfsc: ifsc,
      bankDetailsOverridden,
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
    after: {
      totalMinor,
      count: builtItems.length,
      msmeCount: builtItems.filter((i) => i.isMsme).length,
      overriddenCount: builtItems.filter((i) => i.bankDetailsOverridden).length,
    },
  });

  return sanitizeRunForCaller(run.toObject());
}

export async function approvePaymentRun(
  tenantId: string,
  runId: string,
  approverId: string,
  options?: { confirmBankOverrides?: boolean },
): Promise<IPaymentRun> {
  const existing = await PaymentRun.findOne({ _id: runId, tenantId }).lean<IPaymentRun | null>();
  if (!existing) throw new PaymentRunError(404, "RUN_NOT_FOUND", "Payment run not found.");
  if (existing.createdBy === approverId) {
    throw new PaymentRunError(403, "SOD_VIOLATION", "Creator cannot approve their own payment run (FIN-E01).");
  }
  if (existing.status !== "draft") {
    throw new PaymentRunError(409, "INVALID_STATUS", "Only draft payment runs can be approved.");
  }

  // I-13: beneficiary overrides must be explicitly confirmed by the independent approver.
  const overriddenBills = existing.items.filter((i) => i.bankDetailsOverridden).map((i) => i.billNumber);
  if (overriddenBills.length > 0 && !options?.confirmBankOverrides) {
    throw new PaymentRunError(
      409,
      "BANK_DETAILS_APPROVAL_REQUIRED",
      `Verify and explicitly confirm overridden beneficiary bank details for: ${overriddenBills.join(", ")} (I-13).`,
    );
  }

  const csvRows = [
    "Bill,Vendor,MSME,IFSC,AccountNumber,AmountINR",
    ...existing.items.map((i) => {
      if (!i.beneficiaryAccountEncrypted) {
        throw new PaymentRunError(422, "BANK_ACCOUNT_MISSING_EXECUTABLE", `Missing executable bank account for bill ${i.billNumber}.`);
      }
      const acct = decrypt(i.beneficiaryAccountEncrypted).replace(/[,\r\n]/g, "");
      const safeName = i.partyName.replace(/[,\r\n]/g, " ");
      return `${i.billNumber},${safeName},${i.isMsme ? "YES" : "NO"},${i.beneficiaryIfsc},${acct},${(i.amountMinor / 100).toFixed(2)}`;
    }),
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
    after: { bankOverridesConfirmed: Boolean(options?.confirmBankOverrides), overriddenBills },
  });

  return sanitizeRunForCaller(updated!);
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

    const feedbackMap = new Map(feedback.map((f) => [f.billId, f]));

    for (const item of run.items) {
      const fb = feedbackMap.get(String(item.billId));
      if (!fb || item.status !== "pending") continue;
      if (fb.status === "rejected") {
        item.status = "rejected";
        item.rejectionReason = fb.reason || "Bank rejected instruction";
        continue;
      }

      const bill = await Invoice.findOne({ _id: item.billId, tenantId, moveType: "in_invoice" }).session(tx.session);
      if (!bill) {
        throw new PaymentRunError(404, "BILL_NOT_FOUND", `Vendor bill ${item.billNumber} not found.`);
      }
      const residualMinor = Math.round(Number(bill.amountResidual ?? bill.amountTotal ?? 0) * 100);
      // The bill's own currency: older foreign items stored it in amountMinor.
      const payMinor = item.foreignAmountMinor ?? item.amountMinor;
      if (payMinor > residualMinor) {
        throw new PaymentRunError(
          409,
          "BILL_OVERPAYMENT",
          `Cannot settle ${(payMinor / 100).toFixed(2)} for ${item.billNumber}; only ${(residualMinor / 100).toFixed(2)} remains due.`,
        );
      }

      // The bill screen's payment service: period lock, part-payment rounding, realised exchange gain or loss, paid date.
      const paid = await postInvoicePayment({
        invoice: bill,
        tenantId,
        createdBy: actorId,
        amount: payMinor / 100,
        paymentDate: date,
        paymentAccountId: String(run.bankAccountId),
        reference: `${run.runNumber}:${item.billNumber}`,
        paymentRate: item.paymentRate,
        tx,
      });
      await bill.save({ session: tx.session });
      item.status = "confirmed";
      item.journalId = paid.journalEntryId;
    }

    if (!run.items.some((i) => i.status === "pending")) {
      run.status = "settled";
      run.settledAt = new Date();
    }
    await run.save({ session: tx.session });
    return sanitizeRunForCaller(run.toObject());
  });
}

