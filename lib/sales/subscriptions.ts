import mongoose, { type ClientSession } from "mongoose";
import Organization from "@/models/admin/Organization";
import RevenueSchedule, { type IRevenueSchedulePeriod } from "@/models/sales/RevenueSchedule";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Subscription from "@/models/sales/Subscription";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { postEvent } from "@/lib/accounting/postEvent";
import { resolveSalesParty } from "@/lib/sales/salesEngine";
import { generateInvoiceNumber } from "@/lib/sales/invoiceNumbering";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { toMinor } from "@/lib/events/outbox";
import type { KernelActor } from "@/lib/kernel/types";
import { GST_STATE_CODES, normalizeIndianState } from "@/lib/constants/indianStates";

/**
 * SAL-05 (Cross-module 07 pp. 3-6): Subscriptions, integer-paise deferred revenue schedules,
 * and monthly recognition posting via `postEvent("sales.revenue.recognised")`.
 */

function gstinStateName(gstin?: string): string | undefined {
  if (!gstin) return undefined;
  const m = /^(\d{2})[A-Z]{5}\d{4}[A-Z]/i.exec(gstin.trim());
  return m ? GST_STATE_CODES[m[1]] : undefined;
}

export function buildRatablePeriodsExact(
  totalAmountMinor: number,
  startDate: Date,
  months: number,
  recognition: "ratable" | "point_in_time" = "ratable",
): Array<Omit<IRevenueSchedulePeriod, "_id">> {
  const safeTotal = Math.max(0, Math.round(totalAmountMinor));
  const count = recognition === "point_in_time" ? 1 : Math.max(1, Math.round(months));
  const base = Math.floor(safeTotal / count);
  const remainder = safeTotal - base * count;

  const periods: Array<Omit<IRevenueSchedulePeriod, "_id">> = [];
  const start = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
  for (let i = 0; i < count; i++) {
    const pStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
    const pEnd = new Date(Date.UTC(pStart.getUTCFullYear(), pStart.getUTCMonth() + 1, 0, 23, 59, 59, 999));
    const label = `${pStart.getUTCFullYear()}-${String(pStart.getUTCMonth() + 1).padStart(2, "0")}`;
    // Put rounding remainder on the last period so cumulative recognised never exceeds earned fraction.
    const amt = i === count - 1 ? base + remainder : base;
    periods.push({ periodLabel: label, periodStart: pStart, periodEnd: pEnd, amountMinor: amt });
  }
  return periods;
}

export async function createRevenueScheduleForInvoice(input: {
  tenantId: string;
  subscriptionId?: unknown;
  invoiceId: unknown;
  lineId?: unknown;
  partyId?: unknown;
  customerId?: unknown;
  docNumber: string;
  totalAmountMinor: number;
  startDate: Date;
  months: number;
  recognition?: "ratable" | "point_in_time";
  session?: ClientSession | null;
}) {
  const recognition = input.recognition ?? "ratable";
  const periods = buildRatablePeriodsExact(input.totalAmountMinor, input.startDate, input.months, recognition);
  const [schedule] = await RevenueSchedule.create(
    [
      {
        tenantId: input.tenantId,
        ...(input.subscriptionId ? { subscriptionId: new mongoose.Types.ObjectId(String(input.subscriptionId)) } : {}),
        invoiceId: new mongoose.Types.ObjectId(String(input.invoiceId)),
        ...(input.lineId ? { lineId: new mongoose.Types.ObjectId(String(input.lineId)) } : {}),
        ...(input.partyId ? { partyId: new mongoose.Types.ObjectId(String(input.partyId)) } : {}),
        ...(input.customerId ? { customerId: new mongoose.Types.ObjectId(String(input.customerId)) } : {}),
        docNumber: input.docNumber,
        recognition,
        totalAmountMinor: Math.max(0, Math.round(input.totalAmountMinor)),
        recognisedAmountMinor: 0,
        periods,
        status: periods.length > 0 ? "active" : "completed",
      },
    ],
    { session: input.session ?? undefined },
  );
  return schedule;
}

/**
 * Generates and posts a subscription invoice to deferred revenue (contract liability `customer_advance`
 * for `ratable` subscriptions, or `default_revenue` for `point_in_time`) and creates its `RevenueSchedule`.
 */
export async function issueSubscriptionInvoice(input: {
  tenantId: string;
  subscriptionId: string;
  actor?: KernelActor;
  invoiceDate?: Date | string;
  serviceMonths?: number;
  idempotencyKey?: string;
}): Promise<{ invoice: any; schedule: any; journalEntryId: mongoose.Types.ObjectId }> {
  const { tenantId, subscriptionId } = input;
  const actor: KernelActor = input.actor ?? { kind: "system", id: "system", name: "Subscription Billing", role: "sales" };
  const invoiceDate = input.invoiceDate ? new Date(input.invoiceDate) : new Date();
  const dueDate = new Date(invoiceDate.getTime() + 7 * 24 * 60 * 60 * 1000);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const sub: any = await Subscription.findOne({ _id: subscriptionId, tenantId }).session(session);
    if (!sub) {
      throw new Error(`Subscription "${subscriptionId}" not found.`);
    }

    const partyRef = sub.partyId ?? sub.customerId;
    const resolved = await resolveSalesParty(tenantId, partyRef, { session, requireCustomerRole: false });
    const org = await Organization.findOne({ subdomain: tenantId }).session(session).lean<any>();
    const sellerState = org?.settings?.state;
    const companyGstin = org?.settings?.gstin || org?.settings?.taxId;
    const customerGstin = resolved.gstin;
    const placeOfSupply = resolved.stateName || gstinStateName(customerGstin) || sellerState || "";

    const lineInputs = (Array.isArray(sub.lineItems) ? sub.lineItems : []).map((li: any) => ({
      itemId: li.itemId ? String(li.itemId) : undefined,
      name: String(li.name || sub.profileName || "Subscription"),
      qty: Number(li.qty || 1),
      unit: String(li.unit || "PCS"),
      unitPrice: Number(li.unitPrice || 0),
      discount: Number(li.discount || 0),
      discountMode: li.discountMode === "amount" ? ("amount" as const) : ("percent" as const),
      taxRate: Number(li.taxRate || 0),
      hsn: li.hsn,
    }));

    const totals = computeInvoiceTotals({
      lineItems: lineInputs,
      sellerState: sellerState || gstinStateName(companyGstin) || "",
      placeOfSupply,
      extraDiscount: sub.extraDiscount,
      extraDiscountMode: sub.extraDiscountMode,
    });

    const sellerGstinState = gstinStateName(companyGstin) || sellerState || "";
    const isInter =
      Boolean(placeOfSupply && sellerGstinState) &&
      normalizeIndianState(sellerGstinState) !== normalizeIndianState(placeOfSupply);
    const totalTax = Math.round(totals.totalTax * 100) / 100;
    const igst = isInter ? totalTax : 0;
    const cgst = isInter ? 0 : Math.round((totalTax / 2) * 100) / 100;
    const sgst = isInter ? 0 : Math.round((totalTax - cgst) * 100) / 100;

    const recognition = sub.recognition === "point_in_time" ? "point_in_time" : "ratable";
    const creditAccount = await getRoleAccount(
      tenantId,
      recognition === "ratable" ? "customer_advance" : "default_revenue",
      { session: session ?? undefined },
    );

    const months =
      input.serviceMonths ??
      (sub.billingFrequency === "yearly" || sub.billEveryUnit === "years"
        ? 12 * Math.max(1, Number(sub.billEvery || 1))
        : sub.billingFrequency === "quarterly"
          ? 3
          : Math.max(1, Number(sub.billEvery || 1)));

    const invNumber = (await generateInvoiceNumber(tenantId)).number;
    const lineItems = totals.computedLines.map((c, idx) => ({
      ...lineInputs[idx],
      accountId: creditAccount._id,
      gross: Math.round(c.gross * 100) / 100,
      lineDiscountAmount: Math.round(c.lineDiscountAmount * 100) / 100,
      taxableValue: Math.round(c.taxableValue * 100) / 100,
      taxAmount: Math.round(c.taxAmount * 100) / 100,
      lineTotal: Math.round(c.lineTotal * 100) / 100,
    }));

    const gstBreakup = isInter
      ? igst > 0
        ? [{ label: "IGST", amount: igst }]
        : []
      : [
          ...(cgst > 0 ? [{ label: "CGST", amount: cgst }] : []),
          ...(sgst > 0 ? [{ label: "SGST", amount: sgst }] : []),
        ];

    const [invoice] = await SalesInvoice.create(
      [
        {
          tenantId,
          number: invNumber,
          type: "Regular",
          customerId: resolved.customerId ?? resolved.partnerRefId,
          ...(resolved.partyId ? { partyId: resolved.partyId } : {}),
          invoiceDate,
          dueDate,
          placeOfSupply: placeOfSupply || undefined,
          companyGstin,
          customerGstin,
          lineItems,
          taxableAmount: Math.round(totals.taxableAmount * 100) / 100,
          totalDiscount: Math.round(totals.totalDiscount * 100) / 100,
          totalAmount: Math.round((totals.taxableAmount + totalTax) * 100) / 100,
          taxes: { tds: 0, tcs: 0, gstBreakup },
          status: SALES_INVOICE_STATUS.SAVED,
          notes: `Subscription ${sub.number || sub._id} (${sub.profileName})`,
          ...(mongoose.isValidObjectId(actor.id) ? { createdBy: new mongoose.Types.ObjectId(actor.id) } : {}),
        },
      ],
      { session: session ?? undefined },
    );

    const postTaxes = isInter
      ? igst > 0
        ? [{ kind: "IGST", amount: igst, base: Math.round(totals.taxableAmount * 100) / 100 }]
        : []
      : [
          ...(cgst > 0 ? [{ kind: "CGST", amount: cgst, base: Math.round(totals.taxableAmount * 100) / 100 }] : []),
          ...(sgst > 0 ? [{ kind: "SGST", amount: sgst, base: Math.round(totals.taxableAmount * 100) / 100 }] : []),
        ];

    const postRes = await postEvent(
      { tenantId, actor, session },
      {
        type: "sales.invoice.issued",
        docId: String(invoice._id),
        docNumber: invNumber,
        occurredAt: invoiceDate,
        module: "sales",
        eventId: input.idempotencyKey ?? `sub-inv:${String(invoice._id)}`,
        payload: {
          version: 1,
          docNumber: invNumber,
          partnerId: String(resolved.partnerRefId),
          total: Math.round((totals.taxableAmount + totalTax) * 100) / 100,
          companyGstin,
          customerGstin,
          supplierState: sellerGstinState || undefined,
          placeOfSupply: placeOfSupply || undefined,
          lines: lineItems.map((l) => ({
            accountId: String(l.accountId),
            taxable: l.taxableValue,
            description: l.name,
          })),
          taxes: postTaxes,
        },
      },
    );

    if (postRes.ok === false) {
      throw new Error(`Subscription invoice posting failed (${postRes.code}): ${postRes.detail}`);
    }

    invoice.journalEntryIds = [postRes.entryId];
    invoice.postedSnapshot = {
      taxableAmount: Math.round(totals.taxableAmount * 100) / 100,
      totalTax,
      tcsAmount: 0,
      tdsAmount: 0,
      cgst,
      sgst,
      igst,
    };
    await invoice.save({ session: session ?? undefined });

    const schedule =
      recognition === "ratable"
        ? await createRevenueScheduleForInvoice({
            tenantId,
            subscriptionId: sub._id,
            invoiceId: invoice._id,
            partyId: resolved.partyId,
            customerId: resolved.customerId ?? resolved.partnerRefId,
            docNumber: invNumber,
            totalAmountMinor: toMinor(totals.taxableAmount),
            startDate: invoiceDate,
            months,
            recognition,
            session,
          })
        : null;

    return {
      invoice: invoice.toObject(),
      schedule: schedule ? schedule.toObject() : null,
      journalEntryId: postRes.entryId,
    };
  });
}

/**
 * Recognises all due periods across active `revenue_schedules` up to `asOf` (`periodStart <= asOf`),
 * posting `Dr customer_advance / Cr default_revenue` via `postEvent("sales.revenue.recognised")`.
 */
export async function runRevenueRecognitionForTenant(
  tenantId: string,
  opts: { asOf?: Date; actor?: KernelActor } = {},
): Promise<{ schedulesChecked: number; periodsRecognised: number; totalRecognisedMinor: number }> {
  const asOf = opts.asOf ?? new Date();
  const actor: KernelActor = opts.actor ?? { kind: "system", id: "system", name: "Revenue Recognition Job", role: "sales" };

  const active = await RevenueSchedule.find({
    tenantId,
    status: "active",
    recognition: "ratable",
    "periods.periodStart": { $lte: asOf },
  })
    .select("_id")
    .lean<Array<{ _id: mongoose.Types.ObjectId }>>();

  let periodsRecognised = 0;
  let totalRecognisedMinor = 0;

  for (const row of active) {
    await runFinancialTransaction(async (tx) => {
      const session = tx?.session ?? null;
      const sched = await RevenueSchedule.findOne({ _id: row._id, tenantId, status: "active", recognition: "ratable" }).session(session);
      if (!sched) return;

      const partnerId = String(sched.customerId ?? sched.partyId ?? "");
      if (!partnerId) return;

      let changed = false;
      for (const p of sched.periods) {
        if (p.recognisedAt || p.periodStart.getTime() > asOf.getTime() || !(p.amountMinor > 0)) continue;
        const postRes = await postEvent(
          { tenantId, actor, session },
          {
            type: "sales.revenue.recognised",
            docId: `${String(sched._id)}:${p.periodLabel}`,
            docNumber: sched.docNumber,
            occurredAt: asOf,
            module: "sales",
            eventId: `revrec:${String(sched._id)}:${p.periodLabel}`,
            payload: {
              version: 1,
              docNumber: sched.docNumber,
              partnerId,
              amount: p.amountMinor / 100,
              periodLabel: p.periodLabel,
              scheduleId: String(sched._id),
            },
          },
        );
        if (postRes.ok === false) {
          throw new Error(`Revenue recognition failed (${postRes.code}): ${postRes.detail}`);
        }
        p.recognisedAt = asOf;
        p.journalEntryId = postRes.entryId;
        sched.recognisedAmountMinor += p.amountMinor;
        periodsRecognised += 1;
        totalRecognisedMinor += p.amountMinor;
        changed = true;
      }

      if (sched.periods.every((p) => p.recognisedAt || p.amountMinor === 0)) {
        sched.status = "completed";
        changed = true;
      }
      if (changed) {
        await sched.save({ session: session ?? undefined });
      }
    });
  }

  return {
    schedulesChecked: active.length,
    periodsRecognised,
    totalRecognisedMinor,
  };
}
