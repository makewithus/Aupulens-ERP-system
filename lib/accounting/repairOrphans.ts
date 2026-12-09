/**
 * ACC-09 (PRD §67 / Audit Follow-up): find and repair orphaned journal lines
 * (`JournalEntry.lineIds[].accountId` pointing at an Account ID that no longer exists
 * in the tenant's chart).
 *
 * - Default mode is dry-run: reports exact lines, entries, paise totals, and missing account IDs.
 * - Apply mode (`{ apply: true }`) runs inside `runFinancialTransaction`, resolves or creates the
 *   workspace's Suspense account (`999910`, `suspense` role), re-homes every orphaned line's
 *   `accountId` to Suspense, creates a structured high-severity review task for accountant follow-up,
 *   and re-checks `checkLedgerInvariants` inside the transaction (INV-1 must be unchanged).
 */
import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { SUSPENSE_CODE } from "@/lib/accounting/classes/m1Targets";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { checkLedgerInvariants, type InvariantReport } from "@/lib/accounting/invariants";
import { rebuildLedgerStore } from "@/lib/accounting/ledgerStore";

export interface OrphanLineDetail {
  journalEntryId: string;
  entryName: string;
  entryStatus: string;
  entryDate: string;
  lineIndex: number;
  lineId: string | null;
  orphanAccountId: string;
  label: string;
  debit: number;
  credit: number;
}

export interface OrphanRepairReviewTask {
  type: "orphan_journal_lines_rehomed";
  severity: "high";
  tenantId: string;
  suspenseAccountId: string;
  suspenseCode: string;
  lineCount: number;
  netDebitMinor: number;
  netCreditMinor: number;
  orphanAccountIds: string[];
  entriesAffected: number;
  summary: string;
  createdAt: string;
}

export interface OrphanRepairReport {
  tenantId: string;
  applied: boolean;
  dryRun: boolean;
  orphanAccountIds: string[];
  orphanLines: OrphanLineDetail[];
  counts: {
    scannedEntries: number;
    orphanLines: number;
    repairedLines: number;
    modifiedEntries: number;
    suspenseCreated: boolean;
  };
  totalsMinor: {
    debit: number;
    credit: number;
    net: number;
  };
  suspenseAccount: {
    id: string;
    code: string;
    name: string;
  } | null;
  invariantsAfter: InvariantReport | null;
  reviewTask: OrphanRepairReviewTask | null;
}

const toMinor = (v: unknown) => Math.round((Number(v) || 0) * 100);

function isAccountActive(acc: { isActive?: boolean; status?: string } | null | undefined): boolean {
  if (!acc) return false;
  if (acc.isActive === false) return false;
  if (acc.status === "inactive" || acc.status === "archived") return false;
  return true;
}

/**
 * Read-only scan for journal lines whose `accountId` does not correspond to any
 * Account document in `tenantId`.
 */
export async function findOrphanJournalLines(
  tenantId: string,
  opts: { session?: ClientSession | null } = {},
): Promise<{
  scannedEntries: number;
  orphanLines: OrphanLineDetail[];
  orphanAccountIds: string[];
  totalsMinor: { debit: number; credit: number; net: number };
}> {
  const session = opts.session ?? null;
  const accountDocs = await Account.find({ tenantId }).select("_id").session(session).lean<Array<{ _id: unknown }>>();
  const validIds = new Set(accountDocs.map((a) => String(a._id)));

  const entries = await JournalEntry.find({ tenantId })
    .select("_id header.name header.date status lineIds")
    .session(session)
    .lean<
      Array<{
        _id: unknown;
        header?: { name?: string; date?: Date };
        status?: string;
        lineIds?: Array<{ _id?: unknown; accountId?: unknown; label?: string; debit?: number; credit?: number }>;
      }>
    >();

  const orphanLines: OrphanLineDetail[] = [];
  const orphanIds = new Set<string>();
  let debitMinor = 0;
  let creditMinor = 0;

  for (const entry of entries) {
    const lines = Array.isArray(entry.lineIds) ? entry.lineIds : [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const rawAccountId = line?.accountId ? String(line.accountId) : "";
      if (rawAccountId && validIds.has(rawAccountId)) continue;
      const orphanKey = rawAccountId || "(missing)";
      orphanIds.add(orphanKey);
      const d = Number(line?.debit) || 0;
      const c = Number(line?.credit) || 0;
      debitMinor += toMinor(d);
      creditMinor += toMinor(c);
      orphanLines.push({
        journalEntryId: String(entry._id),
        entryName: String(entry.header?.name ?? entry._id),
        entryStatus: String(entry.status ?? ""),
        entryDate: entry.header?.date ? new Date(entry.header.date).toISOString() : "",
        lineIndex: i,
        lineId: line?._id ? String(line._id) : null,
        orphanAccountId: orphanKey,
        label: String(line?.label ?? ""),
        debit: d,
        credit: c,
      });
    }
  }

  return {
    scannedEntries: entries.length,
    orphanLines,
    orphanAccountIds: [...orphanIds].sort(),
    totalsMinor: {
      debit: debitMinor,
      credit: creditMinor,
      net: debitMinor - creditMinor,
    },
  };
}

/** Resolves the tenant's Suspense (`999910`) account, or creates it inside the active session/transaction. */
async function ensureSuspenseAccount(
  tenantId: string,
  opts: { createdBy?: string; session?: ClientSession | null } = {},
): Promise<{ account: { _id: mongoose.Types.ObjectId; code: string; name: string }; created: boolean }> {
  const session = opts.session ?? null;

  const roleAcc = await findRoleAccount(tenantId, "suspense", { session });
  if (roleAcc && isAccountActive(roleAcc)) {
    return {
      account: {
        _id: roleAcc._id as mongoose.Types.ObjectId,
        code: roleAcc.code || roleAcc.accountCode || SUSPENSE_CODE,
        name: roleAcc.name || roleAcc.accountName || "Suspense",
      },
      created: false,
    };
  }

  const existing = await Account.findOne({
    tenantId,
    $or: [{ code: SUSPENSE_CODE }, { accountCode: SUSPENSE_CODE }, { accountClass: "suspense" }],
    isActive: { $ne: false },
    status: { $nin: ["inactive", "archived"] },
  }).session(session);

  if (existing) {
    await AccountRole.updateOne(
      { tenantId, role: "suspense" },
      { $setOnInsert: { accountId: existing._id, source: "seed" } },
      { upsert: true, session: session ?? undefined },
    ).catch((err) => {
      if ((err as { code?: number }).code !== 11000 || session) throw err;
    });
    return {
      account: {
        _id: existing._id as mongoose.Types.ObjectId,
        code: existing.code || existing.accountCode || SUSPENSE_CODE,
        name: existing.name || existing.accountName || "Suspense",
      },
      created: false,
    };
  }

  const createdDocs = await Account.create(
    [
      {
        tenantId,
        code: SUSPENSE_CODE,
        accountCode: SUSPENSE_CODE,
        name: "Suspense",
        accountName: "Suspense",
        accountClass: "suspense",
        classSource: "explicit",
        status: "active",
        isActive: true,
        isSystem: true,
        provenance: { source: "seed" },
        ...(opts.createdBy ? { createdBy: opts.createdBy } : {}),
      },
    ],
    { session: session ?? undefined },
  );
  const created = createdDocs[0];
  await AccountRole.updateOne(
    { tenantId, role: "suspense" },
    { $setOnInsert: { accountId: created._id, source: "seed" } },
    { upsert: true, session: session ?? undefined },
  ).catch((err) => {
    if ((err as { code?: number }).code !== 11000 || session) throw err;
  });

  return {
    account: {
      _id: created._id as mongoose.Types.ObjectId,
      code: created.code || created.accountCode || SUSPENSE_CODE,
      name: created.name || created.accountName || "Suspense",
    },
    created: true,
  };
}

/**
 * Inspects or repairs orphaned journal lines for a single workspace.
 * Defaults to dry-run (`apply: false`).
 */
export async function repairOrphanJournalLines(
  tenantId: string,
  opts: { apply?: boolean; createdBy?: string } = {},
): Promise<OrphanRepairReport> {
  if (!opts.apply) {
    const scan = await findOrphanJournalLines(tenantId);
    const roleAcc = await findRoleAccount(tenantId, "suspense");
    return {
      tenantId,
      applied: false,
      dryRun: true,
      orphanAccountIds: scan.orphanAccountIds,
      orphanLines: scan.orphanLines,
      counts: {
        scannedEntries: scan.scannedEntries,
        orphanLines: scan.orphanLines.length,
        repairedLines: 0,
        modifiedEntries: 0,
        suspenseCreated: false,
      },
      totalsMinor: scan.totalsMinor,
      suspenseAccount: roleAcc
        ? {
            id: String(roleAcc._id),
            code: roleAcc.code || roleAcc.accountCode || SUSPENSE_CODE,
            name: roleAcc.name || roleAcc.accountName || "Suspense",
          }
        : null,
      invariantsAfter: null,
      reviewTask: null,
    };
  }

  const txResult = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const scan = await findOrphanJournalLines(tenantId, { session });

    if (scan.orphanLines.length === 0) {
      return {
        scan,
        repairedLines: 0,
        modifiedEntries: 0,
        suspenseCreated: false,
        invariantsAfter: null as InvariantReport | null,
        suspenseAccount: null as OrphanRepairReport["suspenseAccount"],
      };
    }

    // F15: legacy tenants may already hold unbalanced entries (pre-D9 tolerance); re-homing must not change INV-1.
    const before = await checkLedgerInvariants(tenantId, { session });

    const { account: suspense, created: suspenseCreated } = await ensureSuspenseAccount(tenantId, {
      createdBy: opts.createdBy,
      session,
    });

    const linesByEntry = new Map<string, number[]>();
    for (const item of scan.orphanLines) {
      const list = linesByEntry.get(item.journalEntryId) ?? [];
      list.push(item.lineIndex);
      linesByEntry.set(item.journalEntryId, list);
    }

    let repairedLines = 0;
    let modifiedEntries = 0;
    for (const [entryId, indices] of linesByEntry) {
      const setDoc: Record<string, unknown> = {};
      for (const idx of indices) {
        setDoc[`lineIds.${idx}.accountId`] = suspense._id;
      }
      await JournalEntry.updateOne(
        { _id: entryId, tenantId },
        { $set: setDoc },
        { session: session ?? undefined },
      );
      repairedLines += indices.length;
      modifiedEntries += 1;
    }

    if (repairedLines > 0) {
      await rebuildLedgerStore(tenantId, { session });
    }

    // Checked before commit so a failure rolls the repair back.
    const invariantsAfter = await checkLedgerInvariants(tenantId, { session });
    const sameInv1 =
      invariantsAfter.inv1.tenantDiffMinor === before.inv1.tenantDiffMinor &&
      [...invariantsAfter.inv1.unbalancedEntries].sort().join() === [...before.inv1.unbalancedEntries].sort().join();
    if (!sameInv1) {
      throw new Error(
        `INV-1 changed by orphan repair on tenant "${tenantId}": diff ${before.inv1.tenantDiffMinor} -> ${invariantsAfter.inv1.tenantDiffMinor} paise; rolled back`,
      );
    }

    return {
      scan,
      repairedLines,
      modifiedEntries,
      suspenseCreated,
      invariantsAfter,
      suspenseAccount: {
        id: String(suspense._id),
        code: suspense.code,
        name: suspense.name,
      },
    };
  });

  const invariantsAfter = txResult.repairedLines > 0 ? txResult.invariantsAfter : null;

  const reviewTask: OrphanRepairReviewTask | null =
    txResult.repairedLines > 0 && txResult.suspenseAccount
      ? {
          type: "orphan_journal_lines_rehomed",
          severity: "high",
          tenantId,
          suspenseAccountId: txResult.suspenseAccount.id,
          suspenseCode: txResult.suspenseAccount.code,
          lineCount: txResult.repairedLines,
          netDebitMinor: txResult.scan.totalsMinor.debit,
          netCreditMinor: txResult.scan.totalsMinor.credit,
          orphanAccountIds: txResult.scan.orphanAccountIds,
          entriesAffected: txResult.modifiedEntries,
          summary: `Re-homed ${txResult.repairedLines} orphaned journal line(s) across ${txResult.modifiedEntries} entry/entries to Suspense (${txResult.suspenseAccount.code}) for accountant reclassification.`,
          createdAt: new Date().toISOString(),
        }
      : null;

  return {
    tenantId,
    applied: txResult.repairedLines > 0,
    dryRun: false,
    orphanAccountIds: txResult.scan.orphanAccountIds,
    orphanLines: txResult.scan.orphanLines,
    counts: {
      scannedEntries: txResult.scan.scannedEntries,
      orphanLines: txResult.scan.orphanLines.length,
      repairedLines: txResult.repairedLines,
      modifiedEntries: txResult.modifiedEntries,
      suspenseCreated: txResult.suspenseCreated,
    },
    totalsMinor: txResult.scan.totalsMinor,
    suspenseAccount: txResult.suspenseAccount,
    invariantsAfter,
    reviewTask,
  };
}

