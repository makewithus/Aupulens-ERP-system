import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine, { type IJournalLine } from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import AiEvent from "@/models/ai/AiEvent";
import { runFinancialTransaction, supportsTransactions } from "@/lib/accounting/financialTransaction";
import { toMinor } from "@/lib/accounting/postingGuard";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const ALLOWED_DIMENSION_KEYS = [
  "branchId",
  "costCenterId",
  "departmentId",
  "locationId",
  "projectId",
  "segment",
  "warehouseId",
] as const;

type AccountMeta = {
  _id: mongoose.Types.ObjectId;
  code?: string;
  accountCode?: string;
  accountClass?: string;
  element?: string | null;
  internal_group?: string;
  currency?: string;
};

type BalanceDelta = {
  tenantId: string;
  entityId: string | null;
  accountId: mongoose.Types.ObjectId;
  accountCode: string;
  accountClass: string;
  fiscalYear: string;
  period: string;
  dimsKey: string;
  currency: string;
  debitMinor: number;
  creditMinor: number;
  netMinor: number;
  lineCount: number;
};

export type SyncLedgerResult = {
  skipped: boolean;
  linesWritten: number;
  balancesTouched: number;
};

export type RebuildLedgerResult = {
  tenantId: string;
  entriesProcessed: number;
  linesWritten: number;
  balancesWritten: number;
  debitTotalMinor: number;
  creditTotalMinor: number;
};

function safeBusinessDate(input: Date | string | number | undefined | null): Date {
  const parsed = input instanceof Date ? input : input ? new Date(input) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * Indian fiscal-year starting calendar year in Asia/Kolkata (Apr-Mar).
 * For example, 2026-04-01 and 2027-03-15 both belong to FY 2026-27 (start = 2026).
 */
export function fiscalYearStart(date: Date | string | number = new Date()): number {
  const isoDay = dateInTimeZone(safeBusinessDate(date), BUSINESS_TIMEZONE);
  const year = Number(isoDay.slice(0, 4));
  const month = Number(isoDay.slice(5, 7));
  return month >= 4 ? year : year - 1;
}

/** Format Indian fiscal year label, e.g. `"2026-27"`. */
export function fiscalYearLabel(date: Date | string | number = new Date()): string {
  const start = fiscalYearStart(date);
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** Format `YYYY-MM` period in Asia/Kolkata for ledger partitioning. */
export function periodForDate(date: Date | string | number = new Date()): string {
  return dateInTimeZone(safeBusinessDate(date), BUSINESS_TIMEZONE).slice(0, 7);
}

/** Canonical dimension serialization so incremental posts and rebuilds share identical bucket keys. */
export function serializeDimensions(line: Record<string, any>): {
  dimensions: Record<string, string>;
  dimsKey: string;
} {
  const rawDims =
    line?.dimensions && typeof line.dimensions === "object" ? line.dimensions : {};
  const dimensions: Record<string, string> = {};
  for (const key of ALLOWED_DIMENSION_KEYS) {
    const candidate = rawDims[key] ?? line?.[key];
    if (candidate === undefined || candidate === null) continue;
    const str = String(candidate).trim();
    if (!str) continue;
    dimensions[key] = str;
  }
  const keys = Object.keys(dimensions).sort();
  const dimsKey = keys.length
    ? keys.map((k) => `${k}=${dimensions[k]}`).join("|")
    : "default";
  return { dimensions, dimsKey };
}

function normalizeCurrency(candidate: unknown, fallback = "INR"): string {
  if (typeof candidate === "string") {
    const trimmed = candidate.trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(trimmed)) return trimmed;
  }
  return fallback;
}

function toObjectIdOrNull(id: unknown): mongoose.Types.ObjectId | null {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  const raw = typeof id === "object" && id !== null && "_id" in id ? (id as any)._id : id;
  if (raw instanceof mongoose.Types.ObjectId) return raw;
  const str = String(raw ?? "").trim();
  return mongoose.isValidObjectId(str) ? new mongoose.Types.ObjectId(str) : null;
}

async function loadAccountMetaById(
  tenantId: string,
  accountIds: mongoose.Types.ObjectId[],
  session: mongoose.ClientSession | null,
): Promise<Map<string, AccountMeta>> {
  const map = new Map<string, AccountMeta>();
  if (!accountIds.length) return map;

  const query = Account.find(
    { tenantId, _id: { $in: accountIds } },
    null,
    session ? { session } : undefined,
  );
  if (!query || typeof (query as any).select !== "function") return map;

  const rows = await (query as any)
    .select("code accountCode accountClass element internal_group currency")
    .lean();
  for (const row of (rows ?? []) as AccountMeta[]) {
    map.set(String(row._id), row);
  }
  return map;
}

export type JournalLineInput = Omit<IJournalLine, keyof mongoose.Document | "createdAt" | "updatedAt">;

/** Convert one posted JournalEntry into normalized int64-paise `journal_lines` documents. */
export function buildJournalLineDocsForEntry(
  entry: Record<string, any>,
  accountMetaById: Map<string, AccountMeta>,
): JournalLineInput[] {
  const accountingDate = safeBusinessDate(entry.header?.date ?? entry.createdAt);
  const fiscalYear = fiscalYearLabel(accountingDate);
  const period = periodForDate(accountingDate);
  const journalId = toObjectIdOrNull(entry._id);
  if (!journalId) {
    throw new Error("Cannot materialize journal_lines without a valid journalId");
  }
  const postedAt = safeBusinessDate(entry.ledgerUpdatedAt ?? entry.updatedAt ?? accountingDate);
  const entityId = entry.entityId ? String(entry.entityId) : null;
  const journalNumber = String(entry.header?.name ?? "");
  const voucherType = String(entry.voucherType ?? "journal");
  const origin = String(entry.origin ?? "manual");
  const docs: JournalLineInput[] = [];

  const lines = Array.isArray(entry.lineIds) ? entry.lineIds : [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const accountId = toObjectIdOrNull(line?.accountId);
    if (!accountId) continue;

    const meta = accountMetaById.get(String(accountId));
    const debitMinor = Math.max(0, toMinor(line.debit ?? 0));
    const creditMinor = Math.max(0, toMinor(line.credit ?? 0));
    const netMinor = debitMinor - creditMinor;
    const { dimensions, dimsKey } = serializeDimensions(line);
    const currency = normalizeCurrency(line.currency ?? meta?.currency, "INR");

    docs.push({
      tenantId: String(entry.tenantId),
      entityId,
      journalId,
      lineIndex,
      journalNumber,
      voucherType,
      origin,
      accountingDate,
      fiscalYear,
      period,
      accountId,
      accountCode: String(meta?.accountCode || meta?.code || ""),
      accountClass: String(meta?.accountClass || ""),
      internalGroup: String(meta?.element || meta?.internal_group || ""),
      partyId: toObjectIdOrNull(line.partnerId),
      partyType: null,
      currency,
      debitMinor,
      creditMinor,
      netMinor,
      dimensions,
      dimsKey,
      sourceDocument: line.sourceDocument ? String(line.sourceDocument) : null,
      sourceId: toObjectIdOrNull(line.sourceId),
      label: typeof line.label === "string" ? line.label : "",
      taxId: toObjectIdOrNull(line.taxId),
      postedAt,
    });
  }

  return docs;
}

function accumulateBalanceDeltas(
  lines: Array<Pick<
    IJournalLine,
    | "tenantId"
    | "entityId"
    | "accountId"
    | "accountCode"
    | "accountClass"
    | "fiscalYear"
    | "period"
    | "dimsKey"
    | "currency"
    | "debitMinor"
    | "creditMinor"
    | "netMinor"
  >>,
  target: Map<string, BalanceDelta>,
) {
  for (const line of lines) {
    const key = [
      line.tenantId,
      line.entityId ?? "",
      String(line.accountId),
      line.period,
      line.dimsKey,
      line.currency,
    ].join("\0");
    const existing = target.get(key);
    if (existing) {
      existing.debitMinor += line.debitMinor;
      existing.creditMinor += line.creditMinor;
      existing.netMinor += line.netMinor;
      existing.lineCount += 1;
    } else {
      target.set(key, {
        tenantId: line.tenantId,
        entityId: line.entityId ?? null,
        accountId: line.accountId,
        accountCode: line.accountCode,
        accountClass: line.accountClass,
        fiscalYear: line.fiscalYear,
        period: line.period,
        dimsKey: line.dimsKey,
        currency: line.currency,
        debitMinor: line.debitMinor,
        creditMinor: line.creditMinor,
        netMinor: line.netMinor,
        lineCount: 1,
      });
    }
  }
}

function sortedDeltas(deltas: Map<string, BalanceDelta>): BalanceDelta[] {
  return [...deltas.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, delta]) => delta);
}

/**
 * Ensure `journal_lines` and `ledger_balances` collections and indexes are initialized
 * BEFORE starting a multi-document transaction so background autoIndex cannot race with a transaction snapshot.
 */
export async function ensureLedgerStoreReady(): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  if (typeof JournalLine.init === "function") await JournalLine.init();
  if (typeof LedgerBalance.init === "function") await LedgerBalance.init();
  // Ensure the business_events outbox (aievents) exists before a posting transaction writes to it.
  if (typeof AiEvent.init === "function") await AiEvent.init();
}

/**
 * ACC-10: Materialize immutable `journal_lines` and increment `ledger_balances`
 * inside the caller's posting transaction. Idempotent per `(tenantId, journalId)`.
 */
export async function syncLedgerStoreOnPost(
  entry: Record<string, any> | null | undefined,
  options: { session?: mongoose.ClientSession | null } = {},
): Promise<SyncLedgerResult> {
  if (!entry || entry.status !== DOCUMENT_STATUS.POSTED) {
    return { skipped: true, linesWritten: 0, balancesTouched: 0 };
  }

  const tenantId = String(entry.tenantId ?? "");
  const journalId = toObjectIdOrNull(entry._id);
  if (!tenantId || !journalId) {
    return { skipped: true, linesWritten: 0, balancesTouched: 0 };
  }

  const session = options.session ?? null;
  const existsQuery = JournalLine.exists({ tenantId, journalId });
  const existingLine = existsQuery
    ? await (session && typeof existsQuery.session === "function"
        ? existsQuery.session(session)
        : existsQuery)
    : null;
  if (existingLine) {
    return { skipped: true, linesWritten: 0, balancesTouched: 0 };
  }

  const uniqueAccountIds: mongoose.Types.ObjectId[] = [];
  const seenAccountIds = new Set<string>();
  for (const line of Array.isArray(entry.lineIds) ? entry.lineIds : []) {
    const accountId = toObjectIdOrNull(line?.accountId);
    if (!accountId) continue;
    const str = String(accountId);
    if (seenAccountIds.has(str)) continue;
    seenAccountIds.add(str);
    uniqueAccountIds.push(accountId);
  }

  if (!uniqueAccountIds.length) {
    return { skipped: false, linesWritten: 0, balancesTouched: 0 };
  }

  const accountMetaById = await loadAccountMetaById(tenantId, uniqueAccountIds, session);
  const lineDocs = buildJournalLineDocsForEntry(entry, accountMetaById);
  if (!lineDocs.length) {
    return { skipped: false, linesWritten: 0, balancesTouched: 0 };
  }

  await JournalLine.insertMany(lineDocs, {
    ordered: true,
    ...(session ? { session } : {}),
  });

  const deltaMap = new Map<string, BalanceDelta>();
  accumulateBalanceDeltas(lineDocs, deltaMap);
  const orderedDeltas = sortedDeltas(deltaMap);

  await LedgerBalance.bulkWrite(
    orderedDeltas.map((d) => ({
      updateOne: {
        filter: {
          tenantId: d.tenantId,
          entityId: d.entityId,
          accountId: d.accountId,
          period: d.period,
          dimsKey: d.dimsKey,
          currency: d.currency,
        },
        update: {
          $inc: {
            debitMinor: d.debitMinor,
            creditMinor: d.creditMinor,
            netMinor: d.netMinor,
            lineCount: d.lineCount,
          },
          $set: {
            fiscalYear: d.fiscalYear,
            accountCode: d.accountCode,
            accountClass: d.accountClass,
          },
          $setOnInsert: {
            tenantId: d.tenantId,
            entityId: d.entityId,
            accountId: d.accountId,
            period: d.period,
            dimsKey: d.dimsKey,
            currency: d.currency,
          },
        },
        upsert: true,
      },
    })),
    {
      ordered: true,
      ...(session ? { session } : {}),
    },
  );

  // Record firstPostedAt once on accounts (used by ACC-03 class-lock enforcement).
  if (typeof Account.updateMany === "function") {
    const postedAt = lineDocs[0].postedAt;
    await Account.updateMany(
      {
        tenantId,
        _id: { $in: uniqueAccountIds },
        $or: [{ firstPostedAt: null }, { firstPostedAt: { $exists: false } }],
      },
      { $set: { firstPostedAt: postedAt } },
      session ? { session } : undefined,
    );
  }

  return {
    skipped: false,
    linesWritten: lineDocs.length,
    balancesTouched: orderedDeltas.length,
  };
}

/**
 * ACC-10 / AT-25: Deterministically rebuild `journal_lines` and `ledger_balances`
 * for one tenant from posted `JournalEntry` documents.
 */
export async function rebuildLedgerStore(
  tenantId: string,
  options: {
    session?: mongoose.ClientSession | null;
    batchSize?: number;
    /**
     * D13: `false` writes in `batchSize` chunks without one whole-tenant transaction (Atlas caps a transaction at 60 s).
     * A crash or a concurrent posting leaves a partial or conflicting store: rerun (it starts with a delete) and keep
     * the tenant unflagged until INV-3 passes.
     */
    transactional?: boolean;
  } = {},
): Promise<RebuildLedgerResult> {
  const runWithSession = async (session: mongoose.ClientSession | null): Promise<RebuildLedgerResult> => {
    const batchSize = Math.max(50, Math.min(2000, options.batchSize ?? 500));

    await JournalLine.deleteMany({ tenantId }).session(session);
    await LedgerBalance.deleteMany({ tenantId }).session(session);

    const accounts = await Account.find(
      { tenantId },
      "code accountCode accountClass element internal_group currency",
      session ? { session } : undefined,
    ).lean<AccountMeta[]>();
    const accountMetaById = new Map<string, AccountMeta>(
      accounts.map((a) => [String(a._id), a]),
    );

    const balancesMap = new Map<string, BalanceDelta>();
    let entriesProcessed = 0;
    let linesWritten = 0;
    let debitTotalMinor = 0;
    let creditTotalMinor = 0;

    let batch: JournalLineInput[] = [];
    const flushBatch = async () => {
      if (!batch.length) return;
      await JournalLine.insertMany(batch, {
        ordered: true,
        ...(session ? { session } : {}),
      });
      linesWritten += batch.length;
      batch = [];
    };

    const cursor = JournalEntry.find(
      { tenantId, status: DOCUMENT_STATUS.POSTED },
      null,
      session ? { session } : undefined,
    )
      .sort({ "header.date": 1, _id: 1 })
      .lean()
      .cursor();

    for await (const entry of cursor as AsyncIterable<Record<string, any>>) {
      entriesProcessed += 1;
      const lineDocs = buildJournalLineDocsForEntry(entry, accountMetaById);
      for (const doc of lineDocs) {
        debitTotalMinor += doc.debitMinor;
        creditTotalMinor += doc.creditMinor;
      }
      accumulateBalanceDeltas(lineDocs, balancesMap);
      batch.push(...lineDocs);
      if (batch.length >= batchSize) {
        await flushBatch();
      }
    }
    await flushBatch();

    const orderedDeltas = sortedDeltas(balancesMap);
    for (let i = 0; i < orderedDeltas.length; i += batchSize) {
      const slice = orderedDeltas.slice(i, i + batchSize);
      await LedgerBalance.insertMany(slice, {
        ordered: true,
        ...(session ? { session } : {}),
      });
    }

    return {
      tenantId,
      entriesProcessed,
      linesWritten,
      balancesWritten: orderedDeltas.length,
      debitTotalMinor,
      creditTotalMinor,
    };
  };

  if (options.session !== undefined) {
    return runWithSession(options.session);
  }
  if (options.transactional !== false && supportsTransactions()) {
    return runFinancialTransaction((tx) => runWithSession(tx?.session ?? null));
  }
  return runWithSession(null);
}

/** Indexed paginated reader over `journal_lines` (AT-26 / ACC-13). */
export async function queryJournalLines(
  tenantId: string,
  filter: {
    accountId: mongoose.Types.ObjectId | string;
    from?: Date;
    to?: Date;
    period?: string;
    origin?: string;
    partyId?: mongoose.Types.ObjectId | string;
  },
  pagination: { page?: number; limit?: number } = {},
) {
  const page = Math.max(1, Math.trunc(pagination.page ?? 1));
  const limit = Math.max(1, Math.min(200, Math.trunc(pagination.limit ?? 50)));
  const skip = (page - 1) * limit;

  const query: Record<string, any> = {
    tenantId,
    accountId: toObjectIdOrNull(filter.accountId),
  };
  if (filter.from || filter.to) {
    query.accountingDate = {
      ...(filter.from ? { $gte: filter.from } : {}),
      ...(filter.to ? { $lte: filter.to } : {}),
    };
  }
  if (filter.period) query.period = filter.period;
  if (filter.origin) query.origin = filter.origin;
  if (filter.partyId) query.partyId = toObjectIdOrNull(filter.partyId);

  const items = await JournalLine.find(query)
    .sort({ accountingDate: 1, _id: 1 })
    .skip(skip)
    .limit(limit)
    .lean();

  return { page, limit, items };
}

