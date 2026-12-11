/**
 * Dry run and reconciliation (§65.5, MIG-09, D27). The whole opening commit (MIG-08 plan + apply, through the real
 * posting engine and guard) runs inside a per-project sandbox database on the same cluster, then the report compares
 * the source with the sandbox: TB per account to the paisa, AR/AP (source party balances vs open items vs control),
 * stock quantity and value per item and warehouse, GST accounts, counts (with skip reasons) and Migration suspense.
 * The project moves to `dry_run_passed` only when every line is zero; the only way to the commit button.
 *
 * Isolation (AC-MIG-09a): `executeDryRun` runs in a worker process whose DEFAULT mongoose connection is the sandbox
 * database (`scripts/migration/dry-run.ts` points MONGODB_URI there before anything connects), so every business model,
 * the posting engine and the guard can only reach the sandbox. The live database is reached only through `liveModels`,
 * a separate connection holding the migration_* models (staging, maps, project, runs, recon).
 * The route only queues the run; the worker CLI executes it (the §65.8 Container Apps job), started by the MIG-10
 * migration worker (`lib/migration/v2/worker.ts`) or by hand.
 * shortcut: the sandbox starts from the country pack's starting chart, not a copy of the tenant's live chart (copying
 * would read live business collections); a tenant with a customised chart reconciles again at MIG-10 commit.
 */
import mongoose from "mongoose";
import { MigrationMap, MigrationProject, MigrationRecon, MigrationRun, MigrationStaging, type IMigrationRecon } from "@/models/admin/MigrationV2";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Product from "@/models/inventory/Product";
import Asset from "@/models/finance/Asset";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { MigrationProjectError, projectNotFound, transitionProject } from "./projects";
import { applyOpeningPlan, buildOpeningPlan, expectedTrialBalance, openingBlockers, OpeningPlanError, type MigrationModels } from "./opening";

export interface LiveMigrationModels extends MigrationModels {
  Run: typeof MigrationRun;
  Recon: typeof MigrationRecon;
}

/** The migration_* models bound to a connection (the worker's live connection). */
export function migrationModelsOn(conn: mongoose.Connection): LiveMigrationModels {
  const bind = <T>(m: mongoose.Model<T>) => (conn.models[m.modelName] as mongoose.Model<T>) ?? conn.model<T>(m.modelName, m.schema, m.collection.collectionName);
  return { Staging: bind(MigrationStaging), Map: bind(MigrationMap), Project: bind(MigrationProject), Run: bind(MigrationRun), Recon: bind(MigrationRecon) } as unknown as LiveMigrationModels;
}

/** `<live db>_mig_<project id>` (at most 64 bytes with a 24-char id and a live name up to 35). */
export function sandboxDbName(liveDb: string, projectId: string) {
  const name = `${liveDb}_mig_${projectId}`;
  if (!/^[A-Za-z0-9_-]+$/.test(name) || name.length > 64) throw new Error("Cannot derive a sandbox database name for this project.");
  return name;
}

/** The same URI with another database name (credentials, hosts and options kept). */
export function withDatabase(uri: string, db: string) {
  const m = /^(mongodb(?:\+srv)?:\/\/[^/?]+)(\/[^?]*)?(\?.*)?$/.exec(uri);
  if (!m) throw new Error("Unrecognised MongoDB URI.");
  return `${m[1]}/${db}${m[3] ?? ""}`;
}

/** POST /dry-run: queue one run for a validated project (409 RUN_ACTIVE while another is queued or running). */
export async function queueDryRun(tenantId: string, projectId: string, userId: string) {
  if (!mongoose.isValidObjectId(projectId)) throw projectNotFound();
  const project = await MigrationProject.findOne({ _id: projectId, tenantId }).select("status cutoverDate").lean();
  if (!project) throw projectNotFound();
  if (project.status !== "validated" && project.status !== "dry_run_passed") {
    throw new MigrationProjectError(409, "INVALID_TRANSITION", `Validate the project first: a ${project.status} project cannot run a dry run.`);
  }
  if (!project.cutoverDate) throw new MigrationProjectError(409, "CUTOVER_REQUIRED", "Set the project's cutover date first.");
  try {
    return await MigrationRun.create({ tenantId, projectId: project._id, kind: "dry_run", startedBy: userId });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new MigrationProjectError(409, "RUN_ACTIVE", "A run of this project is already queued or running.");
    throw e;
  }
}

export type ReconLine = Omit<IMigrationRecon, "tenantId" | "projectId" | "runId">;
const line = (check: ReconLine["check"], key: string, label: string, sourceMinor: number, aupulensMinor: number, contributing: string[] = [], note: string | null = null): ReconLine => ({
  check, key, label, sourceMinor, aupulensMinor, differenceMinor: aupulensMinor - sourceMinor, contributing: contributing.slice(0, 50), note,
});

/**
 * Executes a queued dry run. Call it only in the worker process whose default connection is the sandbox database
 * named by `sandboxDbName` (the CLI checks it); `live` are the migration models on the live connection.
 */
export async function executeDryRun(runId: string, live: LiveMigrationModels) {
  const run = await live.Run.findOneAndUpdate({ _id: runId, status: "queued" }, { $set: { status: "running", startedAt: new Date() } }, { new: true }).lean();
  if (!run) throw new Error("No queued run with that id.");
  const { tenantId } = run;
  const projectId = String(run.projectId);
  const db = mongoose.connection.db;
  if (!db || !db.databaseName.endsWith(`_mig_${projectId}`)) throw new Error("Refusing: the default connection is not this project's sandbox database.");
  await live.Run.updateOne({ _id: run._id }, { $set: { sandboxDb: db.databaseName } });

  try {
    const project = await live.Project.findOne({ _id: projectId, tenantId }).lean();
    if (!project) throw projectNotFound();
    await db.dropDatabase(); // a fresh sandbox per run
    await applyStartingChart({ tenantId, createdBy: project.owner, rows: resolveInStartingChart().rows });

    const lines: ReconLine[] = [];
    let created: Record<string, number> = {};
    try {
      const plan = await buildOpeningPlan(tenantId, projectId, live);
      const result = await applyOpeningPlan(plan, project.owner);
      created = result.created;
      lines.push(...(await reconcile(plan, result)));
    } catch (e) {
      if (!(e instanceof OpeningPlanError)) throw e;
      const issues = Array.isArray(e.details) ? (e.details as Array<{ code: string; message: string }>) : [];
      lines.push(line("opening", e.code, e.message, 0, 1, issues.map((i) => `${i.code}: ${i.message}`)));
    }

    await live.Recon.insertMany(lines.map((l) => ({ ...l, tenantId, projectId: run.projectId, runId: run._id })), { ordered: false });
    const differences = lines.filter((l) => l.differenceMinor !== 0);
    const passed = differences.length === 0;
    await live.Run.updateOne(
      { _id: run._id },
      { $set: { status: passed ? "passed" : "failed", finishedAt: new Date(), created, summary: { checks: lines.length, differences: differences.length, blockers: [...new Set(differences.map((d) => d.check))] } } },
    );
    // Only a clean report opens the commit; a difference sends the user back to the map (status unchanged), and a
    // project that had passed before goes back to staging.
    if (passed && project.status === "validated") await transitionProject(tenantId, projectId, "dry_run_passed", run.startedBy, live.Project);
    if (!passed && project.status === "dry_run_passed") await transitionProject(tenantId, projectId, "staging", run.startedBy, live.Project);
    return { passed, differences: differences.length };
  } catch (e) {
    await live.Run.updateOne({ _id: run._id }, { $set: { status: "error", finishedAt: new Date(), error: e instanceof Error ? e.message : String(e) } });
    throw e;
  }
}

/** The §65.5 report: every line is source vs the target books (sandbox, or live after a commit); passes at zero. */
export async function reconcile(plan: Awaited<ReturnType<typeof buildOpeningPlan>>, result: Awaited<ReturnType<typeof applyOpeningPlan>>): Promise<ReconLine[]> {
  const { tenantId } = plan;
  const lines: ReconLine[] = [];
  const check = await openingBlockers(tenantId, plan.suspenseCode);

  // TB by account: the source TB placed by the account map (before the engine's rules) vs the sandbox ledger.
  const expected = expectedTrialBalance(plan);
  const classOf = new Map(check.balances.accounts.map((a) => [a.code, a.accountClass]));
  if (result.nominalMoved.length) {
    // 1 April cutover: income and expense move to retained earnings by policy (COA-08a), on both sides.
    for (const s of plan.sources) {
      const el = getAccountClass(classOf.get(s.mappedCode) as never)?.element;
      if (el === "INCOME" || el === "EXPENSE") expected.set(s.mappedCode, (expected.get(s.mappedCode) ?? 0) - s.netMinor);
    }
    for (const t of result.nominalMoved) expected.set(t.code, (expected.get(t.code) ?? 0) + t.amountMinor);
  }
  const diffAccount = check.balances.accounts.find((a) => a.accountClass === "opening_difference");
  if (result.differenceMinor && diffAccount) expected.set(diffAccount.code, (expected.get(diffAccount.code) ?? 0) - result.differenceMinor);
  const actual = new Map(check.balances.accounts.filter((a) => a.closingMinor).map((a) => [a.code, a.closingMinor]));
  const names = new Map(check.balances.accounts.map((a) => [a.code, a.name]));
  for (const code of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    const src = expected.get(code) ?? 0;
    const aup = actual.get(code) ?? 0;
    if (!src && !aup) continue;
    const contributing = plan.sources.filter((s) => s.mappedCode === code || s.postedCode === code).map((s) => (s.reason && s.postedCode === code && s.mappedCode !== code ? `${s.key} (${s.reason}, mapped to ${s.mappedCode})` : s.key));
    lines.push(line("tb", code, names.get(code) ?? code, src, aup, contributing));
  }

  // AR / AP: source party balances vs open items vs the control account.
  for (const side of ["customer", "vendor"] as const) {
    const check1 = side === "customer" ? "ar" : "ap";
    const sign = side === "customer" ? 1 : -1;
    const partySources = plan.sources.filter((s) => s.party?.kind === side);
    const sourceMinor = sign * partySources.reduce((t, s) => t + s.netMinor, 0);
    const contributing = partySources.map((s) => s.key);
    lines.push(line(check1, "control", `${side === "customer" ? "Receivables" : "Payables"} control vs source party balances`, sourceMinor, side === "customer" ? check.arControlMinor : check.apControlMinor, contributing));
    lines.push(line(check1, "open_items", `Open ${side === "customer" ? "invoices" : "bills"} vs source party balances`, sourceMinor, side === "customer" ? check.arOpenMinor : check.apOpenMinor, contributing));
  }

  // Stock per item and warehouse: quantity (in thousandths, kept integer) and value.
  const [onHand, moves] = await Promise.all([
    Stock.aggregate<{ _id: { product: mongoose.Types.ObjectId; warehouse: string }; qty: number }>([{ $match: { tenantId } }, { $group: { _id: { product: "$product", warehouse: "$warehouse" }, qty: { $sum: "$quantity" } } }]),
    StockMove.find({ tenantId, reference: /^MIG-OPENING-/ }).select("destinationLocation lines").lean<Array<{ destinationLocation?: { warehouseName?: string }; lines: Array<{ productName: string; totalValue: number }> }>>(),
  ]);
  const products = new Map((await Product.find({ tenantId }).select("header.default_code").lean<Array<{ _id: unknown; header: { default_code?: string } }>>()).map((p) => [String(p._id), p.header.default_code ?? ""]));
  const qtyAt = new Map(onHand.map((r) => [`${products.get(String(r._id.product))}@${r._id.warehouse}`, r.qty]));
  const valueAt = new Map<string, number>();
  for (const m of moves) for (const l of m.lines) {
    const k = `${l.productName}@${m.destinationLocation?.warehouseName ?? ""}`;
    valueAt.set(k, (valueAt.get(k) ?? 0) + Math.round(l.totalValue * 100));
  }
  for (const s of plan.stock) {
    const k = `${s.item}@${s.warehouse}`;
    lines.push(line("stock", `${k}:qty`, `Quantity of ${s.item} in ${s.warehouse} (x1000)`, Math.round(s.qty * 1000), Math.round((qtyAt.get(k) ?? 0) * 1000), [k]));
    lines.push(line("stock", `${k}:value`, `Value of ${s.item} in ${s.warehouse}`, s.valueMinor, valueAt.get(k) ?? 0, [k]));
  }

  // GST: output and input tax accounts, source vs sandbox.
  for (const cls of ["tax_output", "tax_input"]) {
    const codes = [...classOf].filter(([, c]) => c === cls).map(([code]) => code);
    lines.push(line("gst", cls, cls === "tax_output" ? "Output tax" : "Input tax", codes.reduce((t, c) => t + (expected.get(c) ?? 0), 0), codes.reduce((t, c) => t + (actual.get(c) ?? 0), 0), codes));
  }

  // Counts: to be created vs created; skipped rows carry their reason.
  const [customers, vendors, invoices, bills, items, stockRows, assets] = await Promise.all([
    Customer.countDocuments({ tenantId, "customFields.migrationPartnerType": { $ne: "vendor" } }),
    Vendor.countDocuments({ tenantId }),
    SalesInvoice.countDocuments({ tenantId }),
    Invoice.countDocuments({ tenantId, moveType: "in_invoice" }),
    Product.countDocuments({ tenantId }),
    Stock.countDocuments({ tenantId }),
    Asset.countDocuments({ tenantId }),
  ]);
  const plannedInvoices = plan.openItems.filter((o) => o.kind === "invoice").length;
  for (const [key, label, planned, made] of [
    ["customers", "Customers", plan.parties.filter((p) => p.kind === "customer").length, customers],
    ["vendors", "Vendors", plan.parties.filter((p) => p.kind === "vendor").length, vendors],
    ["invoices", "Open invoices", plannedInvoices, invoices],
    ["bills", "Open bills", plan.openItems.length - plannedInvoices, bills],
    ["items", "Items", plan.items.length, items],
    ["stock", "Stock rows", plan.stock.length, stockRows],
    ["assets", "Assets", plan.assets.length, assets],
  ] as const) lines.push(line("counts", key, label, planned, made));
  for (const [what, s] of Object.entries(plan.skipped)) lines.push(line("counts", `skipped:${what}`, `Skipped ${what} rows`, s.count, s.count, [], s.reason));

  // Migration suspense must be zero; AR/AP must tie (AC-MIG-08a).
  lines.push(line("suspense", plan.suspenseCode, "Migration suspense", 0, check.suspenseMinor, plan.sources.filter((s) => s.postedCode === plan.suspenseCode).map((s) => `${s.key} (${s.reason})`)));
  for (const b of check.blockers.filter((x) => x.code !== "SUSPENSE_NOT_ZERO")) lines.push(line("opening", b.code, b.message, 0, b.differenceMinor));
  return lines;
}
