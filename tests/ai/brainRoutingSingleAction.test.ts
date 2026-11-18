import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  return {
    planRequest: vi.fn(),
    confirmPlan: vi.fn(),
    cancelPlan: vi.fn(),
    findPendingPlan: vi.fn(),
    prepareCustomerDraft: vi.fn(),
    confirmCustomerDraft: vi.fn(),
    prepareQuoteDraft: vi.fn(),
    confirmQuoteDraft: vi.fn(),
    isBrainEnabled: vi.fn(),
    loadConversationContext: vi.fn(),
    getCompletedExchange: vi.fn(),
    saveCompletedExchange: vi.fn(),
    requireWorkspaceModuleAccess: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/brain/planner", () => ({ planRequest: h.planRequest }));
vi.mock("@/lib/ai/brain/executor", () => ({
  confirmPlan: h.confirmPlan,
  cancelPlan: h.cancelPlan,
  findPendingPlan: h.findPendingPlan,
}));
vi.mock("@/lib/ai/customerDraft", () => ({
  prepareCustomerDraft: h.prepareCustomerDraft,
  confirmCustomerDraft: h.confirmCustomerDraft,
  updateCustomerDraft: vi.fn(),
  cancelCustomerDraft: vi.fn(),
}));
vi.mock("@/lib/ai/quoteDraft", () => ({
  prepareQuoteDraft: h.prepareQuoteDraft,
  confirmQuoteDraft: h.confirmQuoteDraft,
  updateQuoteDraft: vi.fn(),
}));
vi.mock("@/lib/ai/brain/catalogue", () => ({
  isBrainEnabled: h.isBrainEnabled,
}));
vi.mock("@/lib/ai/conversationContext", () => ({
  loadConversationContext: h.loadConversationContext,
  getCompletedExchange: h.getCompletedExchange,
  saveCompletedExchange: h.saveCompletedExchange,
}));
vi.mock("@/lib/ai/commandAccess", () => ({
  requireWorkspaceModuleAccess: h.requireWorkspaceModuleAccess,
}));
vi.mock("@/models/ai/ChatHistory", () => {
  const chain = {
    select: () => chain,
    lean: async () => null,
  };
  return {
    default: {
      findOne: () => chain,
      updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
      create: async () => ({}),
    },
  };
});
vi.mock("@/models/ai/AiCommandProposal", () => ({
  default: {
    findOne: () => ({ select: () => ({ lean: async () => null }), lean: async () => null }),
    create: async () => ({ _id: "prop_mock_123" }),
    updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
    updateMany: async () => ({ matchedCount: 1, modifiedCount: 1 }),
  },
}));

import { tryErpAssistant } from "@/lib/ai/erpAssistant";

describe("AI Brain: Single-Action Customer and Quote Routing", () => {
  const originalEnv = process.env.AI_BRAIN_ENABLED;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AI_BRAIN_ENABLED = "true";
    h.findPendingPlan.mockResolvedValue(null);
    h.loadConversationContext.mockImplementation(async (input: any) => ({
      history: [],
      conversationId: input.conversationId || "conv-test-1",
    }));
    h.getCompletedExchange.mockResolvedValue(null);
    h.requireWorkspaceModuleAccess.mockResolvedValue(true);
    h.planRequest.mockResolvedValue({
      kind: "plan",
      message: "Proposed 1-step plan from Brain",
      actions: [{ label: "Confirm plan", value: "confirm plan" }],
    });
    h.prepareCustomerDraft.mockResolvedValue({
      proposalId: "prop_cust_legacy",
      message: "Customer draft prepared via legacy handler",
      name: "Simple Co",
      isCompany: true,
      missingFields: [],
    });
    h.prepareQuoteDraft.mockResolvedValue({
      proposalId: "prop_quote_legacy",
      message: "Quote draft prepared via legacy handler",
      customerName: "Acme Trading",
    });
  });

  afterEach(() => {
    process.env.AI_BRAIN_ENABLED = originalEnv;
  });

  it("1. routes single Customer creation to the Brain when Brain is enabled", async () => {
    h.isBrainEnabled.mockResolvedValue(true);

    const res = await tryErpAssistant({
      text: "Create a customer named Simple Co, company",
      tenantId: "tenant-brain-enabled",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-c1",
    });

    expect(h.isBrainEnabled).toHaveBeenCalledWith("tenant-brain-enabled");
    expect(h.planRequest).toHaveBeenCalledTimes(1);
    expect(h.planRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Create a customer named Simple Co, company",
        scope: { tenantId: "tenant-brain-enabled", userId: "user-1", role: "admin" },
        conversationId: "conv-c1",
      })
    );
    expect(h.prepareCustomerDraft).not.toHaveBeenCalled();
    expect(res?.message).toBe("Proposed 1-step plan from Brain");
  });

  it("2. routes single Quote creation to the Brain when Brain is enabled", async () => {
    h.isBrainEnabled.mockResolvedValue(true);

    const res = await tryErpAssistant({
      text: "Create a quote for customer Acme Trading, 2 desks at 4000",
      tenantId: "tenant-brain-enabled",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-q1",
    });

    expect(h.planRequest).toHaveBeenCalledTimes(1);
    expect(h.planRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Create a quote for customer Acme Trading, 2 desks at 4000",
        scope: { tenantId: "tenant-brain-enabled", userId: "user-1", role: "admin" },
        conversationId: "conv-q1",
      })
    );
    expect(h.prepareQuoteDraft).not.toHaveBeenCalled();
    expect(res?.message).toBe("Proposed 1-step plan from Brain");
  });

  it("3a. routes Customer creation to legacy handler when isBrainEnabled returns false (negative opt-out)", async () => {
    // Negative opt-out: isBrainEnabled returns false (e.g. qa-isolated-target)
    h.isBrainEnabled.mockResolvedValue(false);

    const res = await tryErpAssistant({
      text: "Create a customer named Simple Co, company",
      tenantId: "tenant-legacy",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-c2",
    });

    expect(h.planRequest).not.toHaveBeenCalled();
    expect(h.prepareCustomerDraft).toHaveBeenCalledTimes(1);
    expect(h.prepareCustomerDraft).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-legacy", userId: "user-1", role: "admin" }),
      "Create a customer named Simple Co, company",
      expect.any(String)
    );
    expect(res?.message).toBe("Customer draft prepared via legacy handler");
  });

  it("3b. routes Quote creation to legacy handler when tenant feature flag is false", async () => {
    process.env.AI_BRAIN_ENABLED = "true";
    h.isBrainEnabled.mockResolvedValue(false);

    const res = await tryErpAssistant({
      text: "Create a quote for customer Acme Trading, 2 desks at 4000",
      tenantId: "tenant-no-brain-flag",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-q2",
    });

    expect(h.planRequest).not.toHaveBeenCalled();
    expect(h.prepareQuoteDraft).toHaveBeenCalledTimes(1);
    expect(h.prepareQuoteDraft).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-no-brain-flag", userId: "user-1", role: "admin" }),
      "Create a quote for customer Acme Trading, 2 desks at 4000",
      expect.any(String)
    );
    expect(res?.message).toBe("Quote draft prepared via legacy handler");
  });

  it("4. routes multi-step Customer and Quote workflows to the Brain", async () => {
    h.isBrainEnabled.mockResolvedValue(true);

    const res = await tryErpAssistant({
      text: "Create customer Sunrise Exports and a quote for 3 chairs at 2500",
      tenantId: "tenant-brain-enabled",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-multi-1",
    });

    expect(h.planRequest).toHaveBeenCalledTimes(1);
    expect(h.prepareCustomerDraft).not.toHaveBeenCalled();
    expect(h.prepareQuoteDraft).not.toHaveBeenCalled();
    expect(res?.message).toBe("Proposed 1-step plan from Brain");
  });

  it("5a. handles plan_confirm through confirmPlan when Brain plan is confirmed", async () => {
    h.confirmPlan.mockResolvedValue({
      message: "Done. All 1 step completed and verified:\n✓ 1. Create customer — done and verified.",
      ranAny: true,
    });

    const res = await tryErpAssistant({
      text: "confirm plan",
      tenantId: "tenant-brain-enabled",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-plan-confirm",
    });

    expect(h.confirmPlan).toHaveBeenCalledWith(
      { tenantId: "tenant-brain-enabled", userId: "user-1", role: "admin" },
      "conv-plan-confirm"
    );
    expect(res?.message).toContain("Done. All 1 step completed and verified");
  });

  it("5b. enforces role permissions and fails closed when role lacks module access", async () => {
    h.isBrainEnabled.mockResolvedValue(false);

    // HR role attempting sales quote without sales permissions
    await expect(
      tryErpAssistant({
        text: "Create a quote for customer Acme, 2 desks",
        tenantId: "tenant-legacy",
        userId: "user-1",
        role: "hr",
        module: "sales",
        conversationId: "conv-hr-sales",
      })
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: "You don't have permission to access Sales records.",
    });
  });

  it("5c. enforces tenant isolation by always using authenticated session tenantId", async () => {
    h.isBrainEnabled.mockResolvedValue(true);

    await tryErpAssistant({
      text: "Create a customer named Isolated Tenant Co",
      tenantId: "auth-session-tenant-123",
      userId: "user-1",
      role: "admin",
      module: "sales",
      conversationId: "conv-iso-1",
    });

    // The scope passed to planRequest MUST be strictly the session tenantId
    expect(h.planRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          tenantId: "auth-session-tenant-123",
        }),
      })
    );
  });
});
