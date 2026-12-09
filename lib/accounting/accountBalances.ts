import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import {
  BUSINESS_TIMEZONE,
  businessDate,
  businessDayRange,
  dateInTimeZone,
} from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export type BalanceSource = "ledger_balances" | "journal_lines" | "journal_entries_fallback";
export type DrCrSide = "Dr" | "Cr" | "Nil";

export type AccountBalanceRow = {
  id: string;
  code: string;
  name: string;
  accountClass: string | null;
  element: string | null;
  normalBalance: string | null;
  isPosting: boolean;
  isActive: boolean;
  parentAccountId: string | null;
  openingMinor: number;
  debitMinor: number;
  creditMinor: number;
  periodNetMinor: number;
  closingMinor: number;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  openingSide: DrCrSide;
  closingSide: DrCrSide;
  debitBalance: number;
  creditBalance: number;
  lineCount: number;
  lastActivityAt: string | null;
  /** COA-07 (D15.5), only when asked for: `OPEN_RULE_FLAG:<rule>` per uncleared posted-journal flag naming the account, `OPPOSITE_BALANCE`. */
  flags?: string[];
};

export type AccountBalancesReport = {
  accountingBasis: "ledger_store";
  source: BalanceSource;
  range: {
    fiscalYear: string | null;
    period: string | null;
    from: string | null;
    to: string | null;
    allTime: boolean;
  };
  accounts: AccountBalanceRow[];
  totals: {
    openingNetMinor: number;
    debitMinor: number;
    creditMinor: number;
    closingDebitMinor: number;
    closingCreditMinor: number;
    closingNetMinor: number;
    debit: number;
    credit: number;
    closingDebit: number;
    closingCredit: number;
    balanced: boolean;
  };
};

type BalanceAggBucket = {
  openingNetMinor: number;
  debitMinor: number;
  creditMinor: number;
  lineCount: number;
  lastActivityAt: Date | null;
};

const paiseExpr = (field: string) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `ledger_balances.dimsKey` is "k1=v1|k2=v2" (serializeDimensions), or "default". */
function dimsKeyFilter(dims?: Record<string, string | null>): Record<string, unknown> {
  const parts = Object.entries(dims ?? {}).map(([k, v]) =>
    v === null
      ? { dimsKey: { $not: new RegExp(`(^|\\|)${escapeRegex(k)}=`) } }
      : { dimsKey: new RegExp(`(^|\\|)${escapeRegex(k)}=${escapeRegex(v)}(\\||$)`) },
  );
  return parts.length ? { $and: parts } : {};
}

export function dimensionsFilter(dims?: Record<string, string | null>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dims ?? {})) out[`dimensions.${k}`] = v === null ? { $exists: false } : v;
  return out;
}

function drCr(minor: number): DrCrSide {
  if (minor > 0) return "Dr";
  if (minor < 0) return "Cr";
  return "Nil";
}

function toRupees(minor: number): number {
  return Math.round(minor) / 100;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function lastDayOfMonthStr(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(daysInMonth(year, month)).padStart(2, "0")}`;
}

export function resolveBalanceRange(options: {
  fiscalYear?: string | null;
  period?: string | null;
  from?: Date | string | null;
  to?: Date | string | null;
  allTime?: boolean;
}) {
  if (options.allTime) {
    return {
      fiscalYear: null,
      period: null,
      fromDay: null,
      toDay: null,
      startPeriod: null,
      endPeriod: null,
      startDate: undefined,
      endDate: undefined,
      periodAligned: true,
      allTime: true,
    };
  }

  if (options.period && /^\d{4}-\d{2}$/.test(options.period.trim())) {
    const p = options.period.trim();
    const [year, month] = p.split("-").map(Number);
    const fromDay = `${p}-01`;
    const toDay = lastDayOfMonthStr(year, month);
    const bounds = businessDayRange(fromDay, toDay)!;
    return {
      fiscalYear: fiscalYearLabel(bounds.$gte),
      period: p,
      fromDay,
      toDay,
      startPeriod: p,
      endPeriod: p,
      startDate: bounds.$gte,
      endDate: bounds.$lte,
      periodAligned: true,
      allTime: false,
    };
  }

  if (options.from || options.to) {
    const rawFrom =
      options.from instanceof Date
        ? dateInTimeZone(options.from, BUSINESS_TIMEZONE)
        : options.from
          ? businessDate(options.from) ?? String(options.from)
          : null;
    const rawTo =
      options.to instanceof Date
        ? dateInTimeZone(options.to, BUSINESS_TIMEZONE)
        : options.to
          ? businessDate(options.to) ?? String(options.to)
          : null;
    const bounds = businessDayRange(rawFrom ?? "", rawTo ?? "");
    let periodAligned = false;
    let startPeriod: string | null = null;
    let endPeriod: string | null = null;
    if (rawFrom && /^\d{4}-\d{2}-01$/.test(rawFrom) && (!rawTo || /^\d{4}-\d{2}-\d{2}$/.test(rawTo))) {
      const checkTo = rawTo
        ? (() => {
            const [y, m, d] = rawTo.split("-").map(Number);
            return d === daysInMonth(y, m);
          })()
        : true;
      if (checkTo) {
        periodAligned = true;
        startPeriod = rawFrom.slice(0, 7);
        endPeriod = rawTo ? rawTo.slice(0, 7) : null;
      }
    }
    return {
      fiscalYear: bounds?.$gte ? fiscalYearLabel(bounds.$gte) : null,
      period: null,
      fromDay: rawFrom,
      toDay: rawTo,
      startPeriod,
      endPeriod,
      startDate: bounds?.$gte,
      endDate: bounds?.$lte,
      periodAligned,
      allTime: false,
    };
  }

  const fy =
    options.fiscalYear && /^\d{4}-\d{2}$/.test(options.fiscalYear.trim())
      ? options.fiscalYear.trim()
      : fiscalYearLabel(new Date());
  const startYear = Number(fy.slice(0, 4));
  const fromDay = `${startYear}-04-01`;
  const toDay = `${startYear + 1}-03-31`;
  const bounds = businessDayRange(fromDay, toDay)!;
  return {
    fiscalYear: fy,
    period: null,
    fromDay,
    toDay,
    startPeriod: `${startYear}-04`,
    endPeriod: `${startYear + 1}-03`,
    startDate: bounds.$gte,
    endDate: bounds.$lte,
    periodAligned: true,
    allTime: false,
  };
}

/**
 * COA-06: Compute account-level opening, period debits/credits, and closing balances
 * from `ledger_balances` (falling back to `journal_lines` for mid-month date slices,
 * or indexed `JournalEntry.lineIds.accountId` until the tenant is cut over: `settings.ledger.v2.reports`, D13).
 */
export async function getAccountBalances(
  tenantId: string,
  options: {
    fiscalYear?: string | null;
    period?: string | null;
    from?: Date | string | null;
    to?: Date | string | null;
    allTime?: boolean;
    hideZero?: boolean;
    includeInactive?: boolean;
    /** ACC-12: only lines with these dimension values (`null` = lines without that dimension). Keys as in `ALLOWED_DIMENSION_KEYS`. */
    dims?: Record<string, string | null>;
    /** The caller's own `isLedgerV2Reports` answer, so a multi-column statement reads one source throughout. */
    ledgerStoreActive?: boolean;
    /** COA-07: attach `flags` to each row (one extra query). */
    flags?: boolean;
    /** COA-07 "flagged only" (D15.5): keep only rows with a flag. Implies `flags`. */
    flaggedOnly?: boolean;
    /** ACC-15: leave out lines of journals with these origins (P&L and cash flow pass ["year_end_close"]). */
    excludeOrigins?: string[];
  } = {},
): Promise<AccountBalancesReport> {
  const range = resolveBalanceRange(options);
  const excludeOrigins = options.excludeOrigins?.length ? options.excludeOrigins : null;
  const accountFilter: Record<string, unknown> = { tenantId };
  if (!options.includeInactive) accountFilter.isActive = true;

  const accountDocs = await Account.find(
    accountFilter,
    "code accountCode name accountName accountClass element internal_group normalBalance normal_balance isPosting isActive status parentAccountId",
  )
    .sort({ accountCode: 1, code: 1, accountName: 1, name: 1 })
    .lean<Array<Record<string, any>>>();

  // F16/D13: an existing tenant's history reaches the ledger store only through the rebuild CLI, which then sets the flag.
  const ledgerStoreActive = options.ledgerStoreActive ?? (await isLedgerV2Reports(tenantId));
  const bucketMap = new Map<string, BalanceAggBucket>();
  let source: BalanceSource;

  const upsertBucket = (accountId: string, partial: Partial<BalanceAggBucket>) => {
    const prev = bucketMap.get(accountId) ?? {
      openingNetMinor: 0,
      debitMinor: 0,
      creditMinor: 0,
      lineCount: 0,
      lastActivityAt: null,
    };
    const nextLast =
      partial.lastActivityAt && (!prev.lastActivityAt || partial.lastActivityAt > prev.lastActivityAt)
        ? partial.lastActivityAt
        : prev.lastActivityAt;
    bucketMap.set(accountId, {
      openingNetMinor: prev.openingNetMinor + Math.round(partial.openingNetMinor ?? 0),
      debitMinor: prev.debitMinor + Math.round(partial.debitMinor ?? 0),
      creditMinor: prev.creditMinor + Math.round(partial.creditMinor ?? 0),
      lineCount: prev.lineCount + Math.round(partial.lineCount ?? 0),
      lastActivityAt: nextLast,
    });
  };

  if (ledgerStoreActive && range.periodAligned) {
    source = "ledger_balances";
    const balMatch: Record<string, unknown> = { tenantId, ...dimsKeyFilter(options.dims) };
    if (range.endPeriod) {
      balMatch.period = { $lte: range.endPeriod };
    }
    const balRows = await LedgerBalance.aggregate<{
      _id: mongoose.Types.ObjectId;
      openingNetMinor: number;
      debitMinor: number;
      creditMinor: number;
      lineCount: number;
    }>([
      { $match: balMatch },
      {
        $group: {
          _id: "$accountId",
          openingNetMinor: range.startPeriod
            ? {
                $sum: {
                  $cond: [{ $lt: ["$period", range.startPeriod] }, "$netMinor", 0],
                },
              }
            : { $sum: 0 },
          debitMinor: range.startPeriod
            ? {
                $sum: {
                  $cond: [{ $gte: ["$period", range.startPeriod] }, "$debitMinor", 0],
                },
              }
            : { $sum: "$debitMinor" },
          creditMinor: range.startPeriod
            ? {
                $sum: {
                  $cond: [{ $gte: ["$period", range.startPeriod] }, "$creditMinor", 0],
                },
              }
            : { $sum: "$creditMinor" },
          lineCount: range.startPeriod
            ? {
                $sum: {
                  $cond: [{ $gte: ["$period", range.startPeriod] }, "$lineCount", 0],
                },
              }
            : { $sum: "$lineCount" },
        },
      },
    ]);

    const activityRows = await JournalLine.aggregate<{ _id: mongoose.Types.ObjectId; lastActivityAt: Date }>([
      {
        $match: {
          tenantId,
          ...dimensionsFilter(options.dims),
          ...(range.endDate ? { accountingDate: { $lte: range.endDate } } : {}),
        },
      },
      { $group: { _id: "$accountId", lastActivityAt: { $max: "$accountingDate" } } },
    ]);
    const activityMap = new Map(activityRows.map((a) => [String(a._id), a.lastActivityAt]));

    for (const row of balRows) {
      const id = String(row._id);
      upsertBucket(id, {
        openingNetMinor: row.openingNetMinor,
        debitMinor: row.debitMinor,
        creditMinor: row.creditMinor,
        lineCount: row.lineCount,
        lastActivityAt: activityMap.get(id) ?? null,
      });
    }
    if (excludeOrigins) {
      // ledger_balances carry no origin: take the excluded journals' own lines back out (a few closing journals).
      const excluded = await JournalLine.aggregate<{ _id: mongoose.Types.ObjectId; openingNetMinor: number; debitMinor: number; creditMinor: number; lineCount: number }>([
        { $match: { tenantId, origin: { $in: excludeOrigins }, ...dimsKeyFilter(options.dims), ...(range.endPeriod ? { period: { $lte: range.endPeriod } } : {}) } },
        {
          $group: {
            _id: "$accountId",
            openingNetMinor: range.startPeriod ? { $sum: { $cond: [{ $lt: ["$period", range.startPeriod] }, "$netMinor", 0] } } : { $sum: 0 },
            debitMinor: range.startPeriod ? { $sum: { $cond: [{ $gte: ["$period", range.startPeriod] }, "$debitMinor", 0] } } : { $sum: "$debitMinor" },
            creditMinor: range.startPeriod ? { $sum: { $cond: [{ $gte: ["$period", range.startPeriod] }, "$creditMinor", 0] } } : { $sum: "$creditMinor" },
            lineCount: range.startPeriod ? { $sum: { $cond: [{ $gte: ["$period", range.startPeriod] }, 1, 0] } } : { $sum: 1 },
          },
        },
      ]);
      for (const row of excluded) {
        upsertBucket(String(row._id), {
          openingNetMinor: -row.openingNetMinor,
          debitMinor: -row.debitMinor,
          creditMinor: -row.creditMinor,
          lineCount: -row.lineCount,
        });
      }
    }
  } else if (ledgerStoreActive) {
    source = "journal_lines";
    const lineMatch: Record<string, unknown> = { tenantId, ...dimensionsFilter(options.dims) };
    if (range.endDate) lineMatch.accountingDate = { $lte: range.endDate };
    if (excludeOrigins) lineMatch.origin = { $nin: excludeOrigins };

    const rows = await JournalLine.aggregate<{
      _id: mongoose.Types.ObjectId;
      openingNetMinor: number;
      debitMinor: number;
      creditMinor: number;
      lineCount: number;
      lastActivityAt: Date;
    }>([
      { $match: lineMatch },
      {
        $group: {
          _id: "$accountId",
          openingNetMinor: range.startDate
            ? { $sum: { $cond: [{ $lt: ["$accountingDate", range.startDate] }, "$netMinor", 0] } }
            : { $sum: 0 },
          debitMinor: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$accountingDate", range.startDate] }, "$debitMinor", 0] } }
            : { $sum: "$debitMinor" },
          creditMinor: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$accountingDate", range.startDate] }, "$creditMinor", 0] } }
            : { $sum: "$creditMinor" },
          lineCount: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$accountingDate", range.startDate] }, 1, 0] } }
            : { $sum: 1 },
          lastActivityAt: { $max: "$accountingDate" },
        },
      },
    ]);

    for (const row of rows) {
      upsertBucket(String(row._id), row);
    }
  } else {
    source = "journal_entries_fallback";
    const jeMatch: Record<string, unknown> = {
      tenantId,
      status: DOCUMENT_STATUS.POSTED,
      "lineIds.accountId": { $ne: null },
    };
    if (range.endDate) {
      jeMatch["header.date"] = { $lte: range.endDate };
    }
    if (excludeOrigins) jeMatch.origin = { $nin: excludeOrigins };

    // Embedded journal lines carry no dimensions, so a filter on a dimension value matches nothing here.
    const wantsDimValue = Object.values(options.dims ?? {}).some((v) => v !== null);
    const rows = wantsDimValue ? [] : await JournalEntry.aggregate<{
      _id: mongoose.Types.ObjectId;
      openingNetMinor: number;
      debitMinor: number;
      creditMinor: number;
      lineCount: number;
      lastActivityAt: Date;
    }>([
      { $match: jeMatch },
      { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": { $ne: null } } },
      {
        $project: {
          accountId: "$lineIds.accountId",
          entryDate: { $ifNull: ["$header.date", "$createdAt"] },
          debitMinor: paiseExpr("$lineIds.debit"),
          creditMinor: paiseExpr("$lineIds.credit"),
        },
      },
      {
        $group: {
          _id: "$accountId",
          openingNetMinor: range.startDate
            ? {
                $sum: {
                  $cond: [
                    { $lt: ["$entryDate", range.startDate] },
                    { $subtract: ["$debitMinor", "$creditMinor"] },
                    0,
                  ],
                },
              }
            : { $sum: 0 },
          debitMinor: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$entryDate", range.startDate] }, "$debitMinor", 0] } }
            : { $sum: "$debitMinor" },
          creditMinor: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$entryDate", range.startDate] }, "$creditMinor", 0] } }
            : { $sum: "$creditMinor" },
          lineCount: range.startDate
            ? { $sum: { $cond: [{ $gte: ["$entryDate", range.startDate] }, 1, 0] } }
            : { $sum: 1 },
          lastActivityAt: { $max: "$entryDate" },
        },
      },
    ]);

    for (const row of rows) {
      upsertBucket(String(row._id), row);
    }
  }

  const seenAccountIds = new Set<string>();
  const allRows: AccountBalanceRow[] = [];

  const pushRow = (acc: Record<string, any> | null, id: string) => {
    const bucket = bucketMap.get(id) ?? {
      openingNetMinor: 0,
      debitMinor: 0,
      creditMinor: 0,
      lineCount: 0,
      lastActivityAt: null,
    };
    const cls = acc?.accountClass ? getAccountClass(acc.accountClass) : undefined;
    const periodNetMinor = bucket.debitMinor - bucket.creditMinor;
    const closingMinor = bucket.openingNetMinor + periodNetMinor;
    allRows.push({
      id,
      code: String(acc?.accountCode || acc?.code || "N/A"),
      name: String(acc?.accountName || acc?.name || "Unknown Account"),
      accountClass: acc?.accountClass ?? null,
      element: cls?.element ?? acc?.element ?? acc?.internal_group ?? null,
      normalBalance: cls?.normalBalance ?? acc?.normalBalance ?? acc?.normal_balance ?? null,
      isPosting: acc ? acc.isPosting !== false && acc.accountClass !== "group" : true,
      isActive: acc ? acc.isActive !== false && (acc.status ?? "active") === "active" : true,
      parentAccountId: acc?.parentAccountId ? String(acc.parentAccountId) : null,
      openingMinor: bucket.openingNetMinor,
      debitMinor: bucket.debitMinor,
      creditMinor: bucket.creditMinor,
      periodNetMinor,
      closingMinor,
      opening: toRupees(bucket.openingNetMinor),
      debit: toRupees(bucket.debitMinor),
      credit: toRupees(bucket.creditMinor),
      closing: toRupees(closingMinor),
      openingSide: drCr(bucket.openingNetMinor),
      closingSide: drCr(closingMinor),
      debitBalance: closingMinor > 0 ? toRupees(closingMinor) : 0,
      creditBalance: closingMinor < 0 ? toRupees(-closingMinor) : 0,
      lineCount: bucket.lineCount,
      lastActivityAt: bucket.lastActivityAt ? bucket.lastActivityAt.toISOString() : null,
    });
  };

  for (const acc of accountDocs) {
    const id = String(acc._id);
    seenAccountIds.add(id);
    pushRow(acc, id);
  }

  // Include any posted account not returned by active filter so ledger totals never hide postings.
  const extraIds = [...bucketMap.keys()].filter((id) => !seenAccountIds.has(id));
  if (extraIds.length > 0) {
    const extraDocs = await Account.find(
      { tenantId, _id: { $in: extraIds.map((x) => new mongoose.Types.ObjectId(x)) } },
      "code accountCode name accountName accountClass element internal_group normalBalance normal_balance isPosting isActive status parentAccountId",
    ).lean<Array<Record<string, any>>>();
    const extraById = new Map(extraDocs.map((d) => [String(d._id), d]));
    for (const id of extraIds) {
      pushRow(extraById.get(id) ?? null, id);
    }
  }

  allRows.sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name));

  let openingNetMinor = 0;
  let debitMinor = 0;
  let creditMinor = 0;
  let closingDebitMinor = 0;
  let closingCreditMinor = 0;
  for (const r of allRows) {
    openingNetMinor += r.openingMinor;
    debitMinor += r.debitMinor;
    creditMinor += r.creditMinor;
    if (r.closingMinor > 0) closingDebitMinor += r.closingMinor;
    else if (r.closingMinor < 0) closingCreditMinor += -r.closingMinor;
  }
  const closingNetMinor = closingDebitMinor - closingCreditMinor;

  if (options.flags || options.flaggedOnly) {
    const open = await openRuleFlagsByAccount(tenantId);
    for (const r of allRows) {
      const flags = (open.get(r.id) ?? []).map((rule) => `OPEN_RULE_FLAG:${rule}`);
      if (oppositeToNormal(r.normalBalance, r.closingMinor)) flags.push("OPPOSITE_BALANCE");
      r.flags = flags;
    }
  }

  const accounts = (options.hideZero
    ? allRows.filter(
        (r) =>
          r.openingMinor !== 0 ||
          r.debitMinor !== 0 ||
          r.creditMinor !== 0 ||
          r.closingMinor !== 0,
      )
    : allRows
  ).filter((r) => !options.flaggedOnly || (r.flags?.length ?? 0) > 0);

  return {
    accountingBasis: "ledger_store",
    source,
    range: {
      fiscalYear: range.fiscalYear,
      period: range.period,
      from: range.fromDay,
      to: range.toDay,
      allTime: range.allTime,
    },
    accounts,
    totals: {
      openingNetMinor,
      debitMinor,
      creditMinor,
      closingDebitMinor,
      closingCreditMinor,
      closingNetMinor,
      debit: toRupees(debitMinor),
      credit: toRupees(creditMinor),
      closingDebit: toRupees(closingDebitMinor),
      closingCredit: toRupees(closingCreditMinor),
      balanced: debitMinor === creditMinor && closingDebitMinor === closingCreditMinor,
    },
  };
}

/** D15.5: a closing balance on the side opposite the class's normal balance (e.g. an expense account in credit). */
export function oppositeToNormal(normalBalance: string | null, closingMinor: number): boolean {
  return (normalBalance === "DEBIT" && closingMinor < 0) || (normalBalance === "CREDIT" && closingMinor > 0);
}

/** D15.5: uncleared rule flags on posted journals, by the account each flag names. */
async function openRuleFlagsByAccount(tenantId: string): Promise<Map<string, string[]>> {
  const open = { accountId: { $nin: [null, ""] }, clearedBy: { $exists: false } };
  const rows = await JournalEntry.aggregate<{ _id: string; rules: string[] }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, ruleFlags: { $elemMatch: open } } },
    { $unwind: "$ruleFlags" },
    { $match: { "ruleFlags.accountId": open.accountId, "ruleFlags.clearedBy": open.clearedBy } },
    { $group: { _id: "$ruleFlags.accountId", rules: { $addToSet: "$ruleFlags.rule" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.rules.sort()]));
}
