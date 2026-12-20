import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { auth } from "@/auth";
import { runFourteenMonthSimulation } from "@/lib/accounting/fourteenMonthSim";
import { GET as listRunsGet, POST as createRunPost } from "@/app/api/v1/statement-runs/route";
import { GET as getRunById } from "@/app/api/v1/statement-runs/[id]/route";
import { POST as finalizeRunPost } from "@/app/api/v1/statement-runs/[id]/finalize/route";
import { GET as auditorPackGet } from "@/app/api/v1/statement-runs/[id]/auditor-pack/route";
import {
  GET as auditorCommentsGet,
  PATCH as auditorCommentsPatch,
  POST as auditorCommentsPost,
} from "@/app/api/v1/statement-runs/[id]/auditor-comments/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("§67.15 14-Month Simulation & §62.1.11 Auditor-Ready Statutory Pack (27183 replica set)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString("hex");
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("simulates Apr 2025 -> May 2026 across FY close, preserves BS continuity, finalizes Schedule III run, and enforces read-only auditor workflow", async () => {
    const T = `t-sim14m-${newOid().toString()}`;
    const sim = await runFourteenMonthSimulation(T);

    expect(sim.monthsSimulated).toBe(14);
    expect(sim.realSalesInvoicesPosted).toBe(14);
    expect(sim.realPurchaseBillsApproved).toBe(1);
    expect(sim.realStockTransfersValidated).toBe(15);
    expect(sim.realPayrollRunsFinalised).toBe(14);
    expect(sim.realBankLinesMatched).toBe(14);
    expect(sim.gstOutputMinor).toBe(216_000_00); // 12 * ₹18,000 GST on sales
    expect(sim.gstInputMinor).toBe(108_000_00); // ₹1,08,000 GST input on PO bill
    expect(sim.tdsPayableMinor).toBeGreaterThanOrEqual(6_000_00); // ₹6,000 194C + payroll TDS
    expect(sim.fy2526ProfitMinor).toBe(sim.expectedFy2526ProfitMinor);
    expect(sim.inv8Ok).toBe(true);
    expect(sim.closingBsEqualsNextOpening).toBe(true);
    expect(sim.nextFyOpeningPlNetMinor).toBe(0);
    expect(sim.backdatedPostRefused).toBe(true);
    expect(sim.backdatedRefusalCode).toMatch(/FISCAL_YEAR_CLOSED|PERIOD_LOCKED|TransactionLockError/i);
    expect(sim.finE01RunSettled).toBe(true);
    expect(sim.gtTax01Verified).toBe(true);
    expect(sim.gtFinE07PlantShareMinor).toBe(18_000_000); // ₹1.80L
    expect(sim.gtFinE07OfficeShareMinor).toBe(12_000_000); // ₹1.20L
    expect(sim.gtFinE09NovBudgetVarianceMinor).toBe(5_000_000); // ₹0.50L (7.7%)
    expect(sim.managementVsStatutoryTie).toBe(true);
    expect(sim.finalizedRunStatus).toBe("FINAL");
    expect(sim.auditorPackSheetsCount).toBeGreaterThanOrEqual(4);
    expect(sim.invariantsOk).toBe(true);
    expect(sim.extendedInvariantsOk).toBe(true);
    expect(sim.auditChainOk).toBe(true);

    // §62.1.11 / FIN-E12 Read-only auditor role enforcement
    const auditorId = String(newOid());
    const financeId = String(newOid());
    const runId = sim.finalizedRunId;

    vi.mocked(auth).mockResolvedValue({
      user: { id: auditorId, tenantId: T, role: "auditor", name: "CA Ananya", email: "auditor@firm.in" },
    } as any);

    // Auditor CAN list runs, inspect run, download JSON & XLSX pack, and post a review comment / proposed adjustment
    expect((await listRunsGet()).status).toBe(200);
    expect((await getRunById(makeRequest("http://localhost"), { params: Promise.resolve({ id: runId }) })).status).toBe(200);

    const jsonPackRes = await auditorPackGet(
      makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-pack?format=json`),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(jsonPackRes.status).toBe(200);
    const packBody = await jsonPackRes.json();
    expect(packBody.pack.run.status).toBe("FINAL");
    expect(packBody.pack.invariants.ok).toBe(true);
    expect(packBody.pack.auditChain.ok).toBe(true);

    const xlsxRes = await auditorPackGet(
      makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-pack?format=xlsx`),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("content-type")).toContain("spreadsheetml.sheet");
    expect((await xlsxRes.arrayBuffer()).byteLength).toBeGreaterThan(2000);

    const noteRes = await auditorCommentsPost(
      makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "proposed_adjustment",
          comment: "Reclassify ₹2,50,000 term loan current maturity note",
          proposedAdjustment: {
            description: "Term loan current portion reclassification",
            fiscalYear: "2025-26",
            lines: [
              { accountId: String(newOid()), debitMinor: 25_000_000, creditMinor: 0 },
              { accountId: String(newOid()), debitMinor: 0, creditMinor: 25_000_000 },
            ],
          },
        }),
      }),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(noteRes.status).toBe(201);
    const noteId = String((await noteRes.json()).note._id);

    // Auditor MUST BE FORBIDDEN from creating/finalizing statement runs or accepting adjustments
    expect(
      (await createRunPost(makeRequest("http://localhost/api/v1/statement-runs", { method: "POST", body: "{}" }))).status,
    ).toBe(403);
    expect(
      (await finalizeRunPost(makeRequest(`http://localhost/api/v1/statement-runs/${runId}/finalize`, { method: "POST" }), {
        params: Promise.resolve({ id: runId }),
      })).status,
    ).toBe(403);
    expect(
      (
        await auditorCommentsPatch(
          makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-comments`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ noteId, status: "accepted" }),
          }),
          { params: Promise.resolve({ id: runId }) },
        )
      ).status,
    ).toBe(403);

    // Finance controller CAN resolve the auditor comment and re-read it
    vi.mocked(auth).mockResolvedValue({
      user: { id: financeId, tenantId: T, role: "finance", name: "Kavya", email: "kavya@co.in" },
    } as any);
    const patchRes = await auditorCommentsPatch(
      makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-comments`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ noteId, status: "addressed", resolutionNote: "Included in Note disclosures" }),
      }),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).note.status).toBe("addressed");

    const commentsGetRes = await auditorCommentsGet(
      makeRequest(`http://localhost/api/v1/statement-runs/${runId}/auditor-comments`),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(commentsGetRes.status).toBe(200);
    expect((await commentsGetRes.json()).notes.length).toBe(1);
  }, 60_000);
});

