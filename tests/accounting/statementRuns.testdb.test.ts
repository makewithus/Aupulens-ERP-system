/** §62.5 statement_runs (D17(4)(5)(6)): DRAFT on demand, S3-V-001/002/005, lineage + trace, identical regeneration, FINAL by a person. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import { getSourceView } from "@/lib/accounting/statements/drill";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import MappingVersion from "@/models/finance/MappingVersion";
import StatementRun from "@/models/finance/StatementRun";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { decideMappingVersion, proposeMappingChange } from "@/lib/accounting/statements/mappingVersions";
import { approveRunNote, finalizeStatementRun, generateStatementRun, traceStatementLine } from "@/lib/accounting/statements/statementRuns";
import { POST as generatePOST } from "@/app/api/v1/statement-runs/route";
import { POST as finalizePOST } from "@/app/api/v1/statement-runs/[id]/finalize/route";
import { GET as traceGET } from "@/app/api/v1/statement-runs/[id]/lines/[lineId]/trace/route";
import { POST as approvePOST } from "@/app/api/v1/statement-runs/[id]/notes/[noteId]/approve/route";
import { listNoteTemplates } from "@/lib/accounting/statements/templates";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TENANTS = ["t-s3-runs-flag", "t-s3-runs-legacy"];
const T_PY = "t-s3-runs-py";
const T_X = "t-s3-runs-unmapped";
const A = new mongoose.Types.ObjectId().toString();
const B = new mongoose.Types.ObjectId().toString();
const PERIOD = { from: "2026-04-01", to: "2026-09-30" };

const json = (body: unknown) => new Request("http://t/x", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) as never;
const line = (r: any, id: string) => r.statements.flatMap((s: any) => s.lines).find((l: any) => l.lineId === id);
const v = (r: any, id: string) => r.validations.find((x: any) => x.id === id)?.status;

async function clean() {
  const q = { tenantId: { $in: [...TENANTS, T_PY, T_X] } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountingSettings.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), Invoice.deleteMany(q),
    JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), MappingVersion.deleteMany(q), StatementRun.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: [...TENANTS, T_PY, T_X] } }),
  ]);
}

async function seed(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: A, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: A, rows: inStartingChart(["trading"]) });
  const id = async (c: string) => String((await Account.findOne({ tenantId: T, accountClass: c }).lean<any>())._id);
  const a = { bank: await id("bank"), borrowing: await id("borrowing"), revenue: await id("revenue"), expense: await id("other_expense") };
  const post = (date: string, dr: string, cr: string, amount: number) => createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: A,
    header: { journalType: "general", date: new Date(date) },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
  } as any, null, { emitEvent: false });
  await post("2026-04-10T06:00:00Z", a.bank, a.borrowing, 25_000);
  await post("2026-05-10T06:00:00Z", a.bank, a.revenue, 1_000.5);
  await post("2026-06-10T06:00:00Z", a.expense, a.bank, 333.33);
  return { ...a, post };
}

describe.skipIf(!run)("statement_runs", () => {
  const fixtures: Record<string, Awaited<ReturnType<typeof seed>>> = {};

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([StatementRun.init(), MappingVersion.init()]);
    await clean();
    fixtures[TENANTS[0]] = await seed(TENANTS[0], true);
    fixtures[TENANTS[1]] = await seed(TENANTS[1], false);
  }, 180_000);

  afterAll(clean);

  it.each(TENANTS)("%s: Division II run fills the template, passes S3-V-001/002/005 and matches the ACC-12 engine", async (T) => {
    const r = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    expect(r).toMatchObject({ status: "DRAFT", unit: "lakhs", mappingVersion: 0, packId: "IN", statutory: true, templates: [{ templateId: "IN-S3-DIV2-BS", version: 2 }, { templateId: "IN-S3-DIV2-PL", version: 2 }, { templateId: "IN-S3-DIV2-CF", version: 1 }, { templateId: "IN-S3-DIV2-SOCE", version: 1 }, { templateId: "IN-S3-NOTES", version: 1 }] });
    expect(["S3-V-001", "S3-V-002", "S3-V-004", "S3-V-005"].map((id) => v(r, id))).toEqual(["pass", "pass", "pass", "pass"]);
    // Cash flow from the journals: loan received in financing, the trading result in operating.
    expect(["CF.A.0", "CF.A.N", "CF.C.1", "CF.D", "CF.E", "CF.F"].map((id) => line(r, id).amountMinor)).toEqual([66_717, 66_717, 2_500_000, 2_566_717, 0, 2_566_717]);
    const soce = r.statements.find((x: any) => x.statement === "SOCE")!;
    expect(soce.lines.find((x: any) => x.lineId === "SOCE.9")).toMatchObject({ amountMinor: 66_717, cells: { SC: 0, RE: 66_717, OCI: 0, OR: 0 } });
    expect(line(r, "PL.XVI")).toMatchObject({ amountMinor: null, presented: null }); // no share count given
    expect(line(r, "BS.A.T").amountMinor).toBe(2_566_717);
    expect(line(r, "BS.EL.T").amountMinor).toBe(2_566_717);
    expect(line(r, "BS.L1.a").amountMinor).toBe(2_500_000);
    expect(line(r, "BS.E1.b").amountMinor).toBe(66_717);
    expect(line(r, "PL.XIII").amountMinor).toBe(66_717);
    expect(line(r, "BS.A.T").presented).toBe(0.26);
    expect(line(r, "BS.EL.T").presented).toBe(0.26);

    const acc12 = await buildStatement({ tenantId: T, type: "bs", from: PERIOD.from, to: PERIOD.to });
    expect(acc12.rows.find((x) => x.id === "bs.total_assets")!.cells[0].amountMinor).toBe(line(r, "BS.A.T").amountMinor);

    const again = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, userId: B });
    expect(again.valuesHash).toBe(r.valuesHash); // same snapshot, identical output
    expect(again.statements).toEqual(r.statements);
  });

  it("AC-STM-02 on the ledger: Division I totals equal Division II", async () => {
    const T = TENANTS[0];
    const d1 = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV1", ...PERIOD, unit: "rupees", userId: A });
    expect(d1).toMatchObject({ statutory: false, accountingStandard: "IND_AS" });
    expect(line(d1, "BS1.A.T").amountMinor).toBe(2_566_717);
    expect(line(d1, "BS1.EL.T").amountMinor).toBe(2_566_717);
    expect(line(d1, "BS1.A.T").presented).toBe(25_667);
    expect(v(d1, "S3-V-002")).toBe("pass");
  });

  it("an approved mapping version is used by later runs", async () => {
    const T = TENANTS[0];
    const { borrowing } = fixtures[T];
    const { version } = await proposeMappingChange({ tenantId: T, layoutId: "IN-S3-DIV2", changes: [{ accountId: borrowing, lineId: "BS.L2.a" }], reason: "Due within a year", effectiveFrom: "2026-04-01", userId: A });
    await decideMappingVersion({ tenantId: T, layoutId: "IN-S3-DIV2", version: version.version, userId: B, decision: "approved" });
    const r = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    expect(r.mappingVersion).toBe(version.version);
    expect(line(r, "BS.L1.a").amountMinor).toBe(0);
    expect(line(r, "BS.L2.a").amountMinor).toBe(2_500_000);
    expect(v(r, "S3-V-002")).toBe("pass");
  });

  it("trace returns accounts for a leaf and operands for a total", async () => {
    const T = TENANTS[1];
    const r = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    const leaf = await traceStatementLine(T, String(r._id), "BS.A2.b3");
    expect(leaf.accounts.reduce((s: number, x: any) => s + x.amountMinor, 0)).toBe(leaf.line.amountMinor);
    expect(leaf.accounts.find((x: any) => x.amountMinor !== 0).ledgerUrl).toMatch(/^\/api\/finance\/accounting\/accounts\/[a-f0-9]{24}\/ledger\?to=2026-09-30$/);
    const total = await traceStatementLine(T, String(r._id), "PL.V");
    expect(total.operands.map((o: any) => [o.lineId, o.sign])).toEqual([["PL.III", 1], ["PL.IV.T", -1]]);
    await expect(traceStatementLine(T, String(r._id), "NOPE")).rejects.toMatchObject({ code: "LINE_NOT_FOUND" });
  });

  it("FINAL only by a person through the route, on an unchanged ledger, once", async () => {
    const T = TENANTS[1];
    vi.mocked(auth).mockResolvedValue({ user: { id: A, tenantId: T, role: "sales" } } as never);
    expect((await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD }))).status).toBe(403);
    vi.mocked(auth).mockResolvedValue({ user: { id: A, tenantId: T, role: "finance" } } as never);
    expect((await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD, unit: "millions" }))).status).toBe(400);
    // Notes (S3-V-010/015): without the person-given texts and answers, notes cannot be approved and FINAL is blocked.
    const bare = (await (await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD }))).json()).data;
    await expect(approveRunNote({ tenantId: T, runId: String(bare._id), noteId: "N01", userId: A })).rejects.toMatchObject({ code: "NOTE_NEEDS_INPUT" });
    await expect(finalizeStatementRun({ tenantId: T, runId: String(bare._id), userId: A })).rejects.toMatchObject({ code: "VALIDATION_BLOCKS_FINAL" });
    const tpl = listNoteTemplates()[0];
    const noteFacts = {
      disclosures: Object.fromEntries(tpl.notes.filter((n) => n.id !== "N14").map((n) => [n.id, `Nil (${n.title}).`])),
      questionnaire: Object.fromEntries(tpl.questionnaire.map((q) => [q.id, "Not applicable"])),
    };
    expect((await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD, facts: { questionnaire: { nope: "x" } } }))).status).toBe(400);

    // A run that would otherwise finalise is refused once the ledger changes after it was generated.
    const stale = (await (await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD, facts: noteFacts }))).json()).data;
    for (const n of stale.notes.filter((x: any) => x.applicable)) await approveRunNote({ tenantId: T, runId: String(stale._id), noteId: n.noteId, userId: A });
    await fixtures[T].post("2026-07-01T06:00:00Z", fixtures[T].expense, fixtures[T].bank, 10);
    await expect(finalizeStatementRun({ tenantId: T, runId: String(stale._id), userId: A })).rejects.toMatchObject({ code: "STALE_RUN" });

    const res = await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD, facts: noteFacts }));
    expect(res.status).toBe(201);
    const created = (await res.json()).data;
    const id = String(created._id);
    const ctx = { params: Promise.resolve({ id }) };
    expect(created.validations.find((x: any) => x.id === "S3-V-010").status).toBe("pass");
    const applicable = created.notes.filter((n: any) => n.applicable).map((n: any) => n.noteId);
    expect(applicable).toEqual(expect.arrayContaining(["N01", "N06", "N13", "N18", "N19"]));
    expect(applicable).not.toContain("N14");
    await expect(finalizeStatementRun({ tenantId: T, runId: id, userId: A })).rejects.toMatchObject({ code: "VALIDATION_BLOCKS_FINAL" });
    for (const noteId of applicable) expect((await approvePOST(json({}), { params: Promise.resolve({ id, noteId }) })).status).toBe(200);
    expect((await approvePOST(json({}), { params: Promise.resolve({ id, noteId: "N14" }) })).status).toBe(404);
    expect((await StatementRun.findById(id).lean<any>()).validations.find((x: any) => x.id === "S3-V-015").status).toBe("pass");
    const fin = await finalizePOST(json({}), ctx);
    expect(fin.status).toBe(200);
    expect((await fin.json()).data).toMatchObject({ status: "FINAL", finalizedBy: A });
    expect((await finalizePOST(json({}), ctx)).status).toBe(409);
    expect((await traceGET(json({}), { params: Promise.resolve({ id, lineId: "BS.A.T" }) })).status).toBe(200);
    expect((await traceGET(json({}), { params: Promise.resolve({ id: "x", lineId: "BS.A.T" }) })).status).toBe(404);
  });

  it("AC-COA-AD-03 on the ledger: a vendor's debit balance shows under other current assets; maturity facts; COA-AD-V04 blocks FINAL until explained", async () => {
    const T = TENANTS[0];
    const f = fixtures[T];
    const find = async (classes: string[]) => String((await Account.findOne({ tenantId: T, accountClass: { $in: classes } }).sort({ code: 1 }).lean<any>())._id);
    const ap = await find(["trade_payable"]);
    const asset = await find(["prepaid", "tax_input", "advance_to_supplier", "other_receivable"]);
    const v1 = new mongoose.Types.ObjectId().toString();
    const v2 = new mongoose.Types.ObjectId().toString();
    const postLines = (date: string, lines: any[]) => createPostedJournalEntry({ tenantId: T, origin: "manual", voucherType: "journal", createdBy: A, header: { journalType: "general", date: new Date(date) }, lineIds: lines } as any, null, { emitEvent: false });
    await postLines("2026-08-01T06:00:00Z", [{ accountId: f.expense, debit: 1_000, credit: 0 }, { accountId: ap, debit: 0, credit: 1_000, partnerId: v1 }]);
    await postLines("2026-08-02T06:00:00Z", [{ accountId: ap, debit: 300, credit: 0, partnerId: v2 }, { accountId: f.bank, debit: 0, credit: 300 }]);

    const r = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, facts: { currentPortions: { [f.borrowing]: 5_000_00 } }, userId: A });
    expect(line(r, "BS.L2.c2").amountMinor).toBe(1_000_00);
    expect(line(r, "BS.A2.d").accounts.find((a: any) => a.reclass)).toMatchObject({ accountId: ap, amountMinor: 300_00, partyIds: [v2] });
    // The borrowing sits on the current leaf by the approved mapping version; the facts move the non-current part back.
    expect([line(r, "BS.L1.a").amountMinor, line(r, "BS.L2.a").amountMinor]).toEqual([2_000_000, 500_000]);
    expect([v(r, "S3-V-002"), v(r, "COA-AD-V04"), v(r, "MATURITY-SPLIT")]).toEqual(["pass", "pass", undefined]);
    expect(r.facts).toEqual({ currentPortions: { [f.borrowing]: 5_000_00 } });

    vi.mocked(auth).mockResolvedValue({ user: { id: A, tenantId: T, role: "finance" } } as never);
    expect((await generatePOST(json({ layoutId: "IN-S3-DIV2", ...PERIOD, facts: { currentPortions: { [f.borrowing]: -1 } } }))).status).toBe(400);

    await postLines("2026-08-03T06:00:00Z", [{ accountId: f.expense, debit: 10, credit: 0 }, { accountId: asset, debit: 0, credit: 10 }]);
    const flagged = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    expect(flagged.validations.find((x) => x.id === "COA-AD-V04")).toMatchObject({ status: "warn", blocksFinal: true, accountIds: [asset] });
    await expect(finalizeStatementRun({ tenantId: T, runId: String(flagged._id), userId: A })).rejects.toMatchObject({ code: "VALIDATION_BLOCKS_FINAL" });
    const explained = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", ...PERIOD, facts: { explanations: { [asset]: "Refund due from vendor, booked in error; reversal in April" } }, userId: A });
    expect(v(explained, "COA-AD-V04")).toBe("pass");
  });

  it("AC-GT-D-03: one unmapped account with 9.40 makes the run FAILED and finalise is refused", async () => {
    const f = await seed(T_X, false);
    const { insertedId } = await Account.collection.insertOne({ tenantId: T_X, code: "000017", accountCode: "000017", name: "Qzx", accountName: "Qzx", status: "active", isActive: true });
    await f.post("2026-07-05T06:00:00Z", String(insertedId), f.bank, 9.4);
    const r = await generateStatementRun({ tenantId: T_X, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    expect(r.validations.find((x) => x.id === "S3-V-001")).toMatchObject({ status: "fail", accountIds: [String(insertedId)] });
    expect(line(r, "BS.X").amountMinor).toBe(940);
    expect(r.status).toBe("FAILED");
    await expect(finalizeStatementRun({ tenantId: T_X, runId: String(r._id), userId: A })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("AC-GT-D-04: Trade payables traces to the AP open items at the period end and their source bills", async () => {
    const ap = String((await Account.findOne({ tenantId: T_X, accountClass: "trade_payable" }).lean<any>())._id);
    const exp = String((await Account.findOne({ tenantId: T_X, accountClass: "other_expense" }).lean<any>())._id);
    const bank = String((await Account.findOne({ tenantId: T_X, accountClass: "bank" }).lean<any>())._id);
    const vendor = new mongoose.Types.ObjectId();
    const { insertedId: bill } = await Invoice.collection.insertOne({ tenantId: T_X, name: "BILL/0001", moveType: "in_invoice", state: "posted", amountTotal: 700, invoiceDate: new Date("2026-08-05T06:00:00Z") });
    const postLines = (date: string, origin: string, lines: any[]) => createPostedJournalEntry({ tenantId: T_X, origin, voucherType: "journal", createdBy: A, header: { journalType: "general", date: new Date(date) }, lineIds: lines } as any, null, { emitEvent: false });
    await postLines("2026-08-05T06:00:00Z", "purchase", [{ accountId: exp, debit: 700, credit: 0 }, { accountId: ap, debit: 0, credit: 700, partnerId: vendor, sourceId: bill }]);
    await postLines("2026-08-06T06:00:00Z", "manual", [{ accountId: exp, debit: 200, credit: 0 }, { accountId: ap, debit: 0, credit: 200, partnerId: vendor }]);
    await postLines("2026-09-01T06:00:00Z", "manual", [{ accountId: ap, debit: 650, credit: 0, partnerId: vendor }, { accountId: bank, debit: 0, credit: 650 }]);
    await postLines("2026-10-02T06:00:00Z", "manual", [{ accountId: ap, debit: 250, credit: 0, partnerId: vendor }, { accountId: bank, debit: 0, credit: 250 }]);

    const r = await generateStatementRun({ tenantId: T_X, layoutId: "IN-S3-DIV2", ...PERIOD, userId: A });
    const t: any = await traceStatementLine(T_X, String(r._id), "BS.L2.c2");
    // FIFO at 30 Sep: the payment of 650 settles the bill's 700 first, so 50 of the bill and the 200 stay open; October is after the period.
    expect(t.openItems.map((i: any) => [i.date, i.openMinor])).toEqual([["2026-08-05", -5_000], ["2026-08-06", -20_000]]);
    expect(t.openItems.reduce((s: number, i: any) => s + i.openMinor, 0)).toBe(-t.line.amountMinor);
    expect(t.openItems[0].sourceUrl).toBe(`/api/finance/sources/purchase/${bill}`);
    expect(t.openItems[1].journalUrl).toMatch(/^\/api\/finance\/journals\/[a-f0-9]{24}$/);
    expect(await getSourceView(T_X, "purchase", String(bill))).toMatchObject({ sourceType: "invoice", number: "BILL/0001" });
  });

  it("§62.1.7 comparatives: previous year under the run's mapping, with a reclassification note", async () => {
    const f = await seed(T_PY, true);
    await f.post("2025-06-10T06:00:00Z", f.bank, f.borrowing, 1_000);
    const { version } = await proposeMappingChange({ tenantId: T_PY, layoutId: "IN-S3-DIV2", changes: [{ accountId: f.borrowing, lineId: "BS.L2.a" }], reason: "Repayable on demand", effectiveFrom: "2026-04-01", userId: A });
    await decideMappingVersion({ tenantId: T_PY, layoutId: "IN-S3-DIV2", version: version.version, userId: B, decision: "approved" });
    const r = await generateStatementRun({ tenantId: T_PY, layoutId: "IN-S3-DIV2", ...PERIOD, unit: "rupees", facts: { weightedAverageShares: 1_000 }, userId: A });
    expect(r.comparative).toMatchObject({ period: { from: "2025-04-01", to: "2025-09-30" }, mappingVersionAtPeriodEnd: 0 });
    expect(r.comparative.reclassificationNote).toEqual({
      fromMappingVersion: 0, toMappingVersion: version.version,
      lines: [
        { templateId: "IN-S3-DIV2-BS", lineId: "BS.L1.a", label: expect.any(String), asReportedMinor: 100_000, reclassifiedMinor: 0 },
        { templateId: "IN-S3-DIV2-BS", lineId: "BS.L1.T", label: expect.any(String), asReportedMinor: 100_000, reclassifiedMinor: 0 },
        { templateId: "IN-S3-DIV2-BS", lineId: "BS.L2.a", label: expect.any(String), asReportedMinor: 0, reclassifiedMinor: 100_000 },
        { templateId: "IN-S3-DIV2-BS", lineId: "BS.L2.T", label: expect.any(String), asReportedMinor: 0, reclassifiedMinor: 100_000 },
      ],
    });
    // Current year: the whole loan on the current side (no current portion given for it this year).
    expect([line(r, "BS.L2.a").amountMinor, line(r, "BS.L2.a").previous]).toEqual([2_600_000, { amountMinor: 100_000, presented: 1_000 }]);
    expect(line(r, "BS.L1.a").previous).toEqual({ amountMinor: 0, presented: 0 });
    expect(line(r, "CF.C.1").previous).toEqual({ amountMinor: 100_000, presented: 1_000 });
    expect(line(r, "CF.F").previous).toEqual({ amountMinor: 100_000, presented: 1_000 });
    expect(line(r, "PL.XVI")).toMatchObject({ amountMinor: 67, presented: 0.67, previous: { amountMinor: null, presented: null } }); // 667.17 / 1,000 shares
    expect(r.statements.find((x: any) => x.statement === "SOCE")!.lines.find((x: any) => x.lineId === "SOCE.9").previous).toMatchObject({ amountMinor: 0 });
  });
});
