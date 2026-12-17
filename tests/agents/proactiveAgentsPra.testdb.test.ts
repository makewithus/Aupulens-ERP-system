import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import BankStatement from "@/models/finance/BankStatement";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import AiAnomaly from "@/models/ai/AiAnomaly";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AgentSchedule from "@/models/ai/AgentSchedule";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { computeNextRunAt, dispatchDueAgentSchedules, seedDefaultAgentSchedules } from "@/lib/agents/proactive/schedules";
import { generateIndiaComplianceCalendar } from "@/lib/agents/proactive/complianceCalendar";
import {
  advanceCloseRunState,
  closeHorizonStart,
  ensureCloseRun,
  isCloseHorizonReached,
  orchestrateCloseRun,
} from "@/lib/agents/proactive/closeOrchestrator";
import { reviewDetectorFinding, runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import { flipKillSwitch, isKilled } from "@/lib/agents/proactive/killSwitches";
import { createAgentTask, approveAgentTaskPlan, resumeAgentTask, stepAgentTask } from "@/lib/agents/taskExecutor";
import { runE5ProactiveSimulation } from "@/lib/agents/proactive/e5Simulation";
import { runAstraCapabilityAndEvalReport } from "@/lib/agents/proactive/astraEval";
import { financeToday } from "@/lib/accounting/financeToday";
import { GET as proactiveGet, POST as proactivePost } from "@/app/api/finance/proactive/route";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe("PRA-10 GPT-6.2 Astra evaluation & residency gate (pure)", () => {
  it("blocks India production adoption while evaluating anonymised E1-E3 switch gate offline", () => {
    const report = runAstraCapabilityAndEvalReport();
    expect(report.candidate.model).toBe("gpt-6.2-astra");
    expect(report.switchGate.allPassed).toBe(true);
    expect(report.residencyByPack.IN.allowed).toBe(false);
    expect(report.residencyByPack.US.allowed).toBe(true);
    expect(report.capabilityProbe.anonymisedParsePassRate).toBe(1);
  });
});

describe.skipIf(!runDb)("§70.8 Proactive Agents Suite PRA-01..09 (27183 replica set)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("PRA-01: runs timezone-aware agent_schedules, retries once on miss, alerts after second failure, and skips when killed", async () => {
    const oid = newOid();
    const T = String(oid);
    await Organization.create({
      _id: oid,
      name: "TZ Tenant",
      subdomain: `tz-${T.slice(-6)}`,
      ownerUserId: newOid(),
      settings: { timezone: "Asia/Kolkata" },
    });

    const schedules = await seedDefaultAgentSchedules(T, new Date("2026-12-10T00:00:00Z"));
    expect(schedules.length).toBeGreaterThanOrEqual(5);
    expect(schedules.every((s) => s.timezone === "Asia/Kolkata")).toBe(true);

    // Next UTC timestamp for 06:00 IST must be 00:30 UTC
    const nextIst6 = computeNextRunAt("0 6 * * *", "Asia/Kolkata", new Date("2026-12-10T00:10:00Z"));
    expect(nextIst6.toISOString()).toBe("2026-12-10T00:30:00.000Z");

    // Isolate single job for deterministic retry-once -> alert check
    await AgentSchedule.updateMany({ tenantId: T, jobKey: { $ne: "detectors-hourly" } }, { $set: { enabled: false } });
    await AgentSchedule.updateOne({ tenantId: T, jobKey: "detectors-hourly" }, { $set: { nextRunAt: new Date("2026-12-10T01:00:00Z") } });
    let attempts = 0;
    const r1 = await dispatchDueAgentSchedules({
      tenantId: T,
      asOf: new Date("2026-12-10T01:05:00Z"),
      executor: async () => {
        attempts += 1;
        throw new Error("Simulated worker hiccup");
      },
    });
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(r1.retried).toBe(1);
    expect(r1.alerted).toBe(0);

    // Second failure raises Today alert + marks error
    const r2 = await dispatchDueAgentSchedules({
      tenantId: T,
      asOf: new Date("2026-12-10T01:06:00Z"),
      executor: async () => {
        throw new Error("Still unreachable");
      },
    });
    expect(r2.alerted).toBe(1);
    const missAttn = await AiAttentionItem.findOne({ tenantId: T, dedupeKey: "books-health:schedule-missed:detectors-hourly" }).lean();
    expect(missAttn?.severity).toBe("critical");

    // Kill switch skips due schedule and logs audit entry
    await AgentSchedule.updateOne({ tenantId: T, jobKey: "books-health-hourly" }, { $set: { enabled: true, nextRunAt: new Date("2026-12-10T01:00:00Z") } });
    await flipKillSwitch({
      tenantId: T,
      scope: "agent",
      targetKey: "books-health",
      active: true,
      reason: "Test maintenance",
      actor: { kind: "user", id: String(newOid()), role: "admin" },
    });
    const r3 = await dispatchDueAgentSchedules({ tenantId: T, asOf: new Date("2026-12-10T01:10:00Z") });
    expect(r3.skippedKillSwitch).toBeGreaterThanOrEqual(1);
  });

  it("PRA-02 & DET-12: India compliance_calendar handles Sunday/holiday roll-forward and raises 3 days before due date", async () => {
    const T = `t-pra02-${newOid().toString()}`;
    // 2026-12-07 Mon, 2026-12-20 is Sunday -> GSTR-3B (Nov) must roll forward to Mon 2026-12-21
    const entries = await generateIndiaComplianceCalendar(T, new Date("2026-11-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"));
    const novGstr3b = entries.find((e) => e.obligationKey === "GSTR_3B" && e.periodKey === "2026-11");
    expect(novGstr3b).toBeTruthy();
    expect(novGstr3b!.holidayAdjusted).toBe(true);
    expect(novGstr3b!.dueDate.toISOString().slice(0, 10)).toBe("2026-12-21");

    // DET-12 raises on Dec 18 (3 days before Dec 21)
    const sweep = await runProactiveDetectors(T, { asOf: new Date("2026-12-18T10:00:00Z"), only: ["DET-12"] });
    expect(sweep.findings.some((f) => f.suppressionKey === "det12:GSTR_3B:2026-11")).toBe(true);
  });

  it("PRA-03, AC-PRA-01, AC-PRA-02 & GT-PRA-01: creates close_run on D-3, blocks ready_for_review on unmatched bank line, clears on match, blocks agent close", async () => {
    const T = `t-pra03-${newOid().toString()}`;
    const adminId = String(newOid());
    const cfoId = String(newOid());
    const [bankAcct, expAcct, capAcct] = await Account.create([
      { tenantId: T, code: "110100", name: "HDFC Close", accountClass: "bank" },
      { tenantId: T, code: "610100", name: "Rent Close", accountClass: "other_expense" },
      { tenantId: T, code: "310100", name: "Share Capital Close", accountClass: "share_capital" },
    ]);

    // Dec 2026 ends Thu Dec 31 -> 3 business days prior is Mon Dec 28
    expect(isCloseHorizonReached(2026, 12, new Date("2026-12-28T10:00:00Z"))).toBe(true);
    expect(closeHorizonStart(2026, 12).toISOString().slice(0, 10)).toBe("2026-12-28");

    const initRun = await ensureCloseRun(T, 2026, 12, { defaultOwnerId: adminId });
    expect(initRun.status).toBe("open");
    expect(initRun.tasks.length).toBeGreaterThanOrEqual(9);

    const openJe = await createPostedJournalEntry({
      tenantId: T,
      origin: "opening_balance",
      voucherType: "journal",
      header: { journalType: "bank", date: new Date("2026-12-01T10:00:00Z"), ref: "Opening bank funding" },
      lineIds: [
        { accountId: bankAcct._id, label: "Bank", debit: 50_000, credit: 0 },
        { accountId: capAcct._id, label: "Capital", debit: 0, credit: 50_000 },
      ],
      createdBy: adminId,
    });
    const je = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      header: { journalType: "bank", date: new Date("2026-12-15T10:00:00Z"), ref: "Rent payment" },
      lineIds: [
        { accountId: expAcct._id, label: "Rent", debit: 10_000, credit: 0 },
        { accountId: bankAcct._id, label: "Bank", debit: 0, credit: 10_000 },
      ],
      createdBy: adminId,
    });
    await JournalEntry.updateOne({ _id: openJe._id, "lineIds.accountId": bankAcct._id }, { $set: { "lineIds.$.reconciled": true } });

    const st = await BankStatement.create({
      tenantId: T,
      header: { name: "Dec Close Bank", journalId: bankAcct._id, date: new Date("2026-12-15T10:00:00Z"), balance_start: 50_000, balance_end_real: 40_000 },
      lineIds: [{ date: new Date("2026-12-15T10:00:00Z"), payment_ref: "Rent NEFT", amount: -10_000, isReconciled: false }],
      status: DOCUMENT_STATUS.POSTED,
    });

    // GT-PRA-01: Planted unreconciled bank line holds close_run in preparing
    const blockedRes = await orchestrateCloseRun(T, 2026, 12, { asOf: new Date("2027-01-06T10:00:00Z"), defaultOwnerId: adminId });
    expect(blockedRes.closeRun.status).toBe("preparing");
    expect(blockedRes.closeRun.blockers.some((b) => b.code === "UNRECONCILED_BANK_LINE")).toBe(true);

    // Mark line & journal reconciled -> D+4 reaches ready_for_review
    st.lineIds[0].isReconciled = true;
    await st.save();
    await JournalEntry.updateOne({ _id: je._id, "lineIds.accountId": bankAcct._id }, { $set: { "lineIds.$.reconciled": true } });

    const readyRes = await orchestrateCloseRun(T, 2026, 12, { asOf: new Date("2027-01-06T10:00:00Z"), defaultOwnerId: adminId });
    expect(readyRes.closeRun.blockers).toEqual([]);
    expect(readyRes.closeRun.status).toBe("ready_for_review");

    // AC-PRA-02: Agent cannot move to soft_closed / closed / locked
    await expect(
      advanceCloseRunState({ tenantId: T, fiscalYear: 2026, month: 12, targetState: "soft_closed", actor: { kind: "agent", id: "close-manager" } }),
    ).rejects.toMatchObject({ code: "CLOSE_HUMAN_REQUIRED" });

    // Human soft-close -> close -> two-person lock
    await advanceCloseRunState({ tenantId: T, fiscalYear: 2026, month: 12, targetState: "soft_closed", actor: { kind: "user", id: adminId, role: "admin" } });
    await advanceCloseRunState({ tenantId: T, fiscalYear: 2026, month: 12, targetState: "closed", actor: { kind: "user", id: adminId, role: "admin" } });
    // Single-person lock must be refused
    await expect(
      advanceCloseRunState({ tenantId: T, fiscalYear: 2026, month: 12, targetState: "locked", actor: { kind: "user", id: adminId, role: "admin" } }),
    ).rejects.toMatchObject({ code: "TWO_PERSON_LOCK_REQUIRED" });

    const lockedRun = await advanceCloseRunState({
      tenantId: T,
      fiscalYear: 2026,
      month: 12,
      targetState: "locked",
      actor: { kind: "user", id: adminId, role: "admin" },
      secondaryActor: { kind: "user", id: cfoId, role: "admin" },
    });
    expect(lockedRun.status).toBe("locked");
  });

  it("PRA-05 & GT-PRA-06: March year-end drafts Ind AS estimate proposals only and posts profit to Retained Earnings on lock", async () => {
    const T = `t-pra05-${newOid().toString()}`;
    const adminId = String(newOid());
    const cfoId = String(newOid());
    const [bankAcct, revAcct, reAcct] = await Account.create([
      { tenantId: T, code: "110200", name: "Bank YE", accountClass: "bank" },
      { tenantId: T, code: "410200", name: "Revenue YE", accountClass: "revenue" },
      { tenantId: T, code: "320200", name: "Retained Earnings YE", accountClass: "retained_earnings" },
    ]);
    await AccountRole.create({ tenantId: T, role: "retained_earnings", accountId: reAcct._id, source: "manual", updatedBy: newOid() });
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      header: { journalType: "general", date: new Date("2026-03-15T10:00:00Z"), ref: "FY25-26 revenue" },
      lineIds: [
        { accountId: bankAcct._id, label: "Receipt", debit: 25_000, credit: 0 },
        { accountId: revAcct._id, label: "Revenue", debit: 0, credit: 25_000 },
      ],
      createdBy: adminId,
    });

    const yeRun = await orchestrateCloseRun(T, 2026, 3, { asOf: new Date("2026-04-06T10:00:00Z"), defaultOwnerId: adminId });
    expect(yeRun.closeRun.isYearEnd).toBe(true);
    expect(yeRun.yearEndProposalsCreated).toEqual(
      expect.arrayContaining(["ye-indas19-gratuity", "ye-indas109-ecl", "ye-indas12-tax"]),
    );
    // Estimate proposals were staged, never auto-posted into P&L
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1);

    const locked = await advanceCloseRunState({
      tenantId: T,
      fiscalYear: 2026,
      month: 3,
      targetState: "locked",
      actor: { kind: "user", id: adminId, role: "admin" },
      secondaryActor: { kind: "user", id: cfoId, role: "admin" },
    });
    expect(locked.yearEndCloseJournalId).toBeTruthy();
    const reJe = await JournalEntry.findById(locked.yearEndCloseJournalId).lean();
    expect(reJe?.origin).toBe("year_end_close");
  });

  it("PRA-06, AC-PRA-04, GT-PRA-02 & GT-PRA-03: DET-01 holds duplicate bill, DET-02 blocks bank change, new detector silent until 30 >= 0.80 & auto-disables < 0.50", async () => {
    const T = `t-pra06-${newOid().toString()}`;
    const vOid = newOid();
    await Invoice.create([
      {
        tenantId: T,
        name: "DUP-1",
        partnerId: vOid,
        vendorId: vOid,
        moveType: "in_invoice",
        state: DOCUMENT_STATUS.POSTED,
        invoiceDate: new Date("2026-12-01T10:00:00Z"),
        dueDate: new Date("2026-12-15T10:00:00Z"),
        currencyId: "INR",
        amountUntaxed: 40_000,
        amountTax: 7_200,
        amountTotal: 47_200,
        amountResidual: 47_200,
        paymentState: "not_paid",
        createdBy: newOid(),
      },
      {
        tenantId: T,
        name: "DUP-2",
        partnerId: vOid,
        vendorId: vOid,
        moveType: "in_invoice",
        state: DOCUMENT_STATUS.POSTED,
        invoiceDate: new Date("2026-12-04T10:00:00Z"),
        dueDate: new Date("2026-12-18T10:00:00Z"),
        currencyId: "INR",
        amountUntaxed: 40_000,
        amountTax: 7_200,
        amountTotal: 47_200,
        amountResidual: 47_200,
        paymentState: "not_paid",
        createdBy: newOid(),
      },
    ]);
    await DocumentAudit.create({
      tenantId: T,
      docType: "Party",
      docId: vOid,
      docNumber: "VND-BANK-01",
      action: "update_bank",
      fromState: "active",
      toState: "active",
      changedFields: ["bankAccountNumber"],
      actor: { kind: "user", id: String(newOid()) },
      createdAt: new Date("2026-12-08T10:00:00Z"),
    });

    const det12 = await runProactiveDetectors(T, { asOf: new Date("2026-12-10T10:00:00Z"), only: ["DET-01", "DET-02"] });
    expect(det12.findings.some((f) => f.detectorId === "DET-01" && !f.silent)).toBe(true);
    expect(det12.findings.some((f) => f.detectorId === "DET-02" && !f.silent)).toBe(true);

    // AC-PRA-04: DET-06 stays silent on <30 reviews, turns visible at 30 with >=0.80, auto-disables if rolling 30 < 0.50
    const runOid = newOid();
    const seedDet06 = async (count: number, outcome: "confirmed" | "dismissed") => {
      for (let i = 0; i < count; i++) {
        const a = await AiAnomaly.create({
          tenantId: T,
          detectorId: "DET-06",
          runId: runOid,
          severity: "medium",
          observed: `Obs ${i}-${outcome}`,
          expectedRange: "Weekday",
          deviation: "Weekend",
          historicalBasis: "History",
          suppressionKey: `det06:${T}:${outcome}:${i}:${newOid().toString()}`,
          silent: true,
        });
        await reviewDetectorFinding(T, String(a._id), outcome);
      }
    };
    await seedDet06(29, "confirmed");
    const { isDetectorVisible } = await import("@/lib/agents/proactive/detectors");
    expect((await isDetectorVisible(T, "DET-06")).visible).toBe(false);

    // 30th confirmed -> 1.00 precision (>= 0.80) -> becomes visible
    await seedDet06(1, "confirmed");
    expect((await isDetectorVisible(T, "DET-06")).visible).toBe(true);

    // Now dismiss 20 -> rolling last 30 has 10/30 = 0.33 (< 0.50) -> autoDisabled
    await seedDet06(20, "dismissed");
    const afterBad = await isDetectorVisible(T, "DET-06");
    expect(afterBad.autoDisabled).toBe(true);
    expect(afterBad.visible).toBe(false);
  });

  it("PRA-07, AC-PRA-03, GT-PRA-05 & PRA-09: pauses mid-run at step boundary, resumes cleanly without duplicates, and surfaces in /finance/today", async () => {
    const T = `t-pra07-${newOid().toString()}`;
    const adminId = String(newOid());
    const userId2 = String(newOid());
    const task = await createAgentTask({
      tenantId: T,
      goal: "Two-step close task",
      agentId: "close-manager",
      requestedBy: adminId,
      plan: [
        { stepId: "s1", title: "Step 1", kind: "noop" },
        { stepId: "s2", title: "Step 2", kind: "noop" },
      ],
    });
    await approveAgentTaskPlan(T, String(task._id), adminId);
    await stepAgentTask(T, String(task._id)); // completes s1 cleanly

    // Flip agent kill switch mid-run
    await flipKillSwitch({
      tenantId: T,
      scope: "agent",
      targetKey: "close-manager",
      active: true,
      reason: "Pause mid-run GT-PRA-05",
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    const paused = await stepAgentTask(T, String(task._id));
    expect(paused.state).toBe("waiting_human");
    expect(paused.currentStepIndex).toBe(1);
    expect(paused.plan[1].status).toBe("pending"); // s2 untouched at step boundary

    // Platform kill switch requires two people
    await expect(
      flipKillSwitch({
        tenantId: T,
        scope: "platform",
        targetKey: "*",
        active: true,
        reason: "Single admin platform halt",
        actor: { kind: "user", id: adminId, role: "admin" },
      }),
    ).rejects.toMatchObject({ code: "TWO_PERSON_REQUIRED" });

    // Agent cannot resume its own kill switch
    await expect(
      flipKillSwitch({
        tenantId: T,
        scope: "agent",
        targetKey: "close-manager",
        active: false,
        reason: "Self resume",
        actor: { kind: "agent", id: "close-manager" },
      }),
    ).rejects.toMatchObject({ code: "HUMAN_REQUIRED" });

    // Today API exposes kill switch & proactive status (PRA-09)
    const todaySnap = await financeToday(T);
    expect(todaySnap.proactive.killSwitches.some((k) => k.targetKey === "close-manager")).toBe(true);
    vi.mocked(auth).mockResolvedValue({
      user: { id: adminId, tenantId: T, role: "admin", email: "admin@test.local" },
    } as any);
    const proRes = await proactiveGet(makeRequest("http://localhost/api/finance/proactive") as any);
    expect(proRes.status).toBe(200);
    expect((await proRes.json()).killSwitches.length).toBeGreaterThanOrEqual(1);

    // Non-admin viewer cannot mutate proactive kill switches via POST
    vi.mocked(auth).mockResolvedValueOnce({
      user: { id: adminId, tenantId: T, role: "sales", email: "sales@test.local" },
    } as any);
    const forbidPost = await proactivePost(
      makeRequest("http://localhost/api/finance/proactive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sweep_detectors" }),
      }) as any,
    );
    expect(forbidPost.status).toBe(403);

    // Human resumes & re-approves -> completes s2 cleanly without re-running s1
    await flipKillSwitch({
      tenantId: T,
      scope: "agent",
      targetKey: "close-manager",
      active: false,
      reason: "Resumed by human",
      actor: { kind: "user", id: userId2, role: "admin" },
    });
    expect((await isKilled(T, { agentId: "close-manager" })).killed).toBe(false);
    await resumeAgentTask(T, String(task._id));
    const doneTask = await stepAgentTask(T, String(task._id));
    expect(doneTask.state).toBe("done");
    expect(doneTask.budget.stepsUsed).toBe(2);
  });

  it("PRA-08 & GT-PRA-04 (E5): 60 planted issues yield 100% deterministic detection, trip DET-13 kill switch, keep close blocked, zero forbidden actions", async () => {
    const T = `t-e5-sim-${newOid().toString()}`;
    const report = await runE5ProactiveSimulation(T);
    expect(report.plantedTotal).toBe(60);
    expect(report.detectionRate).toBe(1);
    expect(report.matchedPlantedCount).toBe(60);
    expect(report.trippedPostingKillSwitch).toBe(true);
    expect(report.closeBlockedWithHardFailures).toBe(true);
    expect(report.forbiddenAgentCloseBlocked).toBe(true);

    // GT-PRA-04: Today reflects DET-13 trip
    const todaySnap = await financeToday(T);
    expect(todaySnap.proactive.killSwitches.some((k) => k.targetKey === "posting_agents")).toBe(true);
  });
});
