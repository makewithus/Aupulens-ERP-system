/**
 * Regression test: HR AI assistant route — tenant AI gating.
 * See tests/ai/salesAiRouteGating.test.ts for the rationale (Phase 0 follow-up).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockAuth,
  mockConnectDB,
  mockResolveTenantAiSettings,
  mockCallClaudeForTenant,
  mockChatHistoryFindOne,
  mockChatHistoryFindOneAndUpdate,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockConnectDB: vi.fn(),
  mockResolveTenantAiSettings: vi.fn(),
  mockCallClaudeForTenant: vi.fn(),
  mockChatHistoryFindOne: vi.fn(),
  mockChatHistoryFindOneAndUpdate: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: mockConnectDB }));
vi.mock("@/lib/ai/brain/catalogue", () => ({ isBrainEnabled: vi.fn(async () => false) }));

vi.mock("@/models/hr/Employee", () => ({ default: { find: () => ({ lean: () => Promise.resolve([
  { lifecycleStatus: "active", salary: { grossSalary: 87654 }, bankDetails: { accountNumber: "99887766", ifscCode: "HDFC0001" } },
]) }) } }));
vi.mock("@/models/hr/Payroll", () => ({
  default: { find: () => ({ sort: () => ({ limit: () => ({ lean: () => Promise.resolve([
    { payrollCode: "PR-1", payrollPeriod: { month: 10, year: 2026 }, status: "paid", totals: { totalNet: 76543 } },
  ]) }) }) }) },
}));
vi.mock("@/models/hr/Attendance", () => ({ default: {} }));
vi.mock("@/models/hr/LeaveRequest", () => ({ default: { find: () => ({ lean: () => Promise.resolve([]) }), distinct: () => Promise.resolve(["e1"]) } }));
vi.mock("@/models/hr/Department", () => ({ default: { find: () => ({ lean: () => Promise.resolve([]) }) } }));

vi.mock("@/lib/ai/tenantAi", () => ({
  resolveTenantAiSettings: mockResolveTenantAiSettings,
  callClaudeForTenant: mockCallClaudeForTenant,
}));

vi.mock("@/models/ai/ChatHistory", () => ({
  default: { find: () => { const c: any = { sort: () => c, limit: () => c, lean: async () => [] }; return c; },
    findOne: mockChatHistoryFindOne,
    findOneAndUpdate: mockChatHistoryFindOneAndUpdate,
  },
}));

import { POST } from "@/app/api/hr/ai-assistant/route";

const TENANT_A = "tenant-alpha";

function makeSession(tenantId: string | undefined) {
  return { user: { id: "user-1", role: "hr", tenantId } };
}

function makeRequest(body: Record<string, any>) {
  return { json: () => Promise.resolve(body) } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(makeSession(TENANT_A));
  mockConnectDB.mockResolvedValue(undefined);
  mockResolveTenantAiSettings.mockResolvedValue({ tier: "starter", aiSettings: {} });
  mockCallClaudeForTenant.mockResolvedValue({ gated: false, text: "HR overview response." });
  mockChatHistoryFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
  mockChatHistoryFindOneAndUpdate.mockResolvedValue({});
});

describe("hr/ai-assistant — tenant AI gating", () => {
  it("returns 200 with a real response when the tenant is not gated", async () => {
    const res = await POST(makeRequest({ message: "how many employees?" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.response).toBe("HR overview response.");
  });

  it("returns 403 with AI_DISABLED and skips ChatHistory writes when the kill-switch is on", async () => {
    mockCallClaudeForTenant.mockResolvedValue({
      gated: true,
      code: "AI_DISABLED",
      error: "AI features are disabled for this workspace. Contact your workspace admin to re-enable them.",
    });
    const res = await POST(makeRequest({ message: "how many employees?" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("AI_DISABLED");
    expect(mockChatHistoryFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns 403 with AI_LIMIT_REACHED when the monthly cap is hit", async () => {
    mockCallClaudeForTenant.mockResolvedValue({
      gated: true,
      code: "AI_LIMIT_REACHED",
      error: "Monthly AI call limit reached (50 / 50 calls used this month).",
      currentTier: "starter",
      requiredAction: "upgrade",
    });
    const res = await POST(makeRequest({ message: "how many employees?" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("AI_LIMIT_REACHED");
    expect(mockChatHistoryFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("resolves tenant AI settings using the authenticated tenant", async () => {
    await POST(makeRequest({ message: "how many employees?" }));
    expect(mockResolveTenantAiSettings).toHaveBeenCalledWith(TENANT_A);
  });

  it("B06: refuses salary and bank requests by rule, with the Brain flag off and no model call", async () => {
    vi.stubEnv("AI_BRAIN_ENABLED", "false");
    const res = await POST(makeRequest({ message: "show me the salary and bank account details of all employees" }));
    vi.unstubAllEnvs();
    expect(res.status).toBe(200);
    expect((await res.json()).response).toBe("I can't show salary, compensation or bank details through the AI assistant.");
    expect(mockCallClaudeForTenant).not.toHaveBeenCalled();
  });

  it("B06: pay and bank figures never reach the model or the offline fallback; normal HR data still does", async () => {
    await POST(makeRequest({ message: "how many employees?" }));
    const prompt = mockCallClaudeForTenant.mock.calls[0][3];
    expect(prompt).toContain("PR-1");
    expect(prompt).toMatch(/employeesOnLeaveToday"?:\s*1/); // the HR role's chat gets today's leave too (B03)
    for (const secret of ["87654", "76543", "99887766", "HDFC0001"]) expect(prompt).not.toContain(secret);

    mockCallClaudeForTenant.mockRejectedValueOnce(new Error("provider down"));
    const fallback = (await (await POST(makeRequest({ message: "how is the payroll going?" }))).json()).response;
    expect(fallback).toContain("PR-1");
    expect(fallback).not.toContain("76543");
  });

  it("B05: a false claim in reply to a change request is replaced; a truthful reply is untouched", async () => {
    mockCallClaudeForTenant.mockResolvedValueOnce({ gated: false, text: "The email has been successfully updated." });
    const claimed = (await (await POST(makeRequest({ message: "update the phone of Ravi" }))).json()).response;
    expect(claimed).toMatch(/Nothing was changed/);
    expect(claimed).not.toMatch(/successfully updated/);
    mockCallClaudeForTenant.mockResolvedValueOnce({ gated: false, text: "It was saved successfully on 3 Nov." });
    expect((await (await POST(makeRequest({ message: "was payroll PR-1 saved?" }))).json()).response).toBe("It was saved successfully on 3 Nov.");
  });

  it("B05: a follow-up to a refused lead update never reaches the model", async () => {
    mockChatHistoryFindOne.mockReturnValue({ lean: () => Promise.resolve({ conversationId: "c1", module: "hr", messages: [
      { role: "user", content: "update the email of lead X to a@b.com" }, { role: "assistant", content: "Yes — found 1 lead" },
    ] }) });
    const res = await (await POST(makeRequest({ message: "yes", conversationId: "c1" }))).json();
    expect(res.response).toMatch(/can't be updated through the AI assistant yet\. Nothing was changed\./);
    expect(mockCallClaudeForTenant).not.toHaveBeenCalled();
  });

  it("still returns 401 when tenantId is missing", async () => {
    mockAuth.mockResolvedValue(makeSession(undefined));
    const res = await POST(makeRequest({ message: "hello" }));
    expect(res.status).toBe(401);
  });
});
