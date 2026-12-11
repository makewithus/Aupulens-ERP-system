import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationProject, MigrationRun } from "@/models/admin/MigrationV2";
import ExternalId from "@/models/shared/ExternalId";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { runCommitSlice } from "@/lib/migration/v2/commit";
import { runMigrationWorker } from "@/lib/migration/v2/worker";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { POST as approveRoute } from "@/app/api/migration/v2/projects/[id]/approve/route";
import { POST as commitRoute } from "@/app/api/migration/v2/projects/[id]/commit/route";
import { POST as signOffRoute } from "@/app/api/migration/v2/projects/[id]/sign-off/route";
import { GET as rollbackPlanRoute, POST as rollbackRoute } from "@/app/api/migration/v2/projects/[id]/rollback/route";
import { POST as workerRoute } from "@/app/api/migration/v2/worker/route";

const USER = "64b000000000000000000010";
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const post = (body?: unknown) => new Request("http://x", { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
async function* bytes(b: string) {
  yield Buffer.from(b);
}

/** A tenant with the pack's starting chart and an approved project of template files (accounts, parties, open items). */
async function approvedProject(tenantId: string) {
  currentSession = { user: { id: USER, role: "admin", tenantId } };
  await applyStartingChart({ tenantId, createdBy: USER, rows: resolveInStartingChart().rows });
  const project = await MigrationProject.create({ tenantId, name: "Sheets", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
  const up = (name: string, body: string, entityType: string) => addProjectFile({ tenantId, projectId: String(project._id), userId: USER, name, entityType, body: bytes(body) });
  await up("accounts.csv", "Account code,Account name,Account class,Opening balance\n1001,Cash,cash,5000.00\n3001,Capital,share_capital,(5590.00)\n", "account");
  await up("parties.csv", "Kind,Party code,Party name,Opening balance\ncustomer,C1,Shah,1180.00\ncustomer,C2,Rao,0\nvendor,V1,Mehta,(590.00)\n", "party");
  await up("open.csv", "Kind,Document number,Party code,Document date,Total,Amount due\ninvoice,INV-1,C1,15/09/2025,1180.00,1180.00\nbill,B-1,V1,20/09/2025,590.00,590.00\n", "open_item");
  expect(await validateProject(tenantId, String(project._id), USER)).toMatchObject({ status: "validated", blockers: 0 });
  // The MIG-09 dry run is proven in its own suite; here it is recorded as passed so approve can be tested.
  await MigrationProject.updateOne({ _id: project._id }, { $set: { status: "dry_run_passed" } });
  await MigrationRun.create({ tenantId, projectId: project._id, kind: "dry_run", status: "passed", startedBy: USER, summary: { checks: 1, differences: 0, blockers: [] } });
  const approved = await approveRoute(post(), params(project._id));
  expect(approved.status).toBe(200);
  return project._id as mongoose.Types.ObjectId;
}

const tb = async (tenantId: string) =>
  Object.fromEntries((await getAccountBalances(tenantId, { allTime: true, includeInactive: true })).accounts.filter((a) => a.closingMinor).map((a) => [a.code, a.closingMinor]));
const counts = async (tenantId: string) => ({
  accounts: await Account.countDocuments({ tenantId }),
  customers: await Customer.countDocuments({ tenantId }),
  vendors: await Vendor.countDocuments({ tenantId }),
  invoices: await SalesInvoice.countDocuments({ tenantId }),
  bills: await Invoice.countDocuments({ tenantId }),
  journals: await JournalEntry.countDocuments({ tenantId }),
});

describe("MIG-10: commit, resume and rollback (§65.6)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationRun.init(), ExternalId.init(), Account.init(), JournalEntry.init()]);
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
  });

  it("AC-MIG-10a: a commit killed at 60% and resumed gives the same TB as an uninterrupted one, with no duplicates; then rollback both ways", async () => {
    // Tenant B: uninterrupted, driven by the worker tick alone (no browser).
    const B = "mig10-b";
    const pb = await approvedProject(B);
    expect((await commitRoute(post(), params(pb))).status).toBe(202);
    const tick = await runMigrationWorker({ budgetMs: 60_000, spawnDryRuns: false });
    expect(tick).toMatchObject({ commitSlices: 1, errors: [] });
    expect(await MigrationProject.findById(pb).select("status").lean()).toMatchObject({ status: "committed" });
    expect(await MigrationRun.findOne({ projectId: pb, kind: "commit" }).lean()).toMatchObject({ status: "passed" });
    const total = await ExternalId.countDocuments({ tenantId: B, connectionId: pb });
    expect(total).toBeGreaterThanOrEqual(9);

    // Tenant A: the worker dies after 60% of the records, holding its lease.
    const A = "mig10-a";
    const pa = await approvedProject(A);
    currentSession = { user: { id: USER, role: "admin", tenantId: A } };
    const queued = await (await commitRoute(post(), params(pa))).json();
    const runId = queued.data.runId;
    const stop = Math.floor(total * 0.6);
    expect(await runCommitSlice(runId, 60_000, { writesLeft: stop })).toMatchObject({ claimed: true, done: false });
    expect(await ExternalId.countDocuments({ tenantId: A, connectionId: pa })).toBe(stop);
    await MigrationRun.updateOne({ _id: runId }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } }); // the killed slice's lease
    expect(await runCommitSlice(runId, 60_000)).toMatchObject({ claimed: false });
    await MigrationRun.updateOne({ _id: runId }, { $set: { leaseUntil: new Date(Date.now() - 1) } }); // lease expired
    expect(await runCommitSlice(runId, 60_000)).toMatchObject({ claimed: true, done: true, passed: true });

    expect(await tb(A)).toEqual(await tb(B));
    expect(await counts(A)).toEqual(await counts(B));
    expect(await ExternalId.countDocuments({ tenantId: A, connectionId: pa })).toBe(total);
    expect(await JournalEntry.countDocuments({ tenantId: A, origin: "opening_balance" })).toBe(1);

    // Sign-off, then a user posting: only the reversal rollback is left (AC-MIG-10b).
    expect((await signOffRoute(post(), params(pa))).status).toBe(200);
    const [cash, capital] = await Promise.all(["Cash", "Capital"].map((name) => Account.findOne({ tenantId: A, name }).select("_id").lean()));
    const userJournal = await runFinancialTransaction((tx) =>
      createPostedJournalEntry({ tenantId: A, voucherType: "journal", origin: "manual", header: { date: new Date(), journalType: "general", ref: "After go-live" }, lineIds: [{ accountId: cash!._id, debit: 100, credit: 0 }, { accountId: capital!._id, debit: 0, credit: 100 }], createdBy: USER }, tx),
    );
    const plan = (await (await rollbackPlanRoute(post(), params(pa))).json()).data;
    expect(plan).toMatchObject({ mode: "reverse", nextStep: "reverse_journals" });
    expect(plan.dependents.map((d: { id: string }) => d.id)).toContain(String(userJournal._id));

    const journalsBefore = await JournalEntry.countDocuments({ tenantId: A });
    expect((await rollbackRoute(post({}), params(pa))).status).toBe(409); // each step is confirmed by a person
    const reversed = await (await rollbackRoute(post({ step: "reverse_journals" }), params(pa))).json();
    expect(reversed.data).toMatchObject({ mode: "reverse", finished: false });
    expect(reversed.data.result.reversals).toHaveLength(1);
    expect(await JournalEntry.countDocuments({ tenantId: A })).toBe(journalsBefore + 1); // nothing deleted
    expect(await JournalEntry.findOne({ tenantId: A, origin: "opening_balance", reversedEntryId: null }).select("isReversed").lean()).toMatchObject({ isReversed: true });
    expect(await tb(A)).toEqual({ [(await Account.findById(cash!._id).lean())!.code]: 10000, [(await Account.findById(capital!._id).lean())!.code]: -10000 });

    const archived = await (await rollbackRoute(post({ step: "archive_masters" }), params(pa))).json();
    expect(archived.data).toMatchObject({ finished: true });
    expect(await Customer.countDocuments({ tenantId: A, isActive: true })).toBe(0);
    expect(await MigrationProject.findById(pa).select("status rollback").lean()).toMatchObject({ status: "rolled_back", rollback: { mode: "reverse" } });

    // Tenant B: nothing happened after the commit, so the full rollback deletes every migrated record.
    currentSession = { user: { id: USER, role: "admin", tenantId: B } };
    expect((await (await rollbackPlanRoute(post(), params(pb))).json()).data).toMatchObject({ mode: "delete", dependents: [] });
    const deleted = await (await rollbackRoute(post({}), params(pb))).json();
    expect(deleted.data).toMatchObject({ mode: "delete", finished: true });
    expect(await counts(B)).toMatchObject({ customers: 0, vendors: 0, invoices: 0, bills: 0, journals: 0 });
    expect(await ExternalId.countDocuments({ tenantId: B })).toBe(0);
    expect(await tb(B)).toEqual({});
    expect(await mongoose.connection.db!.collection("journal_lines").countDocuments({ tenantId: B })).toBe(0);
  }, 180_000);

  it("the worker route refuses a call without the CRON_SECRET header", async () => {
    const res = await workerRoute(new Request("http://x/api/migration/v2/worker", { method: "POST" }) as never);
    expect(res.status).toBe(401);
  });
});
