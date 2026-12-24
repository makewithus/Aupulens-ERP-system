import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import CurrencyAdjustment from "@/models/finance/CurrencyAdjustment";
import BankAccount from "@/models/finance/BankAccount";
import AccountingSettings from "@/models/finance/AccountingSettings";
import JournalEntry from "@/models/finance/JournalEntry";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { foreignBankPositions, FxRevaluationError } from "@/lib/accounting/fxRevaluation";
import { BUSINESS_TIMEZONE, businessDate, toDateEndInTimeZone } from "@/lib/accounting/reportDate";
import { fxResultAccount } from "@/lib/accounting/fxRate";
import { CURRENCY_ADJUSTMENT_FILTER, DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";

const IST_MS = 330 * 60_000;

function dateRangeForFilter(filter: string | null): { $gte?: Date; $lte?: Date } | undefined {
  if (!filter || filter === CURRENCY_ADJUSTMENT_FILTER.ALL) return undefined;
  const now = new Date();
  const start = new Date(now);
  if (filter === CURRENCY_ADJUSTMENT_FILTER.TODAY) {
    start.setHours(0, 0, 0, 0);
  } else if (filter === CURRENCY_ADJUSTMENT_FILTER.THIS_WEEK) {
    start.setDate(now.getDate() - now.getDay());
    start.setHours(0, 0, 0, 0);
  } else if (filter === CURRENCY_ADJUSTMENT_FILTER.THIS_MONTH) {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
  } else if (filter === CURRENCY_ADJUSTMENT_FILTER.THIS_QUARTER) {
    const q = Math.floor(now.getMonth() / 3);
    start.setMonth(q * 3, 1);
    start.setHours(0, 0, 0, 0);
  } else if (filter === CURRENCY_ADJUSTMENT_FILTER.THIS_YEAR) {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
  } else {
    return undefined;
  }
  return { $gte: start, $lte: now };
}

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId)
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  const { searchParams } = new URL(req.url);
  const filter = searchParams.get("filter");

  const query: any = { tenantId: session.user.tenantId };

  // An explicit custom dateFrom/dateTo takes precedence over the preset
  // "filter" quick-range (today/this week/this month/...) when both are
  // somehow present — a user picking exact dates is more specific intent.
  const dateFrom = searchParams.get("dateFrom");
  const dateTo = searchParams.get("dateTo");
  if (dateFrom || dateTo) {
    const range: any = {};
    if (dateFrom && !isNaN(Date.parse(dateFrom))) range.$gte = new Date(dateFrom);
    if (dateTo && !isNaN(Date.parse(dateTo))) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      range.$lte = end;
    }
    if (Object.keys(range).length > 0) query.dateOfAdjustment = range;
  } else {
    const range = dateRangeForFilter(filter);
    if (range) query.dateOfAdjustment = range;
  }

  const adjustments = await CurrencyAdjustment.find(query).sort({ dateOfAdjustment: -1 }).lean();
  return NextResponse.json({ success: true, data: adjustments });
}

/**
 * Revalues the bank accounts held in one currency: units held on the date × the new rate, minus the rupees they are
 * carried at. Each account gets its own journal. Balances are read and posted in one transaction.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId)
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  try {
    const body = await req.json();
    const tenantId = session.user.tenantId;
    const createdBy = session.user.id;

    if (!body.currency || body.exchangeRate === undefined || !body.dateOfAdjustment || !body.notes) {
      return NextResponse.json(
        { success: false, message: "Currency, Date of Adjustment, Exchange Rate, and Notes are required" },
        { status: 400 },
      );
    }

    const exchangeRate = Number(body.exchangeRate);
    if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
      return NextResponse.json({ success: false, message: "Exchange rate must be a positive number." }, { status: 400 });
    }
    const adjDate = new Date(body.dateOfAdjustment);
    if (Number.isNaN(adjDate.getTime())) {
      return NextResponse.json({ success: false, message: "Date of Adjustment is not a valid date." }, { status: 400 });
    }
    const asOf = toDateEndInTimeZone(adjDate, BUSINESS_TIMEZONE);
    const currency = String(body.currency);

    await assertTransactionNotLocked(tenantId, "banking", adjDate);

    const doc = await runFinancialTransaction(async (tx) => {
      const dbSession = tx?.session ?? null;
      const settings = await AccountingSettings.findOne({ tenantId }, null, { session: dbSession }).lean();
      const baseCurrency = settings?.currency?.baseCurrency || "INR";
      if (currency === baseCurrency) throw new FxRevaluationError(`${currency} is the base currency and needs no adjustment.`, "BASE_CURRENCY");
      const currencyEntry = settings?.currency?.enabledCurrencies?.find((c: any) => c.code === currency);
      const lastBefore = await CurrencyAdjustment.findOne({ tenantId, currency, dateOfAdjustment: { $lte: asOf } }, "exchangeRate", { session: dbSession })
        .sort({ dateOfAdjustment: -1, createdAt: -1 })
        .lean<{ exchangeRate: number }>();
      const later = await CurrencyAdjustment.exists({ tenantId, currency, dateOfAdjustment: { $gt: asOf } }).session(dbSession);
      const previousExchangeRate = lastBefore?.exchangeRate ?? currencyEntry?.exchangeRate ?? exchangeRate;

      // Two adjustments at once write the same rows, so the second retries and sees the first one's journals.
      await BankAccount.updateMany({ tenantId, currency }, { $set: { updatedAt: new Date() } }, { session: dbSession });
      // Once per currency and month. A month whose journals were all reversed may be revalued again.
      const month = businessDate(adjDate).slice(0, 7);
      const [year, monthNo] = month.split("-").map(Number);
      const sameMonth = await CurrencyAdjustment.find(
        { tenantId, currency, dateOfAdjustment: { $gte: new Date(Date.UTC(year, monthNo - 1, 1) - IST_MS), $lt: new Date(Date.UTC(year, monthNo, 1) - IST_MS) } },
        "journalEntryIds", { session: dbSession },
      ).lean();
      const live = await JournalEntry.exists({ tenantId, _id: { $in: sameMonth.flatMap((a) => a.journalEntryIds ?? []) }, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true } }).session(dbSession);
      if (live) throw new FxRevaluationError(`${currency} is already revalued for ${month}. Reverse that adjustment's journals to do it again.`, "REVALUATION_ALREADY_POSTED", [], 409);

      const adjustmentId = new mongoose.Types.ObjectId();
      const stated = body.foreignBalances && typeof body.foreignBalances === "object" ? body.foreignBalances : {};
      const positions = await foreignBankPositions({ tenantId, currency, asOf, stated, session: dbSession });

      if (later && positions.some((p) => p.unitsCorrection)) {
        throw new FxRevaluationError(`A later ${currency} adjustment exists. State the balance on an adjustment dated after it.`, "LATER_ADJUSTMENT_EXISTS");
      }

      const journalEntryIds: any[] = [];
      const balances: any[] = [];
      for (const position of positions) {
        const change = Number((position.units * exchangeRate - position.baseBalance).toFixed(2));
        balances.push({
          glAccountId: position.glAccountId,
          units: position.units,
          unitsCorrection: position.unitsCorrection,
          stated: String(position.glAccountId) in stated,
          gainOrLoss: change,
        });
        if (Math.abs(change) < 0.01) continue;

        const isGain = change > 0;
        const amount = Math.abs(change);
        const offset = await fxResultAccount(tenantId, isGain, dbSession);
        const label = `${position.name}: ${currency} ${position.units} at ${exchangeRate}`;
        const bankLine = { accountId: position.glAccountId, label: `FX revaluation — ${label}`, debit: isGain ? amount : 0, credit: isGain ? 0 : amount, currencyId: currency, amountCurrency: 0 };
        const offsetLine = { accountId: offset._id, label: `Unrealized FX ${isGain ? "gain" : "loss"} — ${label}`, debit: isGain ? 0 : amount, credit: isGain ? amount : 0 };
        const je = await createPostedJournalEntry({
          tenantId,
          origin: "banking",
          createdBy,
          voucherType: VOUCHER_TYPE.JOURNAL,
          header: { date: adjDate, journalType: "general", ref: `FX/${currency}/${adjDate.toISOString().slice(0, 10)}` },
          lineIds: isGain ? [bankLine, offsetLine] : [offsetLine, bankLine],
          totals: { amountUntaxed: amount, amountTax: 0, amountTotal: amount },
          source: { eventType: "fx.revaluation", module: "finance", docId: String(adjustmentId), docNumber: `${currency} ${month}` },
        }, tx);
        journalEntryIds.push(je._id);
      }

      const [created] = await CurrencyAdjustment.create(
        [
          {
            _id: adjustmentId,
            tenantId,
            currency,
            baseCurrency,
            dateOfAdjustment: adjDate,
            asOf,
            exchangeRate,
            previousExchangeRate,
            gainOrLoss: Number(balances.reduce((sum, b) => sum + b.gainOrLoss, 0).toFixed(2)),
            notes: body.notes,
            balances,
            journalEntryIds,
            ...(journalEntryIds.length ? { journalEntryId: journalEntryIds[0] } : {}),
            createdBy,
          },
        ],
        { session: dbSession ?? undefined },
      );

      // The settings rate is the latest one, so a back-dated adjustment leaves it alone.
      if (currencyEntry && !later) {
        await AccountingSettings.updateOne(
          { tenantId, "currency.enabledCurrencies.code": currency },
          { $set: { "currency.enabledCurrencies.$.exchangeRate": exchangeRate } },
          { session: dbSession ?? undefined },
        );
      }

      return created;
    });

    return NextResponse.json({ success: true, data: doc }, { status: 201 });
  } catch (error: any) {
    if (error instanceof FxRevaluationError) {
      return NextResponse.json({ success: false, message: error.message, code: error.code, accounts: error.accounts }, { status: error.status });
    }
    if (error instanceof FiscalYearClosedError || error instanceof PostingRuleError) {
      return NextResponse.json({ ...error.body, success: false, message: error.message }, { status: error.status });
    }
    if (error instanceof TransactionLockError) return NextResponse.json({ success: false, message: error.message }, { status: 403 });
    if (error instanceof FinancialTransactionError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
