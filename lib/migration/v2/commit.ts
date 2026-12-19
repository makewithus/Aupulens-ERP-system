/**
 * Approve, commit, sign-off and rollback (§65.6, MIG-10, D28).
 *
 * - approve: a person's checkpoint, only after a dry run that passed with zero differences.
 * - commit: replays the opening plan into the LIVE books in slices run by the migration worker (`worker.ts`). Every
 *   record commits with its `external_ids` key (`applyOpeningPlan`), so a killed or paused slice resumes with no
 *   duplicate (AC-MIG-10a). The last slice writes the same §65.5 report against the live books (`migration_recon`).
 * - sign-off: only when that report has no difference and Migration suspense / AR / AP tie (AC-MIG-08a).
 * - rollback form 1 (delete): within 30 days of the commit and while no later business document exists, deletes the
 *   keyed records in reverse dependency order, in transactions. Form 2 (reverse): reverses the migrated journals with
 *   `reverseJournal` (never deletes one) and archives the masters, each step confirmed by a person, listing the later
 *   documents that depend on the data (AC-MIG-10b).
 * shortcut: "later documents" are the tenant's journals, invoices, bills, payments, sales orders and stock moves created
 * after the commit started (a superset of those referencing migrated data); widen the list as modules join §65.
 */
import mongoose from "mongoose";
import { MigrationProject, MigrationRecon, MigrationRun, type IMigrationRun } from "@/models/admin/MigrationV2";
import MigrationHistoryEntry from "@/models/admin/MigrationHistoryEntry";
import ExternalId from "@/models/shared/ExternalId";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import Asset from "@/models/finance/Asset";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import SaleOrder from "@/models/sales/SaleOrder";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import { deleteMigrationJournals, reverseJournal } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { MigrationProjectError, projectNotFound, transitionProject } from "./projects";
import { applyOpeningPlan, ApplyPausedError, buildOpeningPlan, MIGRATION_OBJECT_ORDER, MIGRATION_SUSPENSE_NAME, OpeningPlanError, openingBlockers, type ApplyBudget } from "./opening";
import { reconcile } from "./dryRun";

export const FULL_ROLLBACK_DAYS = 30;
export const REVERSE_STEPS = ["reverse_journals", "archive_masters"] as const;
const LEASE_EXTRA_MS = 60_000;

const MODELS: Record<string, mongoose.Model<never>> = {
  Account, Customer, Vendor, JournalEntry, SalesInvoice, Invoice, Product, Warehouse, Stock, StockMove, Asset, MigrationHistoryEntry,
} as unknown as Record<string, mongoose.Model<never>>;

async function loadProject(tenantId: string, projectId: string) {
  if (!mongoose.isValidObjectId(projectId)) throw projectNotFound();
  const project = await MigrationProject.findOne({ _id: projectId, tenantId }).lean();
  if (!project) throw projectNotFound();
  return project;
}

const latestRun = (tenantId: string, projectId: unknown, kind: IMigrationRun["kind"]) =>
  MigrationRun.findOne({ tenantId, projectId, kind }).sort({ createdAt: -1 }).lean();

/** POST /approve: the checkpoint before commit; the latest dry run must have passed with zero differences. */
export async function approveProject(tenantId: string, projectId: string, userId: string) {
  const project = await loadProject(tenantId, projectId);
  const run = await latestRun(tenantId, project._id, "dry_run");
  if (project.status !== "dry_run_passed" || run?.status !== "passed" || run.summary?.differences !== 0) {
    throw new MigrationProjectError(409, "DRY_RUN_REQUIRED", "Approve after a dry run that passed with no difference.");
  }
  return transitionProject(tenantId, projectId, "approved", userId);
}

/**
 * POST /commit: moves an approved project to `committing` and queues the commit run; on a committing project whose
 * run stopped (error), queues a new run that resumes from what is already keyed. Returns the active run.
 */
export async function queueCommit(tenantId: string, projectId: string, userId: string) {
  const project = await loadProject(tenantId, projectId);
  if (project.status === "approved") await transitionProject(tenantId, projectId, "committing", userId);
  else if (project.status !== "committing") throw new MigrationProjectError(409, "INVALID_TRANSITION", `A ${project.status} project cannot be committed; approve it first.`);
  const active = await MigrationRun.findOne({ tenantId, projectId: project._id, status: { $in: ["queued", "running"] } }).lean();
  if (active) return active;
  try {
    return (await MigrationRun.create({ tenantId, projectId: project._id, kind: "commit", startedBy: userId })).toObject();
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new MigrationProjectError(409, "RUN_ACTIVE", "A run of this project is already queued or running.");
    throw e;
  }
}

/** Takes the lease of a queued or running run whose lease is free or expired; null when another slice holds it. */
export async function claimRun(runId: unknown, leaseMs: number) {
  const now = new Date();
  const run = await MigrationRun.findOneAndUpdate(
    { _id: runId, status: { $in: ["queued", "running"] }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { status: "running", leaseUntil: new Date(now.getTime() + leaseMs), heartbeatAt: now } },
    { new: true },
  ).lean();
  if (run && !run.startedAt) await MigrationRun.updateOne({ _id: run._id, startedAt: null }, { $set: { startedAt: now } });
  return run;
}

const keyedCounts = async (tenantId: string, projectId: unknown) =>
  Object.fromEntries(
    (await ExternalId.aggregate<{ _id: string; n: number }>([{ $match: { tenantId, connectionId: new mongoose.Types.ObjectId(String(projectId)) } }, { $group: { _id: "$objectType", n: { $sum: 1 } } }])).map((r) => [r._id, r.n]),
  );

/**
 * One commit slice on the default (live) connection: builds the plan again (reusing accounts already created), applies
 * it within `budget`, and on the last slice writes the live report and moves the project to `committed`.
 * `budget.writesLeft` exists for tests (stop at a known point, as a killed worker would).
 */
export async function runCommitSlice(runId: unknown, budgetMs: number, budget: ApplyBudget = {}) {
  const run = await claimRun(runId, budgetMs + LEASE_EXTRA_MS);
  if (!run || run.kind !== "commit") return { claimed: false, done: false } as const;
  const { tenantId } = run;
  const projectId = String(run.projectId);
  try {
    const plan = await buildOpeningPlan(tenantId, projectId);
    const result = await applyOpeningPlan(plan, run.startedBy, { deadline: Date.now() + budgetMs, ...budget });
    const lines = await reconcile(plan, result);
    await MigrationRecon.deleteMany({ tenantId, runId: run._id });
    await MigrationRecon.insertMany(lines.map((l) => ({ ...l, tenantId, projectId: run.projectId, runId: run._id })), { ordered: false });
    const differences = lines.filter((l) => l.differenceMinor !== 0);
    const created = await keyedCounts(tenantId, projectId);
    await MigrationRun.updateOne(
      { _id: run._id },
      {
        $set: {
          status: differences.length ? "failed" : "passed", finishedAt: new Date(), leaseUntil: null, created,
          progress: { done: Object.values(created).reduce((t, n) => t + n, 0) },
          summary: { checks: lines.length, differences: differences.length, blockers: [...new Set(differences.map((d) => d.check))] },
        },
      },
    );
    // The data is in the live books either way; a difference blocks sign-off and leaves rollback open.
    await transitionProject(tenantId, projectId, "committed", run.startedBy);
    return { claimed: true, done: true, passed: differences.length === 0 } as const;
  } catch (e) {
    if (e instanceof ApplyPausedError) {
      const done = Object.values(await keyedCounts(tenantId, projectId)).reduce((t, n) => t + n, 0);
      await MigrationRun.updateOne({ _id: run._id }, { $set: { leaseUntil: null, heartbeatAt: new Date(), progress: { done } } });
      return { claimed: true, done: false } as const;
    }
    // Stops the run; POST /commit queues a new one that resumes from the keyed records.
    const message = e instanceof OpeningPlanError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
    await MigrationRun.updateOne({ _id: run._id }, { $set: { status: "error", finishedAt: new Date(), leaseUntil: null, error: message } });
    throw e;
  }
}

async function suspenseCodeOf(tenantId: string) {
  const a = await Account.findOne({ tenantId, accountClass: "suspense", name: MIGRATION_SUSPENSE_NAME }).select("code").lean<{ code?: string }>();
  return a?.code ?? "";
}

/** POST /sign-off: the migration is final once the live report is clean and suspense / AR / AP tie. */
export async function signOffProject(tenantId: string, projectId: string, userId: string) {
  const project = await loadProject(tenantId, projectId);
  if (project.status !== "committed") throw new MigrationProjectError(409, "INVALID_TRANSITION", `A ${project.status} project cannot be signed off.`);
  const run = await latestRun(tenantId, project._id, "commit");
  if (run?.status !== "passed") throw new MigrationProjectError(409, "COMMIT_RECON_DIFFERENCES", "The live reconciliation after the commit shows differences; fix them or roll back.");
  const { blockers } = await openingBlockers(tenantId, await suspenseCodeOf(tenantId));
  if (blockers.length) throw new MigrationProjectError(409, blockers[0].code, blockers.map((b) => b.message).join(" "));
  await transitionProject(tenantId, projectId, "signed_off", userId);
  return MigrationProject.findOneAndUpdate({ _id: project._id, tenantId }, { $set: { signOff: { by: userId, at: new Date() } } }, { new: true }).lean();
}

/** The project's keyed records by object type: what the migration created and nothing else. */
async function migratedRecords(tenantId: string, projectId: mongoose.Types.ObjectId) {
  const byType = new Map<string, mongoose.Types.ObjectId[]>();
  for await (const x of ExternalId.find({ tenantId, connectionId: projectId }).select("objectType recordId").lean().cursor()) {
    if (x.recordId) byType.set(x.objectType, [...(byType.get(x.objectType) ?? []), x.recordId]);
  }
  return byType;
}

const MODEL_OF: Record<string, string> = {
  account: "Account", customer: "Customer", vendor: "Vendor", vendor_partner: "Customer", journal: "JournalEntry", invoice: "SalesInvoice",
  bill: "Invoice", product: "Product", warehouse: "Warehouse", stock: "Stock", stock_move: "StockMove", asset: "Asset",
  history_invoice: "SalesInvoice", history_bill: "Invoice", history_entry: "MigrationHistoryEntry",
};

/** GET /rollback: which form applies, why, the later documents that depend on the data, and the steps left. */
export async function planRollback(tenantId: string, projectId: string) {
  const project = await loadProject(tenantId, projectId);
  if (!["committing", "committed", "signed_off"].includes(project.status)) {
    throw new MigrationProjectError(409, "INVALID_TRANSITION", `A ${project.status} project has nothing committed to roll back.`);
  }
  const first = await MigrationRun.findOne({ tenantId, projectId: project._id, kind: "commit" }).sort({ createdAt: 1 }).lean();
  const since = first?.startedAt ?? first?.createdAt ?? new Date();
  const records = await migratedRecords(tenantId, project._id);
  const ours = new Set([...records.values()].flat().map(String));
  const later = { createdAt: { $gt: since } };
  const sources: Array<[string, mongoose.Model<never>, string]> = [
    ["JournalEntry", JournalEntry as never, "header.name"], ["SalesInvoice", SalesInvoice as never, "number"], ["Invoice", Invoice as never, "name"],
    ["Payment", Payment as never, "paymentNumber"], ["SaleOrder", SaleOrder as never, "orderNumber"], ["StockMove", StockMove as never, "reference"],
  ];
  const dependents: Array<{ model: string; id: string; label: string }> = [];
  for (const [model, M, labelPath] of sources) {
    const docs = await (M as unknown as mongoose.Model<Record<string, unknown>>).find({ tenantId, ...later }).select(labelPath).limit(200).lean();
    for (const d of docs) {
      const id = String(d._id);
      if (ours.has(id)) continue;
      const label = labelPath.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], d);
      dependents.push({ model, id, label: typeof label === "string" && label ? label : id });
    }
  }
  const ageDays = (Date.now() - since.getTime()) / 86_400_000;
  const reasons: string[] = [];
  if (ageDays > FULL_ROLLBACK_DAYS) reasons.push(`The commit is more than ${FULL_ROLLBACK_DAYS} days old.`);
  if (dependents.length) reasons.push(`${dependents.length} later document(s) exist in this workspace.`);
  const mode: "delete" | "reverse" = project.rollback?.mode ?? (reasons.length ? "reverse" : "delete");
  const doneSteps = new Set((project.rollback?.steps ?? []).map((s) => s.step));
  const counts = Object.fromEntries([...records].map(([k, v]) => [k, v.length]));
  return { project, mode, reasons, dependents, counts, records, nextStep: mode === "reverse" ? REVERSE_STEPS.find((s) => !doneSteps.has(s)) ?? null : null };
}

/** Stops a commit run that no slice holds; refuses while a slice is writing. */
async function stopCommitRun(tenantId: string, projectId: mongoose.Types.ObjectId) {
  const active = await MigrationRun.findOne({ tenantId, projectId, status: { $in: ["queued", "running"] } }).lean();
  if (!active) return;
  const stopped = await MigrationRun.updateOne(
    { _id: active._id, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date() } }] },
    { $set: { status: "error", finishedAt: new Date(), error: "Stopped by rollback." } },
  );
  if (stopped.modifiedCount !== 1) throw new MigrationProjectError(409, "RUN_ACTIVE", "A commit slice is writing right now; try again in a minute.");
}

/**
 * POST /rollback { step? }: form 1 deletes everything in one call; form 2 runs the confirmed `step` (the next one in
 * REVERSE_STEPS) and records it as a checkpoint, then the project is `rolled_back` after the last step.
 */
export async function rollbackProject(tenantId: string, projectId: string, userId: string, step?: string) {
  const plan = await planRollback(tenantId, projectId);
  const { project, mode, records } = plan;
  await stopCommitRun(tenantId, project._id);
  const ids = (t: string) => records.get(t) ?? [];
  let result: Record<string, unknown>;

  if (mode === "delete") {
    const deleted: Record<string, number> = {};
    for (const type of [...MIGRATION_OBJECT_ORDER].reverse()) {
      const all = ids(type);
      for (let i = 0; i < all.length; i += 1000) {
        const chunk = all.slice(i, i + 1000);
        deleted[type] = (deleted[type] ?? 0) + (await runFinancialTransaction(async (tx) => {
          const session = tx?.session ?? null;
          const n = type === "journal"
            ? await deleteMigrationJournals(tenantId, chunk, tx)
            : (await MODELS[MODEL_OF[type]].deleteMany({ tenantId, _id: { $in: chunk } } as never).session(session)).deletedCount;
          await ExternalId.deleteMany({ tenantId, connectionId: project._id, objectType: type, recordId: { $in: chunk } }).session(session);
          return n;
        }));
      }
    }
    result = { deleted };
  } else {
    if (!plan.nextStep) throw new MigrationProjectError(409, "ROLLBACK_DONE", "Every rollback step is done.");
    if (step !== plan.nextStep) throw new MigrationProjectError(409, "CONFIRM_STEP", `Confirm the next checkpoint: ${plan.nextStep}.`);
    if (step === "reverse_journals") {
      const reversals: string[] = [];
      for (const id of ids("journal")) {
        const r = await runFinancialTransaction((tx) => reverseJournal(tenantId, id, { date: new Date(), ref: `Migration rollback: ${project.name}`, createdBy: userId }, tx));
        if (r) reversals.push(String(r._id));
      }
      result = { reversals, dependents: plan.dependents };
    } else {
      // Masters are archived, never deleted: later documents may still point at them.
      const off = { $set: { isActive: false } };
      const [accounts, customers, vendors] = await Promise.all([
        Account.updateMany({ tenantId, _id: { $in: ids("account") } }, off),
        Customer.updateMany({ tenantId, _id: { $in: [...ids("customer"), ...ids("vendor_partner")] } }, off),
        Vendor.updateMany({ tenantId, _id: { $in: ids("vendor") } }, off),
      ]);
      result = { archived: { account: accounts.modifiedCount, customer: customers.modifiedCount, vendor: vendors.modifiedCount }, dependents: plan.dependents };
    }
  }

  const stepName = mode === "delete" ? "delete" : step!;
  await MigrationProject.updateOne({ _id: project._id, tenantId }, { $set: { "rollback.mode": mode }, $push: { "rollback.steps": { step: stepName, by: userId, at: new Date(), result } } });
  const finished = mode === "delete" || REVERSE_STEPS.at(-1) === step;
  if (finished) await transitionProject(tenantId, projectId, "rolled_back", userId);
  return { mode, step: stepName, finished, result };
}
