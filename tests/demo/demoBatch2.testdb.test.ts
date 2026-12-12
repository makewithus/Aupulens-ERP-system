import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

import { auth } from "@/auth";
import { loadKaveriDataset } from "@/lib/demo/loadKaveriDataset";
import { getDemoFinanceOverview } from "@/lib/demo/financeDemoQueries";
import { DEMO_TENANT_ID, DEMO_USER_EMAIL } from "@/lib/demo/config";
import { DEMO_AI_FALLBACK_MESSAGE, DEMO_SUGGESTED_PROMPTS } from "@/lib/demo/cannedAi";

const RUN_DB = process.env.QA_RUN_DB_TESTS === "1";
const originalDemoEnv = process.env.NEXT_PUBLIC_DEMO_MODE;

describe.skipIf(!RUN_DB)("Demo interactive finance routes & canned AI endpoints", () => {
  beforeAll(async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI must be set when QA_RUN_DB_TESTS=1");
    await mongoose.connect(uri);
    await loadKaveriDataset({
      tenantId: DEMO_TENANT_ID,
      drop: true,
      verify: true,
      asOfYesterday: new Date(Date.UTC(2026, 11, 11)),
    });
  }, 120_000);

  afterEach(() => {
    vi.clearAllMocks();
    if (originalDemoEnv === undefined) {
      delete process.env.NEXT_PUBLIC_DEMO_MODE;
    } else {
      process.env.NEXT_PUBLIC_DEMO_MODE = originalDemoEnv;
    }
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("queries live Kaveri KPIs, approves held VEN-023 payout, and reconciles matched bank lines", async () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "true";
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        email: DEMO_USER_EMAIL,
        role: "admin",
        tenantId: DEMO_TENANT_ID,
      },
    } as any);

    const before = await getDemoFinanceOverview(DEMO_TENANT_ID);
    expect(before.kpis.bankBalance).toBeCloseTo(7362486.11, 2);
    expect(before.kpis.receivablesTotal).toBeCloseTo(10562821.83, 2);
    expect(before.kpis.payablesTotal).toBeCloseTo(3849103.54, 2);
    expect(before.kpis.openInvoicesCount).toBe(34);
    expect(before.kpis.openBillsCount).toBe(21);
    expect(before.heldPayment?.vendorCode).toBe("VEN-023");
    expect(before.heldPayment?.status).toBe("open");
    expect(before.sriLakshmiBill?.gstin).toBe("33AABCC2998O1Z2");
    expect(before.bankActivity.openCount).toBe(41);
    expect(before.bankActivity.reviewCount).toBe(2);
    expect(before.bankActivity.unknownCount).toBe(1);
    expect(before.pnl.sections).toHaveLength(7);

    const { POST: demoActionsPost } = await import("@/app/api/demo/actions/route");

    const payRes = await demoActionsPost(
      new NextRequest("http://localhost/api/demo/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_payment" }),
      }),
    );
    expect(payRes.status).toBe(200);
    const payJson = await payRes.json();
    expect(payJson.status).toBe("resolved");

    const bankRes = await demoActionsPost(
      new NextRequest("http://localhost/api/demo/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconcile_matched_batch" }),
      }),
    );
    expect(bankRes.status).toBe(200);
    const bankJson = await bankRes.json();
    expect(bankJson.reconciledCount).toBe(38);

    const after = await getDemoFinanceOverview(DEMO_TENANT_ID);
    expect(after.heldPayment?.status).toBe("resolved");
    expect(after.bankActivity.matchedCount).toBe(0);
    expect(after.bankActivity.openCount).toBe(3);

    // Non-demo mode locks /api/demo/* cleanly with 404
    delete process.env.NEXT_PUBLIC_DEMO_MODE;
    const { GET: demoFinanceGet } = await import("@/app/api/demo/finance/route");
    const lockedRes = await demoFinanceGet(new NextRequest("http://localhost/api/demo/finance"));
    expect(lockedRes.status).toBe(404);
  });

  it("short-circuits /api/ai/* and /api/finance/ai-assistant without any LLM key when NEXT_PUBLIC_DEMO_MODE=true", async () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "true";
    vi.mocked(auth).mockResolvedValue({
      user: {
        id: new mongoose.Types.ObjectId().toString(),
        email: DEMO_USER_EMAIL,
        role: "admin",
        tenantId: DEMO_TENANT_ID,
      },
    } as any);

    const { POST: aiCmdPost } = await import("@/app/api/ai/command/route");
    const cmdRes = await aiCmdPost(
      new NextRequest("http://localhost/api/ai/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: DEMO_SUGGESTED_PROMPTS[0].prompt }),
      }),
    );
    expect(cmdRes.status).toBe(200);
    const cmdJson = await cmdRes.json();
    expect(cmdJson.demoMode).toBe(true);
    expect(cmdJson.message).toContain("VEN-023");

    const { POST: finAiPost } = await import("@/app/api/finance/ai-assistant/route");
    const finRes = await finAiPost(
      new NextRequest("http://localhost/api/finance/ai-assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "random unprompted query" }),
      }),
    );
    expect(finRes.status).toBe(200);
    const finJson = await finRes.json();
    expect(finJson.message).toBe(DEMO_AI_FALLBACK_MESSAGE);

    const { POST: completePost } = await import("@/app/api/ai/complete/route");
    const compRes = await completePost(
      new NextRequest("http://localhost/api/ai/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Memo", value: "Test value" }),
      }),
    );
    expect(compRes.status).toBe(200);
    expect(await compRes.json()).toEqual({ suggestion: "" });
  });
});

