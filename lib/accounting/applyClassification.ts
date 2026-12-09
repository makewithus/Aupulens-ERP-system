/**
 * ACC-07 APPLY (owner approval of the dry run, 2026-12-09, answers Q-A..Q-F). Per tenant, idempotent and resumable:
 *
 * 1. Builds the M1 report (`classifyAccounts.ts`), leaving out accounts an earlier apply already retired.
 * 2. Writes `account_id_map` first: every account maps to exactly one account (itself, its merge survivor, or Suspense
 *    999910 for an account with no class to infer, which also raises a controller alert in the result).
 * 3. Re-points every stored reference to a retired account (every model field declared `ref: "Account"`, found from
 *    the schemas, scoped by `tenantId`; the ledger store is rebuilt instead), then retires it (inactive, archived).
 * 4. Writes the classes: confident proposals as explicit classes, parents as `group` (no posting); accounts left for a
 *    person keep their stored class, or get the proposed one marked inferred when they had none, so none is unclassed.
 * 5. Rebuilds `journal_lines` / `ledger_balances` for a D13 cut-over tenant and checks that every journal entry keeps
 *    its line count and debit and credit totals (M1/M2 pass condition), and INV-1..3.
 *
 * Codes are not changed (renumbering to the §67 code, kept as `targetCode` in the map, is a later step: the legacy
 * seeders and code lookups still read the old codes). Run only through scripts/accounting/classify-accounts.ts --apply.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import AccountIdMap from "@/models/finance/AccountIdMap";
import JournalEntry from "@/models/finance/JournalEntry";
import { buildClassificationReport, SUSPENSE_CODE, type ClassifyOptions, type ClassificationRow } from "@/lib/accounting/classifyAccounts";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { rebuildLedgerStore } from "@/lib/accounting/ledgerStore";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";

/** Collections not re-pointed: the ledger store is rebuilt from the journals, and the map is the record itself. */
const NOT_REMAPPED = new Set(["JournalLine", "LedgerBalance", "AccountIdMap"]);

export type ReferencePath = { model: string; filter: string; set: string; leaf: string | null };

/** Every place a model stores an Account id, from the registered schemas. `leaf` names the array-filter element. */
export function accountReferencePaths(models: Record<string, mongoose.Model<any>> = mongoose.models): ReferencePath[] {
  const out: ReferencePath[] = [];
  const walk = (model: string, schema: mongoose.Schema, filter: string[], set: string[]) => {
    schema.eachPath((p, t: any) => {
      const segs = p.split(".");
      if (t.$isMongooseDocumentArray && t.schema) return walk(model, t.schema, [...filter, ...segs], [...set, ...segs, "$[]"]);
      if (t.$isSingleNested && t.schema) return walk(model, t.schema, [...filter, ...segs], [...set, ...segs]);
      const isRef = t.options?.ref === "Account";
      const isRefArray = t.$isMongooseArray && (t.caster?.options?.ref === "Account" || t.options?.type?.[0]?.ref === "Account");
      if (!isRef && !isRefArray) return;
      const f = [...filter, ...segs].join(".");
      if (isRefArray) return out.push({ model, filter: f, set: [...set, ...segs, "$[x]"].join("."), leaf: "x" });
      const last = set.lastIndexOf("$[]");
      if (last < 0) return out.push({ model, filter: f, set: [...set, ...segs].join("."), leaf: null });
      // Inside a document array: only the elements that hold the old id change.
      const s = [...set];
      s[last] = "$[x]";
      out.push({ model, filter: f, set: [...s, ...segs].join("."), leaf: `x.${[...set.slice(last + 1), ...segs].join(".")}` });
    });
  };
  for (const [name, m] of Object.entries(models)) if (!NOT_REMAPPED.has(name)) walk(name, m.schema, [], []);
  return out;
}

/** Re-points stored references from each old account to its new one, in this tenant only. Idempotent. */
export async function remapAccountReferences(tenantId: string, pairs: Array<[string, string]>, models: Record<string, mongoose.Model<any>> = mongoose.models) {
  const counts: Record<string, number> = {};
  const skipped: string[] = [];
  for (const ref of accountReferencePaths(models)) {
    const m = models[ref.model];
    if (!m.schema.path("tenantId")) {
      if (!skipped.includes(ref.model)) skipped.push(ref.model);
      continue;
    }
    for (const [from, to] of pairs) {
      const oldId = new mongoose.Types.ObjectId(from);
      const res = await m.collection.updateMany(
        { tenantId, [ref.filter]: oldId },
        { $set: { [ref.set]: new mongoose.Types.ObjectId(to) } },
        ref.leaf ? { arrayFilters: [{ [ref.leaf]: oldId }] } : {},
      );
      if (res.modifiedCount) counts[`${ref.model}.${ref.filter}`] = (counts[`${ref.model}.${ref.filter}`] ?? 0) + res.modifiedCount;
    }
  }
  return { counts, skippedModelsWithoutTenant: skipped };
}

/** Line count and debit/credit paise per journal entry: must not change. */
async function entryTotals(tenantId: string) {
  const rows = await JournalEntry.aggregate<{ _id: unknown; n: number; dr: number; cr: number }>([
    { $match: { tenantId } },
    { $project: { n: { $size: { $ifNull: ["$lineIds", []] } }, lineIds: 1 } },
    { $unwind: { path: "$lineIds", preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: "$_id", n: { $first: "$n" },
        dr: { $sum: { $round: [{ $multiply: [{ $ifNull: ["$lineIds.debit", 0] }, 100] }, 0] } },
        cr: { $sum: { $round: [{ $multiply: [{ $ifNull: ["$lineIds.credit", 0] }, 100] }, 0] } },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), `${r.n}:${r.dr}:${r.cr}`]));
}

async function suspenseAccountId(tenantId: string) {
  const role = await findRoleAccount(tenantId, "suspense");
  if (role) return String(role._id);
  const byCode = await Account.findOne({ tenantId, code: SUSPENSE_CODE }, "_id").lean<{ _id: unknown }>();
  if (byCode) return String(byCode._id);
  const created = await Account.create({ tenantId, code: SUSPENSE_CODE, accountCode: SUSPENSE_CODE, name: "Suspense", accountName: "Suspense", accountClass: "suspense", isPosting: true, isActive: true });
  return String(created._id);
}

export async function applyClassification(tenantId: string, opts: ClassifyOptions & { models?: Record<string, mongoose.Model<any>> } = {}) {
  const retired = await AccountIdMap.find({ tenantId, action: { $in: ["merge", "suspense"] } }, "oldAccountId").lean<Array<{ oldAccountId: unknown }>>();
  const report = await buildClassificationReport(tenantId, { ...opts, excludeIds: retired.map((r) => String(r.oldAccountId)) });
  const byId = new Map(report.accounts.map((r) => [r.accountId, r]));
  const before = await entryTotals(tenantId);
  const alerts: string[] = [];

  // Merge survivor, followed to the end of the chain (never into a row that itself leaves, never in a loop).
  const finalTarget = (r: ClassificationRow): string | null => {
    let id = r.action === "merge" ? r.mergeInto : null;
    const seen = new Set([r.accountId]);
    while (id && byId.get(id)?.action === "merge" && byId.get(id)!.mergeInto && !seen.has(id)) {
      seen.add(id);
      id = byId.get(id)!.mergeInto;
    }
    return id && id !== r.accountId && byId.has(id) ? id : null;
  };

  // 2. The map first, so a crash after it resumes from it.
  let suspenseId: string | null = null;
  const rows: Array<{ r: ClassificationRow; action: "keep" | "classify" | "merge" | "suspense" | "review"; to: string; newClass: string | null }> = [];
  for (const r of report.accounts) {
    const target = finalTarget(r);
    if (target) rows.push({ r, action: "merge", to: target, newClass: byId.get(target)!.proposedClass });
    else if (!r.proposedClass) {
      suspenseId ??= await suspenseAccountId(tenantId);
      rows.push({ r, action: "suspense", to: suspenseId, newClass: "suspense" });
      alerts.push(`${r.code ?? r.accountCode ?? ""} ${r.name ?? r.accountName ?? r.accountId}: no class could be inferred; its lines moved to Suspense ${SUSPENSE_CODE}. A controller reclassifies them.`);
    } else rows.push({ r, action: r.action === "merge" ? "classify" : r.action, to: r.accountId, newClass: r.proposedClass });
  }
  for (const x of rows) {
    await AccountIdMap.updateOne(
      { tenantId, oldAccountId: new mongoose.Types.ObjectId(x.r.accountId) },
      {
        $set: {
          newAccountId: new mongoose.Types.ObjectId(x.to), action: x.action, oldCode: x.r.code ?? x.r.accountCode, oldName: x.r.name ?? x.r.accountName,
          oldClass: x.r.currentClass, newClass: x.newClass, targetCode: x.r.proposedCode, via: x.r.mergeTarget?.via ?? x.r.basis,
        },
      },
      { upsert: true },
    );
  }

  // 3. Re-point every retired account (this run's and any an earlier, interrupted run recorded), then retire it.
  const pairs = (await AccountIdMap.find({ tenantId, action: { $in: ["merge", "suspense"] } }, "oldAccountId newAccountId").lean<Array<{ oldAccountId: unknown; newAccountId: unknown }>>())
    .map((m) => [String(m.oldAccountId), String(m.newAccountId)] as [string, string]);
  const remap = await remapAccountReferences(tenantId, pairs, opts.models);
  if (pairs.length) {
    await Account.updateMany({ tenantId, _id: { $in: pairs.map(([o]) => new mongoose.Types.ObjectId(o)) } }, { $set: { isActive: false, status: "archived" } });
  }

  // 4. Classes. Explicit when confident; a person's row keeps its stored class or gets the proposal marked inferred.
  const errors: Array<{ accountId: string; error: string }> = [];
  let classified = 0;
  let grouped = 0;
  for (const x of rows) {
    if (x.action === "merge" || x.action === "suspense" || !x.newClass) continue;
    const person = x.action === "review";
    if (person && x.r.currentClass) continue;
    if (!person && x.r.currentClass === x.newClass && x.r.currentClassSource === "explicit") continue;
    try {
      const doc = await Account.findOne({ _id: x.r.accountId, tenantId });
      if (!doc) continue;
      doc.set("accountClass", x.newClass);
      doc.set("classSource", person ? "inferred_type" : "explicit");
      if (x.newClass === "group") doc.set("isPosting", false);
      await doc.save();
      classified++;
      if (x.newClass === "group") grouped++;
    } catch (e) {
      errors.push({ accountId: x.r.accountId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // 5. Ledger store and the checks.
  const ledgerRebuilt = (await isLedgerV2Reports(tenantId)) ? await rebuildLedgerStore(tenantId) : null;
  const after = await entryTotals(tenantId);
  const changedEntries = [...before].filter(([id, v]) => after.get(id) !== v).map(([id]) => id);
  const invariants = await checkLedgerInvariants(tenantId);
  const unclassed = await Account.countDocuments({ tenantId, isActive: { $ne: false }, $or: [{ accountClass: null }, { accountClass: { $exists: false } }] });
  await AccountIdMap.updateMany({ tenantId, appliedAt: null }, { $set: { appliedAt: new Date() } });

  const n = (a: string) => rows.filter((x) => x.action === a).length;
  return {
    tenantId,
    summary: { accounts: rows.length, keep: n("keep"), classify: n("classify"), merge: n("merge"), suspense: n("suspense"), review: n("review"), classified, grouped, unclassed },
    referencesRemapped: remap.counts,
    skippedModelsWithoutTenant: remap.skippedModelsWithoutTenant,
    ledgerRebuilt: Boolean(ledgerRebuilt),
    entryCheck: { entries: before.size, changed: changedEntries },
    invariants: { inv1: invariants.inv1.ok, inv2: invariants.inv2.ok, inv3: invariants.inv3?.ok ?? null },
    alerts,
    errors,
    review: rows.filter((x) => x.action === "review").map((x) => ({ accountId: x.r.accountId, code: x.r.code ?? x.r.accountCode, name: x.r.name ?? x.r.accountName, flags: x.r.flags })),
  };
}
