/**
 * SCR-04 (PRD §61.13, EXP-AT-011): a goal gives a plan whose states come from the books; running it posts what is due once
 * and stops at the soft-close and the two-person lock. Real routes, only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let user: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { ClosePlanView } from "@/components/finance/ClosePlan";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { parseCloseGoal } from "@/lib/finance/closePlan";
import Organization from "@/models/admin/Organization";
import AiSchedule from "@/models/ai/AiSchedule";
import CloseRun from "@/models/ai/CloseRun";
import KillSwitch from "@/models/ai/KillSwitch";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PeriodClosing from "@/models/finance/PeriodClosing";
import { GET as latest, POST as close } from "@/app/api/finance/close/plan/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const [MAKER, CHECKER] = [new mongoose.Types.ObjectId().toString(), new mongoose.Types.ObjectId().toString()];
const GOAL = "Close November 2026 and tell me what moved margin";

const as = (T: string, id = MAKER, role = "finance") => (user = { id, tenantId: T, role, name: id === MAKER ? "Asha" : "Ravi", email: "u@example.test" });
const call = async (action: string, extra: Record<string, unknown> = {}) => {
  const res = await close(new NextRequest("http://localhost/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, goal: GOAL, ...extra }) }));
  return { status: res.status, json: await res.json() };
};
const step = (r: { json: any }, id: string) => r.json.plan.steps.find((s: any) => s.id === id);

async function company(tag: string) {
  const T = `t-scr4-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(["trading"]) });
  as(T);
  return T;
}
async function prepaid(T: string, status: "approved" | "draft", amount: number) {
  const [debit, credit] = [await getRoleAccount(T, "default_expense"), await getRoleAccount(T, "bank")];
  return AiSchedule.create({
    tenantId: T, scheduleType: "prepaid", sourceRef: { model: "Invoice", id: new mongoose.Types.ObjectId().toString() }, status,
    ...(status === "approved" ? { approvedBy: MAKER } : {}), startDate: new Date("2026-11-01"), endDate: new Date("2026-12-31"), frequency: "monthly",
    totalAmount: amount * 2, debitAccountId: debit._id, creditAccountId: credit._id, basis: "stated", createdByWorkflow: "test", remaining: amount * 2,
    periods: [{ periodKey: "2026-11", dueDate: new Date("2026-11-30"), amount }, { periodKey: "2026-12", dueDate: new Date("2026-12-31"), amount }], nextRunDate: new Date("2026-11-30"),
  } as any);
}

describe("SCR-04 goal", () => {
  const on = (text: string) => { const { year, month } = parseCloseGoal(text, "2026-12-24"); return `${year}-${month}`; };
  it("reads the month a person means and asks when there is none", () => {
    expect(on("Close November and tell me what moved margin")).toBe("2026-11"); // "margin" is not March
    expect(on("close march")).toBe("2026-3");
    expect(on("Close Nov 2025")).toBe("2025-11");
    expect(on("You may close October now")).toBe("2026-10");
    expect(on("close last month")).toBe("2026-11");
    expect(parseCloseGoal("close december", "2027-01-05")).toEqual({ year: 2026, month: 12 });
    expect(() => on("tell me what moved margin")).toThrow(/Which month/);
    expect(() => on("close january 2027")).toThrow(/not started/);
  });
});

describe.skipIf(!run)("SCR-04 close plan", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([JournalEntry, Account, Invoice, CloseRun, PeriodClosing].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("a preview changes nothing; a run posts the approved schedule once, up to the month end, and leaves the rest to a person", async () => {
    const T = await company("run");
    await prepaid(T, "approved", 500);
    await Invoice.create({ tenantId: T, name: "BILL/T/1", moveType: "in_invoice", state: "draft", invoiceDate: new Date("2026-11-12"), dueDate: new Date("2026-11-30"), partnerId: new mongoose.Types.ObjectId(), invoiceLines: [], amountTotal: 10, createdBy: MAKER } as any);
    const seen = await call("preview");
    expect(seen.status, JSON.stringify(seen.json)).toBe(200);
    expect(step(seen, "schedules")).toMatchObject({ state: "Waiting", result: "1 entry to post" });
    expect(await CloseRun.countDocuments({ tenantId: T })).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);

    const both = await Promise.all([call("run"), call("run")]);
    expect(both.some((r) => r.status === 200), JSON.stringify(both.map((r) => r.json))).toBe(true);
    const ran = await call("run");
    expect(ran.status, JSON.stringify(ran.json)).toBe(200);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1); // December's period is not due
    expect(step(ran, "schedules")).toMatchObject({ state: "Done", result: "1 entry posted" });
    expect(step(ran, "documents")).toMatchObject({ state: "Needs you", result: "Not posted yet: 1 bill" });
    // Never measured, so never "Done".
    expect(step(ran, "bank").state).toBe("Not checked");
    expect(step(ran, "gst").state).toBe("Not checked");
    expect(["soft_closed", "closed", "locked"]).not.toContain((await CloseRun.findOne({ tenantId: T }).lean<any>()).status);

    const reopened = await (await latest(new NextRequest("http://localhost/x"))).json();
    expect(reopened.plan.goal).toMatchObject({ text: GOAL, askedBy: "Asha" });
    as(await company("empty"));
    expect((await (await latest(new NextRequest("http://localhost/x"))).json()).plan).toBeNull();
  }, 90_000);

  it("people close it: the lock waits for the soft-close and a second person; the person who asked can't approve", async () => {
    const T = await company("lock");
    const [bank, income, cost] = [await getRoleAccount(T, "bank"), await Account.findOne({ tenantId: T, accountClass: "revenue", isPosting: { $ne: false }, isActive: { $ne: false } }), await Account.findOne({ tenantId: T, accountClass: "material_cost", isPosting: { $ne: false }, isActive: { $ne: false } })];
    const sale = async (day: string, amount: number, spent: number) => createPostedJournalEntry({
      tenantId: T, header: { journalType: "general", date: new Date(day), ref: day }, createdBy: MAKER, origin: "manual", voucherType: "journal",
      lineIds: [{ accountId: bank._id, label: "x", debit: amount - spent, credit: 0 }, { accountId: cost!._id, label: "x", debit: spent, credit: 0 }, { accountId: income!._id, label: "x", debit: 0, credit: amount }],
    } as any);
    await sale("2026-10-10", 1000, 500);
    await sale("2026-11-10", 1000, 600);
    expect((await call("request_lock")).status).toBe(409);
    const ran = await call("run");
    expect(ran.status, JSON.stringify(ran.json)).toBe(200);
    expect(step(ran, "margin").result).toContain("Gross margin 40%, down 10 points from October");
    expect(step(ran, "soft_close"), JSON.stringify(ran.json.plan)).toMatchObject({ state: "Needs you", action: "soft_close" });
    expect(step(ran, "lock").state).toBe("Waiting");

    expect((await call("soft_close")).status).toBe(200);
    const asked = await call("request_lock");
    expect(asked.status, JSON.stringify(asked.json)).toBe(200);
    expect(step(asked, "lock")).toMatchObject({ state: "Waiting" });
    const requestId = asked.json.plan.lockRequestId;
    expect((await call("decide_lock", { requestId, decision: "approve" })).status).toBe(403);
    as(T, CHECKER);
    expect(step(await call("preview"), "lock")).toMatchObject({ state: "Needs you", action: "decide_lock" });
    const locked = await call("decide_lock", { requestId, decision: "approve" });
    expect(locked.status, JSON.stringify(locked.json)).toBe(200);
    expect(step(locked, "lock").state).toBe("Done");
    expect(await PeriodClosing.findOne({ tenantId: T }).lean()).toMatchObject({ status: "locked", month: 11 });
    expect((await call("run")).status).toBe(409);
  }, 90_000);

  it("an unapproved schedule is never posted, a paused company refuses, and other roles are refused", async () => {
    const T = await company("guard");
    await prepaid(T, "draft", 700);
    const ran = await call("run");
    expect(step(ran, "schedules")).toMatchObject({ state: "Needs you", result: "1 entry on schedules nobody approved" });
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
    await KillSwitch.collection.insertOne({ tenantId: T, scope: "tenant", targetKey: "*", active: true, reason: "off" } as any);
    expect((await call("run")).json).toMatchObject({ code: "PAUSED" });
    expect((await call("explode")).status).toBe(400);
    as(T, MAKER, "hr");
    expect((await call("run")).status).toBe(403);
  }, 90_000);
});

describe("SCR-04 screen", () => {
  const plan: any = {
    period: "2026-11", label: "November 2026", goal: { text: GOAL, askedBy: "Asha", askedAt: "2026-12-01T04:42:00.000Z" }, started: true, lockRequestId: "r1",
    steps: [
      { id: "bank", title: "Finish bank reconciliation", by: "Bank", state: "Not checked", result: "No bank statement covers this month" },
      { id: "soft_close", title: "Soft-close November", by: "You", state: "Needs you", result: "Every hard check passed", action: "soft_close" },
    ],
    soFar: { entriesPosted: null, bankLinesMatched: 0 },
  };
  it("shows the goal, each state and only the decision that is this person's, with no internal codes", () => {
    const html = renderToStaticMarkup(createElement(ClosePlanView, { plan, busy: false, onRun: () => {}, onDecide: () => {} }));
    for (const s of [GOAL, "by Asha", "0 of 2 steps done", "1 waiting for you", ">Soft-close<", "Not checked"]) expect(html).toContain(s);
    expect(html).not.toContain("Approve the lock");
    expect(html).not.toMatch(/\b(?:SCR|EXP|PRA|AI|AGT|INV|JRN)-\d/);
  });
});
