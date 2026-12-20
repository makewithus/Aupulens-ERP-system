/**
 * Regression test: finance AI assistant route.
 *
 * Verifies:
 * 1. Auth guard rejects missing tenantId.
 * 2. Every DB query (JournalEntry, Invoice) is scoped to tenantId.
 * 3. Accounting report helpers receive tenantId.
 * 4. Response shape includes { response, conversationId }.
 * 5. conversationId is generated when not supplied, reused when supplied.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Hoist mocks so they are available inside vi.mock() factories ─────────────

const {
  mockAuth,
  mockConnectDB,
  mockJeFind,
  mockInvoiceFind,
  mockBuildPostedJournalReport,
  mockBuildPostedIncomeExpenseSeries,
  mockResolveTenantAiSettings,
  mockCallClaudeForTenant,
  mockChatHistoryFindOne,
  mockChatHistoryFindOneAndUpdate,
  mockTryErpAssistant,
} = vi.hoisted(() => ({
  mockTryErpAssistant: vi.fn(),
  mockAuth: vi.fn(),
  mockConnectDB: vi.fn(),
  mockJeFind: vi.fn(),
  mockInvoiceFind: vi.fn(),
  mockBuildPostedJournalReport: vi.fn(),
  mockBuildPostedIncomeExpenseSeries: vi.fn(),
  mockResolveTenantAiSettings: vi.fn(),
  mockCallClaudeForTenant: vi.fn(),
  mockChatHistoryFindOne: vi.fn(),
  mockChatHistoryFindOneAndUpdate: vi.fn(),
}));

// ─── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/ai/erpAssistant", () => ({
  tryErpAssistant: mockTryErpAssistant,
  safeErpError: (e: any) => ({ status: e.status ?? 500, body: { success: false, handled: true, message: e.message, error: e.message, code: e.code } }),
}));
vi.mock("@/lib/db", () => ({ default: mockConnectDB }));
vi.mock("@/lib/ai/brain/catalogue", () => ({ isBrainEnabled: vi.fn(async () => false) }));
vi.mock("@/lib/agents/statementQa", () => ({ answerFinanceStatementQuestion: vi.fn(async () => null) }));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: { find: mockJeFind },
}));

vi.mock("@/models/finance/Invoice", () => ({
  default: { find: mockInvoiceFind },
}));

vi.mock("@/lib/accounting/reports", () => ({
  buildPostedJournalReport: mockBuildPostedJournalReport,
  buildPostedIncomeExpenseSeries: mockBuildPostedIncomeExpenseSeries,
}));

// The route now goes through the tenant-aware wrapper (Phase 0 follow-up:
// bare callClaude()/callClaudeWithHistory() skipped the kill-switch/monthly
// cap entirely) — mock that wrapper instead of the underlying client.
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

// ─── Import handler after all mocks are registered ───────────────────────────

import { POST } from "@/app/api/finance/ai-assistant/route";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TENANT_A = "tenant-alpha";
const TENANT_B = "tenant-beta";

function makeSession(tenantId: string | undefined) {
  return {
    user: { id: "user-1", role: "finance", tenantId },
  };
}

function buildChain(result: any = []) {
  const chain: any = {
    sort: () => chain,
    limit: () => chain,
    lean: () => Promise.resolve(result),
  };
  return chain;
}

function makeRequest(body: Record<string, any>) {
  return { json: () => Promise.resolve(body) } as any;
}

function makeLedgerReport() {
  return {
    income: { total: 100000 },
    expense: { total: 40000 },
  };
}

beforeEach(() => {
  vi.clearAllMocks();

  // Default: auth succeeds with TENANT_A
  mockAuth.mockResolvedValue(makeSession(TENANT_A));
  mockConnectDB.mockResolvedValue(undefined);

  // Default DB responses
  mockJeFind.mockReturnValue(buildChain([]));
  mockInvoiceFind.mockReturnValue(buildChain([]));
  mockBuildPostedJournalReport.mockResolvedValue(makeLedgerReport());
  mockBuildPostedIncomeExpenseSeries.mockResolvedValue([]);

  // Default: tenant is ungated, default tier/settings; AI call succeeds.
  mockResolveTenantAiSettings.mockResolvedValue({ tier: "starter", aiSettings: {} });
  mockCallClaudeForTenant.mockResolvedValue({ gated: false, text: "Finance overview response." });

  // Default: no prior ChatHistory
  mockChatHistoryFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
  mockChatHistoryFindOneAndUpdate.mockResolvedValue({});
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("finance/ai-assistant — auth guards", () => {
  it("returns 401 when session is missing", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(makeRequest({ message: "hello" }));
    expect(res.status).toBe(401);
  });

  it("returns 401 when session.user.role is not finance", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", role: "admin", tenantId: TENANT_A } });
    const res = await POST(makeRequest({ message: "hello" }));
    expect(res.status).toBe(401);
  });

  it("returns 401 when tenantId is missing", async () => {
    mockAuth.mockResolvedValue(makeSession(undefined));
    const res = await POST(makeRequest({ message: "hello" }));
    expect(res.status).toBe(401);
  });

  it("returns 400 when message is missing", async () => {
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
  });
});

describe("finance/ai-assistant — tenant isolation (DB query scoping)", () => {
  it("JournalEntry.find always receives tenantId", async () => {
    await POST(makeRequest({ message: "show transactions" }));
    expect(mockJeFind).toHaveBeenCalled();
    const filter = mockJeFind.mock.calls[0][0];
    expect(filter).toMatchObject({ tenantId: TENANT_A });
  });

  it("Invoice.find for sales invoices always receives tenantId", async () => {
    await POST(makeRequest({ message: "show invoices" }));
    // Only the sales-invoice query remains (the bills query was removed in AB-12).
    const calls = mockInvoiceFind.mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toMatchObject({ tenantId: TENANT_A, moveType: "out_invoice" });
  });

  it("runs no bills query (it only fed a capped count, removed in AB-12)", async () => {
    await POST(makeRequest({ message: "show bills" }));
    expect(mockInvoiceFind.mock.calls.map((c) => c[0].moveType)).toEqual(["out_invoice"]);
  });

  it("buildPostedJournalReport always receives tenantId", async () => {
    await POST(makeRequest({ message: "show ledger" }));
    expect(mockBuildPostedJournalReport).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A })
    );
  });

  it("buildPostedIncomeExpenseSeries always receives tenantId", async () => {
    await POST(makeRequest({ message: "show monthly revenue" }));
    expect(mockBuildPostedIncomeExpenseSeries).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A })
    );
  });

  it("does not use TENANT_B queries when called with TENANT_A", async () => {
    await POST(makeRequest({ message: "overview" }));
    const allFilters = [
      ...mockJeFind.mock.calls.map((c) => c[0]),
      ...mockInvoiceFind.mock.calls.map((c) => c[0]),
    ];
    for (const f of allFilters) {
      expect(f.tenantId).not.toBe(TENANT_B);
    }
  });
});

describe("finance/ai-assistant — response shape", () => {
  it("returns { response, conversationId }", async () => {
    const res = await POST(makeRequest({ message: "hello" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("response");
    expect(body).toHaveProperty("conversationId");
    expect(typeof body.conversationId).toBe("string");
  });

  it("generates a new UUID when no conversationId is supplied", async () => {
    const res = await POST(makeRequest({ message: "hello" }));
    const body = await res.json();
    expect(body.conversationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });

  it("reuses the conversationId when one is provided", async () => {
    const cid = "fixed-conv-id-abc";
    const res = await POST(makeRequest({ message: "hello", conversationId: cid }));
    const body = await res.json();
    expect(body.conversationId).toBe(cid);
  });
});

describe("finance/ai-assistant — ChatHistory wiring", () => {
  it("looks up prior history by tenantId + conversationId", async () => {
    const cid = "existing-conv";
    await POST(makeRequest({ message: "hello", conversationId: cid }));
    // Not matched on module: conversationId is unique per tenant, so a thread resumed from another module is the same chat.
    expect(mockChatHistoryFindOne).toHaveBeenCalledWith(
      { tenantId: TENANT_A, userId: "user-1", conversationId: cid },
      { messages: 1, conversationId: 1, summary: 1, module: 1 }
    );
  });

  it("upsert filter always includes tenantId (not just conversationId)", async () => {
    // A non-P&L question: profit/loss now answers from the posted ledger via tryErpAssistant.
    await POST(makeRequest({ message: "what is our cash position?" }));
    const upsertFilter = mockChatHistoryFindOneAndUpdate.mock.calls[0][0];
    expect(upsertFilter).toHaveProperty("tenantId", TENANT_A);
    expect(upsertFilter).toHaveProperty("conversationId");
  });

  it("upsert filter scopes the new chat to finance and the authenticated tenant", async () => {
    await POST(makeRequest({ message: "revenue?" }));
    const [filter, update] = mockChatHistoryFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ tenantId: TENANT_A, userId: "user-1" });
    expect(update.$setOnInsert).toMatchObject({ module: "finance" });
  });

  it("passes prior turns through to callClaudeForTenant's history option", async () => {
    mockChatHistoryFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          messages: [
            { role: "user", content: "first question" },
            { role: "assistant", content: "first answer" },
          ],
        }),
    });
    await POST(makeRequest({ message: "follow-up?" }));
    const opts = mockCallClaudeForTenant.mock.calls[0][4];
    expect(opts.history.slice(1)).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
    ]);
  });

  it("passes an empty history for a fresh conversation", async () => {
    await POST(makeRequest({ message: "fresh question" }));
    const opts = mockCallClaudeForTenant.mock.calls[0][4];
    expect(opts.history.slice(1)).toEqual([]);
  });
});

describe("finance/ai-assistant — tenant AI gating (kill-switch / monthly cap)", () => {
  it("returns 403 with AI_DISABLED and does not persist ChatHistory when the workspace AI kill-switch is on", async () => {
    mockCallClaudeForTenant.mockResolvedValue({
      gated: true,
      code: "AI_DISABLED",
      error: "AI features are disabled for this workspace. Contact your workspace admin to re-enable them.",
    });
    const res = await POST(makeRequest({ message: "revenue?" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("AI_DISABLED");
    expect(mockChatHistoryFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns 403 with AI_LIMIT_REACHED and does not persist ChatHistory when the monthly cap is hit", async () => {
    mockCallClaudeForTenant.mockResolvedValue({
      gated: true,
      code: "AI_LIMIT_REACHED",
      error: "Monthly AI call limit reached (100 / 100 calls used this month).",
      currentTier: "starter",
      requiredAction: "upgrade",
    });
    const res = await POST(makeRequest({ message: "revenue?" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("AI_LIMIT_REACHED");
    expect(body.requiredAction).toBe("upgrade");
    expect(mockChatHistoryFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("resolves tenant AI settings using the authenticated tenant, not a hardcoded one", async () => {
    await POST(makeRequest({ message: "revenue?" }));
    expect(mockResolveTenantAiSettings).toHaveBeenCalledWith(TENANT_A);
  });
});

describe("finance/ai-assistant — profit/loss answered from the posted ledger", () => {
  it("routes a P&L question to the deterministic engine with the session tenant and finance module", async () => {
    mockTryErpAssistant.mockResolvedValue({ handled: true, response: "ledger answer", message: "ledger answer", conversationId: "c1" });
    const res = await POST(makeRequest({ message: "are we in profit or loss this financial year?" }));
    const body = await res.json();
    expect(body.response).toBe("ledger answer");
    expect(mockTryErpAssistant).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_A, role: "finance", module: "finance", toolQuery: expect.objectContaining({ type: "profit_loss", period: expect.stringContaining("FY") }) }));
    expect(mockCallClaudeForTenant).not.toHaveBeenCalled();
  });

  it.each(["show monthly revenue", "stock loss report", "what is our cash position?"])("does not route %s to the P&L engine", async (message) => {
    await POST(makeRequest({ message }));
    expect(mockTryErpAssistant).not.toHaveBeenCalled();
  });

  it("reports the engine's real failure (e.g. finance module disabled) instead of a generic error", async () => {
    mockTryErpAssistant.mockRejectedValue(Object.assign(new Error("This module is not enabled for your workspace."), { status: 403, code: "PERMISSION_DENIED" }));
    const res = await POST(makeRequest({ message: "what is our net profit?" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ handled: true, code: "PERMISSION_DENIED", response: "This module is not enabled for your workspace." });
    expect(mockCallClaudeForTenant).not.toHaveBeenCalled();
  });
});

// AB-12 / P3R-1. "Now" is pinned to 15 Nov 2026 (IST), so the current business month is 2026-11 and the 12-month
// window opens at 00:00 IST on 1 Dec 2025. Expected months and figures are written out by hand.
describe("finance/ai-assistant — monthly figures and forecast (AB-12)", () => {
  const promptOf = () => String(mockCallClaudeForTenant.mock.calls[0][3]);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-15T06:00:00.000Z") });
  });
  afterEach(() => vi.useRealTimers());

  it("starts the window at 00:00 IST twelve business months back, on any server timezone", async () => {
    await POST(makeRequest({ message: "show monthly revenue" }));
    expect(mockBuildPostedIncomeExpenseSeries).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, startDate: new Date("2025-11-30T18:30:00.000Z"), groupBy: "month" }),
    );
  });

  it("gives the model calendar months by YYYY-MM, keeps gap months as zero, drops months before the first posting, and labels all-time totals", async () => {
    mockBuildPostedIncomeExpenseSeries.mockResolvedValue([
      { period: "2026-07", revenue: 100, expenses: 10 },
      { period: "2026-09", revenue: 300, expenses: 30 },
      { period: "2026-11", revenue: 50, expenses: 5 },
    ]);
    await POST(makeRequest({ message: "show monthly revenue" }));
    const prompt = promptOf();
    expect(prompt).toContain(
      '"monthlyByPeriod":{"2026-07":{"revenue":100,"expenses":10},"2026-08":{"revenue":0,"expenses":0},' +
        '"2026-09":{"revenue":300,"expenses":30},"2026-10":{"revenue":0,"expenses":0},"2026-11":{"revenue":50,"expenses":5}}',
    );
    expect(prompt).toContain('"allTimeRevenue":100000');
    expect(prompt).toContain('"currentMonth":{"period":"2026-11","revenueToDate":50,"expensesToDate":5}');
    // Gone: index-numbered months, the bare "totalRevenue" and counts that were really the query cap.
    for (const stale of ['"monthlyRevenue"', '"totalRevenue"', '"transactionCount"', '"billCount"', '"monthly":']) {
      expect(prompt).not.toContain(stale);
    }
  });

  it("fallback overview (model call failed) names all-time figures and this month separately", async () => {
    mockBuildPostedIncomeExpenseSeries.mockResolvedValue([{ period: "2026-11", revenue: 50, expenses: 5 }]);
    mockCallClaudeForTenant.mockRejectedValue(new Error("provider down"));
    const body = await (await POST(makeRequest({ message: "overview" }))).json();
    expect(body.response).toContain("All-time Revenue: ₹1,00,000");
    expect(body.response).toContain("This Month So Far (Nov 2026): ₹50 revenue");
    expect(body.response).not.toContain("Current Month");
  });

  it("fallback forecast fits complete calendar months only and names the month it predicts", async () => {
    mockBuildPostedIncomeExpenseSeries.mockResolvedValue([
      { period: "2026-08", revenue: 100, expenses: 0 },
      { period: "2026-09", revenue: 200, expenses: 0 },
      { period: "2026-10", revenue: 300, expenses: 0 },
      { period: "2026-11", revenue: 50, expenses: 0 }, // partial current month: not in the fit
    ]);
    mockCallClaudeForTenant.mockRejectedValue(new Error("provider down"));
    const body = await (await POST(makeRequest({ message: "forecast next month" }))).json();
    // Aug..Oct = 100, 200, 300 → +100 a month → Nov 400, Dec 500.
    expect(body.response).toContain("Finance forecast for Dec 2026");
    expect(body.response).toContain("Predicted Revenue: ₹500");
    expect(body.response).toContain("This Month So Far (Nov 2026): ₹50 revenue");
    expect(body.response).toContain("Last Complete Month (Oct 2026): ₹300");
    expect(body.response).toContain("Expected Change vs Oct 2026: 66.7%");
  });

  it("fallback forecast counts a month without postings as zero instead of skipping it", async () => {
    mockBuildPostedIncomeExpenseSeries.mockResolvedValue([
      { period: "2026-08", revenue: 300, expenses: 0 },
      { period: "2026-10", revenue: 300, expenses: 0 }, // September had no postings
    ]);
    mockCallClaudeForTenant.mockRejectedValue(new Error("provider down"));
    const body = await (await POST(makeRequest({ message: "forecast next month" }))).json();
    // Aug 300, Sep 0, Oct 300 → flat trend 200 (treating Aug and Oct as consecutive would give 300).
    expect(body.response).toContain("Predicted Revenue: ₹200");
  });

  it("fallback forecast says there isn't enough history instead of inventing a trend", async () => {
    mockBuildPostedIncomeExpenseSeries.mockResolvedValue([{ period: "2026-11", revenue: 50, expenses: 0 }]);
    mockCallClaudeForTenant.mockRejectedValue(new Error("provider down"));
    const body = await (await POST(makeRequest({ message: "forecast next month" }))).json();
    expect(body.response).toContain("There isn't enough posted revenue history for a forecast yet");
    expect(body.response).not.toContain("Predicted Revenue");
  });
});
