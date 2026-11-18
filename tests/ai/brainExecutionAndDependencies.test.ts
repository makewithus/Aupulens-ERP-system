import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resolveRefs } from "@/lib/ai/brain/executor";
import { CommandActionError } from "@/lib/ai/commandActions";

describe("AI Brain: resolveRefs (recursive reference resolution)", () => {
  it("resolves top-level references preserving existing backward-compatible behavior", () => {
    const args = { customerId: "{{step:1}}", reference: "REF-001" };
    const results = ["cust_123456"];
    const resolved = resolveRefs(args, results);
    expect(resolved).toEqual({ customerId: "cust_123456", reference: "REF-001" });
    // Proves immutability: original args object was not modified
    expect(args.customerId).toBe("{{step:1}}");
  });

  it("resolves multiple steps referenced in different top-level fields", () => {
    const args = { customerId: "{{step:1}}", opportunityId: "{{step:2}}", note: "Standard deal" };
    const results = ["cust_123456", "opp_789012"];
    const resolved = resolveRefs(args, results);
    expect(resolved).toEqual({
      customerId: "cust_123456",
      opportunityId: "opp_789012",
      note: "Standard deal",
    });
  });

  it("resolves references nested inside objects", () => {
    const args = {
      meta: {
        linkedCustomer: "{{step:1}}",
        tags: ["urgent", "vip"],
      },
      title: "Project Alpha",
    };
    const results = ["cust_9999"];
    const resolved = resolveRefs(args, results);
    expect(resolved).toEqual({
      meta: {
        linkedCustomer: "cust_9999",
        tags: ["urgent", "vip"],
      },
      title: "Project Alpha",
    });
    // Ensure original args was not mutated
    expect((args.meta as any).linkedCustomer).toBe("{{step:1}}");
  });

  it("resolves references nested inside arrays and array objects (line items)", () => {
    const args = {
      orderId: "SO-100",
      lines: [
        { product: "Widget A", productId: "{{step:1}}", qty: 10 },
        { product: "Widget B", productId: "{{step:2}}", qty: 5 },
      ],
    };
    const results = ["prod_111", "prod_222"];
    const resolved = resolveRefs(args, results);
    expect(resolved).toEqual({
      orderId: "SO-100",
      lines: [
        { product: "Widget A", productId: "prod_111", qty: 10 },
        { product: "Widget B", productId: "prod_222", qty: 5 },
      ],
    });
    // Ensure original args was not mutated
    expect(args.lines[0].productId).toBe("{{step:1}}");
  });

  it("safely ignores ordinary strings, numbers, dates, null and booleans", () => {
    const now = new Date();
    const args = {
      description: "Note with text {{step:1}} inside a longer sentence (not an exact match)",
      stepRefLike: "{step:1}",
      isCompany: true,
      amount: 45000,
      timestamp: now,
      nullField: null,
      undefinedField: undefined,
    };
    const results = ["rec_001"];
    const resolved = resolveRefs(args, results);
    expect(resolved.description).toBe("Note with text {{step:1}} inside a longer sentence (not an exact match)");
    expect(resolved.stepRefLike).toBe("{step:1}");
    expect(resolved.isCompany).toBe(true);
    expect(resolved.amount).toBe(45000);
    expect(resolved.timestamp).toBe(now);
    expect(resolved.nullField).toBeNull();
    expect(resolved.undefinedField).toBeUndefined();
  });

  it("throws CommandActionError when a referenced earlier step did not complete or has no result", () => {
    const args = {
      customerId: "{{step:2}}",
    };
    // Step 2 is not completed (results only has step 1)
    const results = ["cust_001"];
    expect(() => resolveRefs(args, results)).toThrow(CommandActionError);
    expect(() => resolveRefs(args, results)).toThrow("it depends on step 2, which did not complete");
  });

  it("throws CommandActionError when a nested reference points to an uncompleted step", () => {
    const args = {
      items: [
        { details: { parentId: "{{step:3}}" } },
      ],
    };
    const results = ["res_1", "res_2"];
    expect(() => resolveRefs(args, results)).toThrow(CommandActionError);
    expect(() => resolveRefs(args, results)).toThrow("it depends on step 3, which did not complete");
  });
});

describe("AI Brain: Planner ACC-08 and Capabilities Verification", () => {
  it("verifies planner ACC-08 prompt correction removes false 'inventory, HR' refusal while keeping restricted operations", async () => {
    // Read the planner source directly to verify the exact prompt text
    const fs = await import("fs");
    const path = await import("path");
    const plannerCode = fs.readFileSync(path.resolve(__dirname, "../../lib/ai/brain/planner.ts"), "utf-8");

    // Must NOT say: "inventory, HR…"
    expect(plannerCode).not.toContain("roles, inventory, HR…");

    // Must accurately state restricted operations that cannot be performed
    expect(plannerCode).toContain("deleting anything other than one lead, payments, journal posting, user role changes, stock adjustments…");

    // ID_FIELDS must include projectId
    expect(plannerCode).toContain("projectId: Project");
  });

  it("verifies describeDependent helpers in CRM and Projects produce clear contextual summaries", async () => {
    const { crm } = await import("@/lib/ai/brain/modules/crm");
    const { projects } = await import("@/lib/ai/brain/modules/projects");

    const refLabel = (ref: unknown) => {
      if (ref === "{{step:1}}") return '"Acme Corp" from step 1';
      if (ref === "{{step:2}}") return '"Website Redesign" from step 2';
      return undefined;
    };

    // CRM create_task describeDependent
    const createTaskTool = crm.write?.create_task;
    expect(createTaskTool?.describeDependent).toBeDefined();
    const taskSummary = createTaskTool?.describeDependent?.({
      title: "Schedule Discovery Call",
      dueInDays: 5,
      leadId: "{{step:1}}",
    }, refLabel);
    expect(taskSummary).toBe('Create CRM task "Schedule Discovery Call" linked to "Acme Corp" from step 1 due in 5 day(s), assigned to you.');

    // CRM create_contact describeDependent
    const createContactTool = crm.write?.create_contact;
    expect(createContactTool?.describeDependent).toBeDefined();
    const contactSummary = createContactTool?.describeDependent?.({
      first_name: "Jane",
      last_name: "Doe",
      accountId: "{{step:1}}",
    }, refLabel);
    expect(contactSummary).toBe('Create CRM contact "Jane Doe" at account "Acme Corp" from step 1.');

    // Projects update_project describeDependent
    const updateProjectTool = projects.write?.update_project;
    expect(updateProjectTool?.describeDependent).toBeDefined();
    const projectSummary = updateProjectTool?.describeDependent?.({
      projectId: "{{step:2}}",
    }, refLabel);
    expect(projectSummary).toBe('Update project "Website Redesign" from step 2 with proposed changes.');
  });
});

describe("AI Brain: Permission and Security Safeguards", () => {
  it("rejects unauthorized tool names outside the catalogue", async () => {
    const { requireToolAccess } = await import("@/lib/ai/brain/catalogue");
    const { ErpToolError } = await import("@/lib/ai/erpQuery");
    const scope = { tenantId: "test-tenant", userId: "user-1", role: "sales" };

    await expect(requireToolAccess("delete_database", scope)).rejects.toThrow(ErpToolError);
    await expect(requireToolAccess("delete_database", scope)).rejects.toThrow("This action isn't available to the assistant.");
  });

  it("requires a non-empty tenantId to access any tool", async () => {
    const { requireToolAccess } = await import("@/lib/ai/brain/catalogue");
    const { ErpToolError } = await import("@/lib/ai/erpQuery");
    const scope = { tenantId: "", userId: "user-1", role: "admin" };

    await expect(requireToolAccess("create_customer", scope)).rejects.toThrow(ErpToolError);
    await expect(requireToolAccess("create_customer", scope)).rejects.toThrow("Workspace is required.");
  });

  it("fails closed when role lacks permission for the module", async () => {
    const { requireToolAccess } = await import("@/lib/ai/brain/catalogue");
    const { ErpToolError } = await import("@/lib/ai/erpQuery");
    // hr role attempting finance write
    const scope = { tenantId: "test-tenant", userId: "user-1", role: "hr" };

    await expect(requireToolAccess("create_purchase_order", scope)).rejects.toThrow(ErpToolError);
  });
});

describe("AI Brain: Batch 3 — Dependency Metadata & Property-Aware Reference Resolution", () => {
  it("STEP_REF regex matches both legacy {{step:N}} and property-aware {{step:N.property}}", async () => {
    const { STEP_REF } = await import("@/lib/ai/brain/planner");

    // Legacy format
    const m1 = "{{step:1}}".match(STEP_REF);
    expect(m1).not.toBeNull();
    expect(m1![1]).toBe("1");
    expect(m1![2]).toBeUndefined();

    // Property format
    const m2 = "{{step:2.quoteNumber}}".match(STEP_REF);
    expect(m2).not.toBeNull();
    expect(m2![1]).toBe("2");
    expect(m2![2]).toBe("quoteNumber");

    const m3 = "{{step:3.id}}".match(STEP_REF);
    expect(m3).not.toBeNull();
    expect(m3![1]).toBe("3");
    expect(m3![2]).toBe("id");

    const m4 = "{{step:4.totalAmount}}".match(STEP_REF);
    expect(m4).not.toBeNull();
    expect(m4![1]).toBe("4");
    expect(m4![2]).toBe("totalAmount");

    // Invalid formats rejected
    expect("{step:1}".match(STEP_REF)).toBeNull();
    expect("{{step:}}".match(STEP_REF)).toBeNull();
    expect("{{step:abc}}".match(STEP_REF)).toBeNull();
    expect("{{step:1.invalid prop!}}".match(STEP_REF)).toBeNull();
    expect("prefix {{step:1}}".match(STEP_REF)).toBeNull();
  });

  it("resolves property references using rich execution results", async () => {
    const { resolveRefs } = await import("@/lib/ai/brain/executor");

    const results = [
      {
        id: "cust_123",
        properties: {
          id: "cust_123",
          name: "Acme Industries",
          email: "billing@acme.com",
          gstin: "27AABCU9603R1ZX",
        },
      },
      {
        id: "quote_456",
        properties: {
          id: "quote_456",
          quoteNumber: "QT-2026-0042",
          totalAmount: 150000,
          status: "draft",
        },
      },
    ];

    const args = {
      customerId: "{{step:1}}",
      customerExplicitId: "{{step:1.id}}",
      customerName: "{{step:1.name}}",
      customerEmail: "{{step:1.email}}",
      reference: "Per quote {{step:2.quoteNumber}}", // Not exact match, should stay string
      quoteRef: "{{step:2.quoteNumber}}",
      amount: "{{step:2.totalAmount}}",
    };

    const resolved = resolveRefs(args, results);
    expect(resolved.customerId).toBe("cust_123");
    expect(resolved.customerExplicitId).toBe("cust_123");
    expect(resolved.customerName).toBe("Acme Industries");
    expect(resolved.customerEmail).toBe("billing@acme.com");
    expect(resolved.reference).toBe("Per quote {{step:2.quoteNumber}}");
    expect(resolved.quoteRef).toBe("QT-2026-0042");
    expect(resolved.amount).toBe(150000);

    // Verify immutability of args
    expect(args.customerId).toBe("{{step:1}}");
    expect(args.customerName).toBe("{{step:1.name}}");
  });

  it("rejects property access when step result is a legacy string and property is requested", async () => {
    const { resolveRefs } = await import("@/lib/ai/brain/executor");

    const results = ["cust_123"]; // Legacy plain string result
    const args = {
      name: "{{step:1.name}}",
    };

    expect(() => resolveRefs(args, results)).toThrow(CommandActionError);
    expect(() => resolveRefs(args, results)).toThrow('cannot access property "name" on step 1 result');
  });

  it("throws CommandActionError when requested property was not produced by the step", async () => {
    const { resolveRefs } = await import("@/lib/ai/brain/executor");

    const results = [
      {
        id: "cust_123",
        properties: {
          id: "cust_123",
          name: "Acme Corp",
        },
      },
    ];

    const args = {
      taxNumber: "{{step:1.gstin}}", // Not in properties
    };

    expect(() => resolveRefs(args, results)).toThrow(CommandActionError);
    expect(() => resolveRefs(args, results)).toThrow('property "gstin" was not produced by step 1');
  });

  it("extractExportedProperties safely extracts allowlisted properties from tool outcome", async () => {
    const { extractExportedProperties } = await import("@/lib/ai/brain/executor");
    const { sales } = await import("@/lib/ai/brain/modules/sales");

    const createCustomerTool = sales.write?.create_customer;
    expect(createCustomerTool?.exportedProperties).toBeDefined();

    // Mock Customer mongoose document
    const mockCustomerDoc = {
      _id: "67890abcdef1234567890ab",
      header: {
        name: "Zenith Global",
        displayName: "Zenith Global",
        is_company: true,
      },
      contact_details: {
        email: "contact@zenith.com",
        phone: "+91 98765 43210",
      },
      gstin: "29ABCDE1234F1Z5",
      // Sensitive or internal fields that must never be exposed
      passwordHash: "super-secret-hash",
      internalNotes: "VIP client",
      __v: 0,
      toObject() {
        return {
          _id: this._id,
          header: this.header,
          contact_details: this.contact_details,
          gstin: this.gstin,
          passwordHash: this.passwordHash,
          internalNotes: this.internalNotes,
          __v: this.__v,
        };
      },
    };

    const outcome = {
      resultRef: "67890abcdef1234567890ab",
      result: mockCustomerDoc,
    };

    const exported = extractExportedProperties(createCustomerTool, outcome);
    expect(exported).toEqual({
      id: "67890abcdef1234567890ab",
      name: "Zenith Global",
      email: "contact@zenith.com",
      phone: "+91 98765 43210",
      gstin: "29ABCDE1234F1Z5",
      is_company: true,
    });

    // Ensure sensitive properties were NOT included
    expect((exported as any).passwordHash).toBeUndefined();
    expect((exported as any).internalNotes).toBeUndefined();
    expect((exported as any).__v).toBeUndefined();

    // Verify resolved input parameters cannot be mistaken for execution output
    const outcomeMissingFields = {
      resultRef: "67890abcdef1234567890ab",
      result: {
        _id: "67890abcdef1234567890ab",
        header: { name: "Zenith Global" }, // no email, phone, gstin, or is_company produced
      },
    };
    const exportedPartial = extractExportedProperties(createCustomerTool, outcomeMissingFields);
    expect(exportedPartial.name).toBe("Zenith Global");
    expect(exportedPartial.email).toBeUndefined();
    expect(exportedPartial.phone).toBeUndefined();
    expect(exportedPartial.gstin).toBeUndefined();
  });

  it("verifies server-side tool definitions declare exportedProperties allowlists", async () => {
    const { sales } = await import("@/lib/ai/brain/modules/sales");
    const { crm } = await import("@/lib/ai/brain/modules/crm");
    const { projects } = await import("@/lib/ai/brain/modules/projects");
    const { finance } = await import("@/lib/ai/brain/modules/finance");

    // Sales tools
    expect(sales.write?.create_customer?.exportedProperties).toContain("name");
    expect(sales.write?.create_customer?.exportedProperties).toContain("email");
    expect(sales.write?.create_quote?.exportedProperties).toContain("quoteNumber");
    expect(sales.write?.create_quote?.exportedProperties).toContain("totalAmount");
    expect(sales.write?.create_invoice?.exportedProperties).toContain("invoiceNumber");
    expect(sales.write?.create_sales_order?.exportedProperties).toContain("orderNumber");

    // CRM tools
    expect(crm.write?.create_lead?.exportedProperties).toContain("lead_name");
    expect(crm.write?.create_opportunity?.exportedProperties).toContain("deal_name");
    expect(crm.write?.create_opportunity?.exportedProperties).toContain("amount");
    expect(crm.write?.create_task?.exportedProperties).toContain("title");
    expect(crm.write?.create_contact?.exportedProperties).toContain("first_name");
    expect(crm.write?.create_account?.exportedProperties).toContain("company_name");

    // Projects & Finance
    expect(projects.write?.create_project?.exportedProperties).toContain("name");
    expect(projects.write?.create_project?.exportedProperties).toContain("status");
    expect(finance.write?.create_purchase_order?.exportedProperties).toContain("name");
  });

  it("confirmPlan skips dependent steps when prerequisite step fails and reports prerequisite error", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");

    const mockProposal = {
      _id: "67890plan1234567890abcdef",
      expiresAt: new Date(Date.now() + 60000),
      params: {
        conversationId: "test-conv-deps",
        steps: [
          {
            tool: "create_customer",
            args: { name: "Fail Corp" },
            summary: "Create customer Fail Corp",
            status: "pending",
          },
          {
            tool: "create_invoice",
            args: { customerId: "{{step:1}}", customerName: "{{step:1.name}}", lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }] },
            summary: "Create invoice for Fail Corp",
            status: "pending",
            dependsOn: [1],
          },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
      lean: async () => JSON.parse(JSON.stringify(mockProposal)),
    } as any);

    let recordedUpdatedProposal: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdatedProposal = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    // Mock execute of create_customer to throw CommandActionError
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockRejectedValue(new CommandActionError("Database write refused"));

    // Mock catalogue requireToolAccess to avoid live DB connections
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const precheckSpy = vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);

    try {
      const scope = { tenantId: "test-tenant", userId: "507f1f77bcf86cd799439011", role: "sales" };
      const outcome = await confirmPlan(scope, "test-conv-deps");

      // Verify execution stopped and reported failure
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("✗ 1. Create customer Fail Corp — NOT done: Database write refused");
      expect(outcome.message).toContain("– 2. Create invoice for Fail Corp — skipped (prerequisite step 1 did not complete)");

      // Check saved proposal status
      expect(recordedUpdatedProposal?.$set?.["params.outcome"]).toBe("failed");
      const savedSteps = recordedUpdatedProposal?.$set?.["params.steps"];
      expect(savedSteps[0].status).toBe("failed");
      expect(savedSteps[1].status).toBe("skipped");
      expect(savedSteps[1].error).toBe("prerequisite step 1 did not complete");
    } finally {
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      executeSpy.mockRestore();
      requireToolSpy.mockRestore();
      precheckSpy.mockRestore();
    }
  });

  it("confirmPlan executes multiple steps, extracts exported properties, and resolves references in dependent step", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const audit = await import("@/lib/ai/brain/audit");

    const mockProposal = {
      _id: "507f1f77bcf86cd799439012",
      expiresAt: new Date(Date.now() + 60000),
      params: {
        conversationId: "test-conv-success",
        steps: [
          {
            tool: "create_customer",
            args: { name: "Apex Ltd", email: "apex@ltd.com" },
            summary: "Create customer Apex Ltd",
            status: "pending",
          },
          {
            tool: "create_invoice",
            args: {
              customerId: "{{step:1}}",
              customerName: "{{step:1.name}}",
              notes: "{{step:1.email}}",
              lineItems: [{ name: "Consulting", qty: 2, unitPrice: 5000 }],
            },
            summary: "Create draft invoice for Apex Ltd",
            status: "pending",
            dependsOn: [1],
          },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
      lean: async () => JSON.parse(JSON.stringify(mockProposal)),
    } as any);

    let recordedUpdatedProposal: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdatedProposal = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    const catalogue = await import("@/lib/ai/brain/catalogue");
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const precheckCustSpy = vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
    const precheckInvSpy = vi.spyOn(WRITE_TOOLS.create_invoice, "precheck" as any).mockResolvedValue(undefined);
    const verifyCustSpy = vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(true);
    const verifyInvSpy = vi.spyOn(WRITE_TOOLS.create_invoice, "verify" as any).mockResolvedValue(true);
    const recordActionSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);

    const executedSteps: { name: string; args: any }[] = [];
    const custExecuteSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockImplementation(async (args) => {
      executedSteps.push({ name: "create_customer", args });
      return {
        resultRef: "cust_apex_999",
        result: {
          _id: "cust_apex_999",
          header: { name: "Apex Ltd", displayName: "Apex Ltd", is_company: true },
          contact_details: { email: "apex@ltd.com" },
        },
      };
    });

    const invExecuteSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute").mockImplementation(async (args) => {
      executedSteps.push({ name: "create_invoice", args });
      return {
        resultRef: "inv_apex_001",
        result: {
          _id: "inv_apex_001",
          number: "INV-2026-0001",
          totalAmount: 10000,
          status: "draft",
        },
      };
    });

    try {
      const scope = { tenantId: "test-tenant", userId: "507f1f77bcf86cd799439011", role: "sales" };
      const outcome = await confirmPlan(scope, "test-conv-success");

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("Done. All 2 steps completed and verified");
      expect(outcome.message).toContain("✓ 1. Create customer Apex Ltd — done and verified.");
      expect(outcome.message).toContain("✓ 2. Create draft invoice for Apex Ltd — done and verified.");

      // Check executed step args to confirm resolveRefs substituted the values
      expect(executedSteps).toHaveLength(2);
      expect(executedSteps[1].args.customerId).toBe("cust_apex_999");
      expect(executedSteps[1].args.customerName).toBe("Apex Ltd");
      expect(executedSteps[1].args.notes).toBe("apex@ltd.com");

      // Verify original proposal params were NOT mutated
      expect(mockProposal.params.steps[1].args.customerId).toBe("{{step:1}}");
      expect(mockProposal.params.steps[1].args.customerName).toBe("{{step:1.name}}");
      expect(mockProposal.params.steps[1].args.notes).toBe("{{step:1.email}}");

      // Verify saved proposal record
      expect(recordedUpdatedProposal?.$set?.["params.outcome"]).toBe("completed");
      const savedSteps = recordedUpdatedProposal?.$set?.["params.steps"];
      expect(savedSteps[0].status).toBe("done");
      expect(savedSteps[0].resultRef).toBe("cust_apex_999");
      expect(savedSteps[1].status).toBe("done");
      expect(savedSteps[1].resultRef).toBe("inv_apex_001");
    } finally {
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      precheckCustSpy.mockRestore();
      precheckInvSpy.mockRestore();
      verifyCustSpy.mockRestore();
      verifyInvSpy.mockRestore();
      custExecuteSpy.mockRestore();
      invExecuteSpy.mockRestore();
      recordActionSpy.mockRestore();
    }
  });

  it("buildPlan validates property references and computes dependsOn metadata", async () => {
    const { buildPlan } = await import("@/lib/ai/brain/planner");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");

    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const updateManySpy = vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
    const precheckSpy = vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);

    let createdProposal: any = null;
    const createSpy = vi.spyOn(AiCommandProposal, "create").mockImplementation(async (doc: any) => {
      createdProposal = doc;
      return { _id: "507f1f77bcf86cd799439099", ...doc };
    });

    const scope = { tenantId: "test-tenant", userId: "507f1f77bcf86cd799439011", role: "sales" };

    try {
      // 1. Forward reference rejected
      const forwardRefResult = await buildPlan(
        [
          { name: "create_invoice", args: { customerId: "{{step:2}}", lineItems: [{ name: "Item", qty: 1, unitPrice: 100 }] } },
          { name: "create_customer", args: { name: "Future Corp" } },
        ],
        scope,
        "conv-fwd"
      );
      expect(forwardRefResult.kind).toBe("reply");
      expect((forwardRefResult as any).message).toContain("referred to a later or missing step");

      // 2. Unexported property rejected
      const unexportedResult = await buildPlan(
        [
          { name: "create_customer", args: { name: "Test Corp" } },
          { name: "create_invoice", args: { customerId: "{{step:1}}", notes: "{{step:1.unexportedSecretField}}", lineItems: [{ name: "Item", qty: 1, unitPrice: 100 }] } },
        ],
        scope,
        "conv-unexported"
      );
      expect(unexportedResult.kind).toBe("reply");
      expect((unexportedResult as any).message).toContain('requested unexported property "unexportedSecretField" from step 1');

      // 3. Valid dependent references produce correct dependsOn metadata
      const validResult = await buildPlan(
        [
          { name: "create_customer", args: { name: "Valid Corp" } },
          { name: "create_invoice", args: { customerId: "{{step:1}}", customerName: "{{step:1.name}}", lineItems: [{ name: "Item", qty: 1, unitPrice: 100 }] } },
        ],
        scope,
        "conv-valid"
      );
      expect(validResult.kind).toBe("plan");
      expect(createdProposal).not.toBeNull();
      const steps = createdProposal.params.steps;
      expect(steps[0].dependsOn).toEqual([]);
      expect(steps[1].dependsOn).toEqual([1]);
    } finally {
      requireToolSpy.mockRestore();
      updateManySpy.mockRestore();
      createSpy.mockRestore();
      precheckSpy.mockRestore();
    }
  });
});

describe("Batch 4: Universal Dependent Previews (Objective A)", () => {
  it("Finance: create_purchase_order.describeDependent generates meaningful upstream references", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const poTool = WRITE_TOOLS.create_purchase_order;
    expect(poTool.describeDependent).toBeDefined();

    const refLabel = (ref: unknown) => (ref === "{{step:1}}" ? '"Acme Supplies" from step 1' : undefined);

    // With resolved upstream supplier and line items
    const preview1 = poTool.describeDependent!(
      {
        supplierId: "{{step:1}}",
        lines: [{ product: "Steel Rods", qty: 50, unitPrice: 200 }],
      },
      refLabel
    );
    expect(preview1).toContain('Create a DRAFT purchase order with supplier "Acme Supplies" from step 1');
    expect(preview1).toContain("50 × Steel Rods at ₹200");
    expect(preview1).toContain("Saved as a draft; nothing is sent to the supplier or received.");

    // Fallback when supplier is not given
    const preview2 = poTool.describeDependent!({ lines: [] }, () => undefined);
    expect(preview2).toContain("Create a DRAFT purchase order with supplier supplier (not given)");
  });

  it("Inventory: create_goods_receipt.describeDependent generates meaningful upstream references", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const grTool = WRITE_TOOLS.create_goods_receipt;
    expect(grTool.describeDependent).toBeDefined();
    expect(grTool.exportedProperties).toEqual(["id", "purchaseOrder", "status", "qcStatus"]);

    const refLabel = (ref: unknown) => (ref === "{{step:1}}" ? "purchase order PO-2026-001 from step 1" : undefined);

    // With upstream purchase order reference and receiveAll
    const preview1 = grTool.describeDependent!(
      {
        purchaseOrder: "{{step:1}}",
        receiveAll: true,
      },
      refLabel
    );
    expect(preview1).toContain("Record goods received (all remaining items) against purchase order PO-2026-001 from step 1");
    expect(preview1).toContain('Saved as "Goods received — QC pending"');
    expect(preview1).toContain("Receipts screen");

    // With partial lines and supplier name
    const preview2 = grTool.describeDependent!(
      {
        purchaseOrder: "PO-999",
        supplierName: "Apex Logistics",
        lines: [{ product: "Boxes", qty: 20 }],
      },
      () => undefined
    );
    expect(preview2).toContain("Record goods received (20 × Boxes) against purchase order PO-999 (supplier: Apex Logistics)");
  });

  it("HR: create_leave_request.describeDependent generates meaningful upstream references", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const hrTool = WRITE_TOOLS.create_leave_request;
    expect(hrTool.describeDependent).toBeDefined();
    expect(hrTool.exportedProperties).toEqual(["id", "employeeId", "leaveType", "status", "totalDays"]);

    const refLabel = (ref: unknown) => (ref === "{{step:1}}" ? '"John Doe" from step 1' : undefined);

    const preview1 = hrTool.describeDependent!(
      {
        employeeId: "{{step:1}}",
        leaveType: "sick",
        startDate: "2026-12-01",
        endDate: "2026-12-03",
        reason: "Flu symptoms",
      },
      refLabel
    );
    expect(preview1).toContain('Submit a pending sick leave request for "John Doe" from step 1');
    expect(preview1).toContain("from 2026-12-01 to 2026-12-03");
    expect(preview1).toContain('reason: "Flu symptoms"');
    expect(preview1).toContain("Balance and eligibility are checked when the step runs; leave is deducted only upon manager approval.");
  });

  it("Manufacturing: create_production_order.describeDependent generates meaningful upstream references", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const moTool = WRITE_TOOLS.create_production_order;
    expect(moTool.describeDependent).toBeDefined();
    expect(moTool.exportedProperties).toEqual(["id", "name", "productionStatus", "status", "productId"]);

    const refLabel = (ref: unknown) => {
      if (ref === "{{step:1}}") return '"Solar Inverter" from step 1';
      if (ref === "{{step:2}}") return '"Expansion Project" from step 2';
      return undefined;
    };

    const preview1 = moTool.describeDependent!(
      {
        productId: "{{step:1}}",
        projectId: "{{step:2}}",
        quantity: 100,
        scheduledDate: "2026-12-15",
      },
      refLabel
    );
    expect(preview1).toContain('Create a draft production order for 100 units of "Solar Inverter" from step 1 in Demand / Forecast stage for project "Expansion Project" from step 2, scheduled for 2026-12-15.');
    expect(preview1).toContain("BOM requirements and components are resolved when the step runs.");
  });
});

describe("Batch 4: Project-Linked Task Creation (Objective B)", () => {
  it("registers create_project_task tool in projects module with required properties and specs", async () => {
    const { WRITE_TOOLS, toolModule } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");

    expect(toolModule("create_project_task")).toBe("projects");
    const tool = WRITE_TOOLS.create_project_task;
    expect(tool).toBeDefined();
    expect(tool.action).toBe("create_project_task");
    expect(tool.exportedProperties).toEqual(["id", "title", "status", "priority", "projectId", "dueDate", "assigneeId"]);
    expect(tool.describeDependent).toBeDefined();

    const action = COMMAND_ACTIONS.create_project_task;
    expect(action).toBeDefined();
    expect(action.module).toBe("projects");
    expect(action.destructive).toBe(false);
    expect(action.brainOnly).toBe(true);
  });

  it("create_project_task.precheck validates title and project requirements", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { default: User } = await import("@/models/auth/User");
    const tool = WRITE_TOOLS.create_project_task;
    const scope = { tenantId: "test-tenant", userId: "507f1f77bcf86cd799439011", role: "admin" };

    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({ role: "admin", userRole: "admin" }),
      }),
    } as any);

    try {
      // Missing title
      const res1 = await tool.precheck({ projectId: "507f1f77bcf86cd799439001" }, scope);
      expect(res1?.ask).toContain("What is the task's title?");

      // Title too long
      const res2 = await tool.precheck({ title: "A".repeat(201), projectId: "507f1f77bcf86cd799439001" }, scope);
      expect(res2?.ask).toContain("200 characters or fewer");

      // Missing project
      const res3 = await tool.precheck({ title: "Design Logo" }, scope);
      expect(res3?.ask).toContain("Which project is this task for?");

      // Invalid priority
      const res4 = await tool.precheck({ title: "Design Logo", project: "Alpha", priority: "super-urgent" }, scope);
      expect(res4?.ask).toContain("Invalid priority");

      // Invalid status
      const res5 = await tool.precheck({ title: "Design Logo", project: "Alpha", status: "flying" }, scope);
      expect(res5?.ask).toContain("Invalid status");

      // Valid args
      const res6 = await tool.precheck({ title: "Design Logo", project: "Alpha", priority: "high", status: "todo" }, scope);
      expect(res6).toBeUndefined();
    } finally {
      userSpy.mockRestore();
    }
  });

  it("create_project_task.describeDependent generates meaningful upstream project links", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const tool = WRITE_TOOLS.create_project_task;

    const refLabel = (ref: unknown) => (ref === "{{step:1}}" ? '"Website Redesign" from step 1' : undefined);

    const preview = tool.describeDependent!(
      {
        title: "Create Mockups",
        projectId: "{{step:1}}",
        assignee: "Alice Smith",
        priority: "high",
        dueDate: "2026-12-10",
      },
      refLabel
    );
    expect(preview).toBe('Create task "Create Mockups" for project "Website Redesign" from step 1 assigned to Alice Smith, priority high (due 2026-12-10).');
  });

  it("resolveProjectForTask enforces strict tenant isolation and unambiguous matching", async () => {
    const { resolveProjectForTask } = await import("@/lib/ai/commandActions");
    const { default: Project } = await import("@/models/shared/Project");

    // 1. Missing query throws
    await expect(resolveProjectForTask({}, "t1")).rejects.toThrow("Which project is this task for?");

    // 2. Cross-tenant lookup fails: Project exists in t2 but not t1
    const pId = "507f1f77bcf86cd799439011";
    const findOneSpy = vi.spyOn(Project, "findOne").mockImplementation(({ _id, tenantId }: any) => {
      if (String(_id) === pId && tenantId === "t2") {
        return { lean: () => Promise.resolve({ _id: pId, name: "Secret Project", tenantId: "t2" }) } as any;
      }
      return { lean: () => Promise.resolve(null) } as any;
    });

    try {
      await expect(resolveProjectForTask({ projectId: pId }, "t1")).rejects.toThrow("No project matching that ID was found in your workspace.");

      // Same project succeeds within matching tenant
      const found = await resolveProjectForTask({ projectId: pId }, "t2");
      expect(found._id).toBe(pId);
      expect(found.name).toBe("Secret Project");
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("projectTaskPlan correctly constructs task body and preview with project link", async () => {
    const { projectTaskPlan } = await import("@/lib/ai/commandActions");
    const { default: Project } = await import("@/models/shared/Project");

    const pId = "507f1f77bcf86cd799439022";
    const findOneSpy = vi.spyOn(Project, "findOne").mockReturnValue({
      lean: () => Promise.resolve({ _id: pId, name: "ERP Migration", tenantId: "t1" }),
    } as any);

    try {
      const plan = await projectTaskPlan(
        {
          title: "Database schema migration",
          projectId: pId,
          priority: "high",
          status: "in_progress",
          description: "Run migrations for new schema",
        },
        "t1"
      );

      expect(plan.title).toBe("Database schema migration");
      expect(plan.projectId).toBe(pId);
      expect(plan.projectName).toBe("ERP Migration");
      expect((plan.body as any).project).toBe(pId);
      expect((plan.body as any).priority).toBe("high");
      expect((plan.body as any).status).toBe("in_progress");
      expect((plan.body as any).description).toBe("Run migrations for new schema");
      expect(plan.summary).toContain('Create project task "Database schema migration" for project "ERP Migration"');
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("extractExportedProperties extracts project task fields including projectId and assigneeId", async () => {
    const { extractExportedProperties } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const tool = WRITE_TOOLS.create_project_task;

    const outcome = {
      resultRef: "task_12345",
      result: {
        _id: "task_12345",
        title: "Frontend Wireframes",
        status: "todo",
        priority: "urgent",
        project: "proj_9999",
        assignee: "user_7777",
        dueDate: new Date("2026-12-25T00:00:00.000Z"),
      },
    };

    const exported = extractExportedProperties(tool, outcome);
    expect(exported).toEqual({
      id: "task_12345",
      title: "Frontend Wireframes",
      status: "todo",
      priority: "urgent",
      projectId: "proj_9999",
      assigneeId: "user_7777",
      dueDate: "2026-12-25T00:00:00.000Z",
    });
  });

  it("create_project_task.verify checks task existence and project association", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const tool = WRITE_TOOLS.create_project_task;
    const { default: AdminTask } = await import("@/models/admin/Task");

    const tId = "507f1f77bcf86cd799439033";
    const pId = "507f1f77bcf86cd799439044";

    const findOneSpy = vi.spyOn(AdminTask, "findOne").mockImplementation(({ _id, tenantId }: any) => {
      if (String(_id) === tId && tenantId === "t1") {
        return {
          select: () => ({
            lean: () => Promise.resolve({ _id: tId, title: "Task 1", project: pId }),
          }),
        } as any;
      }
      return {
        select: () => ({
          lean: () => Promise.resolve(null),
        }),
      } as any;
    });

    try {
      // 1. Matches ID and matching projectId
      const ok1 = await tool.verify(tId, { projectId: pId }, "t1");
      expect(ok1).toBe(true);

      // 2. Mismatched projectId returns false
      const ok2 = await tool.verify(tId, { projectId: "507f1f77bcf86cd799439099" }, "t1");
      expect(ok2).toBe(false);

      // 3. Different tenant returns false
      const ok3 = await tool.verify(tId, { projectId: pId }, "foreign-tenant");
      expect(ok3).toBe(false);
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("multi-step workflow: create_project -> create_project_task resolves references and executes seamlessly", async () => {
    const { buildPlan } = await import("@/lib/ai/brain/planner");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const audit = await import("@/lib/ai/brain/audit");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");

    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const updateManySpy = vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
    const recordActionSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({ role: "admin", userRole: "admin" }),
      }),
    } as any);

    let storedProposal: any = null;
    const createSpy = vi.spyOn(AiCommandProposal, "create").mockImplementation(async (doc: any) => {
      storedProposal = { _id: "507f1f77bcf86cd799439099", ...doc };
      return storedProposal;
    });

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => storedProposal }),
        lean: async () => storedProposal,
      }),
    } as any);

    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation(() => ({
      lean: async () => JSON.parse(JSON.stringify(storedProposal)),
    } as any));

    let executedUpdate: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      executedUpdate = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);
    const verifyTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "verify" as any).mockResolvedValue(true);
    const precheckTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "precheck" as any).mockResolvedValue(undefined);
    const projPreviewSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "buildPreview").mockResolvedValue({
      summary: 'Create project "Website Redesign" with status "planning", priority "High", and initial progress 0%.',
      preview: { "Project Name": "Website Redesign", Status: "planning", Priority: "High" },
    } as any);

    const executedSteps: { action: string; args: any }[] = [];
    const projExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "execute").mockImplementation(async (args) => {
      executedSteps.push({ action: "create_project", args });
      return {
        resultRef: "507f1f77bcf86cd799439001",
        result: {
          _id: "507f1f77bcf86cd799439001",
          name: "Website Redesign",
          status: "planning",
          priority: "High",
        },
      };
    });

    const taskExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute").mockImplementation(async (args) => {
      executedSteps.push({ action: "create_project_task", args });
      return {
        resultRef: "507f1f77bcf86cd799439002",
        result: {
          _id: "507f1f77bcf86cd799439002",
          title: "Design UI Mockups",
          project: "507f1f77bcf86cd799439001",
          status: "todo",
          priority: "high",
        },
      };
    });

    try {
      const scope = { tenantId: "test-tenant", userId: "507f1f77bcf86cd799439011", role: "admin" };

      // Phase 1: Planning
      const planRes = await buildPlan(
        [
          { name: "create_project", args: { name: "Website Redesign", priority: "High" } },
          { name: "create_project_task", args: { title: "Design UI Mockups", projectId: "{{step:1.id}}", priority: "high" } },
        ],
        scope,
        "conv-proj-wf"
      );

      expect(planRes.kind).toBe("plan");
      expect(storedProposal).not.toBeNull();
      const planSteps = storedProposal.params.steps;
      expect(planSteps).toHaveLength(2);
      expect(planSteps[0].dependsOn).toEqual([]);
      expect(planSteps[1].dependsOn).toEqual([1]);
      expect(planSteps[1].summary).toContain('Create task "Design UI Mockups" for project "Website Redesign" from step 1');

      // Phase 2: Execution & Confirmation
      const execRes = await confirmPlan(scope, "conv-proj-wf");
      expect(execRes.ranAny).toBe(true);
      expect(execRes.message).toContain("All 2 steps completed and verified");
      expect(execRes.message).toContain("✓ 1.");
      expect(execRes.message).toContain("✓ 2.");

      // Verify that step 2 received the resolved projectId from step 1
      expect(executedSteps).toHaveLength(2);
      expect(executedSteps[0].action).toBe("create_project");
      expect(executedSteps[1].action).toBe("create_project_task");
      expect(executedSteps[1].args.projectId).toBe("507f1f77bcf86cd799439001");
    } finally {
      requireToolSpy.mockRestore();
      updateManySpy.mockRestore();
      recordActionSpy.mockRestore();
      userSpy.mockRestore();
      createSpy.mockRestore();
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      verifyProjSpy.mockRestore();
      verifyTaskSpy.mockRestore();
      precheckTaskSpy.mockRestore();
      projPreviewSpy.mockRestore();
      projExecSpy.mockRestore();
      taskExecSpy.mockRestore();
    }
  });
});

describe("Batch 5: Resilient Execution State Tracking & Stale Lock Reconciliation", () => {
  it("tracks execution ownership, updates heartbeat, and persists progress after each step", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const audit = await import("@/lib/ai/brain/audit");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");

    const scope = { tenantId: "t-track", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({ role: "admin", userRole: "admin" }),
      }),
    } as any);
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439055",
      tenantId: "t-track",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-track",
        steps: [
          { tool: "create_project", args: { name: "Project P1" }, summary: 'Create project "Project P1"', status: "pending" },
          { tool: "create_project_task", args: { title: "Task T1", projectId: "{{step:1.id}}" }, summary: 'Create task "Task T1"', status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    let lockedProposal: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      lockedProposal = JSON.parse(JSON.stringify(mockProposal));
      lockedProposal.params.executing = true;
      lockedProposal.params.execution = update.$set["params.execution"];
      return { lean: async () => lockedProposal } as any;
    });

    const updateOps: any[] = [];
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      updateOps.push(update);
      return { matchedCount: 1, modifiedCount: 1 };
    });

    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const recordActionSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);
    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);
    const verifyTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "verify" as any).mockResolvedValue(true);
    const precheckTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "precheck" as any).mockResolvedValue(undefined);

    const projExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439071",
      result: { _id: "507f1f77bcf86cd799439071", name: "Project P1", status: "planning" },
    });
    const taskExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439072",
      result: { _id: "507f1f77bcf86cd799439072", title: "Task T1", project: "507f1f77bcf86cd799439071" },
    });

    try {
      const outcome = await confirmPlan(scope, "conv-track");
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 2 steps completed and verified");

      // Verify execution ownership was initialized
      expect(lockedProposal.params.execution).toBeDefined();
      expect(lockedProposal.params.execution.runId).toMatch(/^run_/);
      expect(lockedProposal.params.execution.status).toBe("running");

      // Verify that updateOne was called incrementally to persist progress and heartbeat
      // Expect calls:
      // 1. Before step 0 (heartbeat + step 0)
      // 2. After step 0 (progress persistence + heartbeat)
      // 3. Before step 1 (heartbeat + step 1)
      // 4. After step 1 (progress persistence + heartbeat)
      // 5. Final completion update
      expect(updateOps.length).toBeGreaterThanOrEqual(5);

      // Verify step 1 progress persistence
      const step1Persistence = updateOps.find((op) => op.$set?.["params.execution.currentStep"] === 1 && op.$set?.["params.steps"]?.[0]?.status === "done");
      expect(step1Persistence).toBeDefined();
      expect(step1Persistence.$set["params.results"][0].id).toBe("507f1f77bcf86cd799439071");

      // Verify final execution outcome
      const finalUpdate = updateOps[updateOps.length - 1];
      expect(finalUpdate.$set.status).toBe("executed");
      expect(finalUpdate.$set["params.outcome"]).toBe("completed");
      expect(finalUpdate.$set["params.executing"]).toBe(false);
      expect(finalUpdate.$set["params.execution.status"]).toBe("completed");
    } finally {
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      recordActionSpy.mockRestore();
      verifyProjSpy.mockRestore();
      verifyTaskSpy.mockRestore();
      precheckTaskSpy.mockRestore();
      userSpy.mockRestore();
      projExecSpy.mockRestore();
      taskExecSpy.mockRestore();
    }
  });

  it("rejects concurrent confirmation attempts when lock is actively running", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-active", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439088",
      tenantId: "t-active",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-active",
        executing: true, // Currently locked
        execution: {
          runId: "run_active_123",
          startedAt: new Date(),
          heartbeatAt: new Date(Date.now() - 5000), // Fresh heartbeat (5 seconds ago)
          currentStep: 0,
          status: "running",
        },
        steps: [{ tool: "create_project", args: { name: "Active P" }, summary: "Create project", status: "pending" }],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    try {
      await expect(confirmPlan(scope, "conv-active")).rejects.toThrow("This plan is already being run.");
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("detects stale execution, verifies previous successful steps, leaves uncertain interrupted step, and skips downstream", async () => {
    const { confirmPlan, reconcileStaleProposal } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-stale", userId: "507f1f77bcf86cd799439011", role: "admin" };
    // Simulated state after server restart mid-execution:
    // Step 0 succeeded, progress was persisted.
    // Step 1 was in-flight when server crashed.
    // Step 2 was pending.
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439099",
      tenantId: "t-stale",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-stale",
        executing: true,
        execution: {
          runId: "run_dead_456",
          startedAt: new Date(Date.now() - 600000),
          heartbeatAt: new Date(Date.now() - 300000), // Stale heartbeat (5 minutes ago > 2 min timeout)
          currentStep: 1,
          status: "running",
        },
        steps: [
          { tool: "create_project", args: { name: "Project Alpha" }, summary: 'Create project "Project Alpha"', status: "done", resultRef: "507f1f77bcf86cd799439001" },
          { tool: "create_project_task", args: { title: "Wireframes", projectId: "{{step:1.id}}" }, summary: 'Create task "Wireframes"', status: "running" },
          { tool: "create_purchase_order", args: { lines: [] }, summary: "Create PO", status: "pending" },
        ],
        results: [{ id: "507f1f77bcf86cd799439001", properties: { id: "507f1f77bcf86cd799439001", name: "Project Alpha" } }],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    let recordedUpdate: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdate = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    // Step 0 record verified in database
    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);

    let claimedDoc: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      claimedDoc = JSON.parse(JSON.stringify(mockProposal));
      if (update?.$set?.["params.execution.runId"]) {
        claimedDoc.params.execution.runId = update.$set["params.execution.runId"];
      }
      return { lean: async () => claimedDoc } as any;
    });

    try {
      // Calling confirmPlan on the stale proposal automatically triggers reconciliation
      const res = await confirmPlan(scope, "conv-stale");

      expect(res.ranAny).toBe(true);
      expect((res as any).reconciled).toBe(true);

      // Verify report reflects exact status of all 3 steps
      expect(res.message).toContain('✓ 1. Create project "Project Alpha" — reconciled: completed and verified in database.');
      expect(res.message).toContain('? 2. Create task "Wireframes" — INTERRUPTED: outcome uncertain');
      expect(res.message).toContain("– 3. Create PO — skipped (prerequisite step 2 was interrupted)");
      expect(res.message).toContain("Manual verification required");

      // Verify persisted reconciliation outcome
      expect(recordedUpdate).not.toBeNull();
      expect(recordedUpdate.$set.status).toBe("executed");
      expect(recordedUpdate.$set["params.outcome"]).toBe("interrupted");
      expect(recordedUpdate.$set["params.executing"]).toBe(false);
      expect(recordedUpdate.$set["params.execution.status"]).toBe("interrupted");

      // Step 0 was preserved
      const updatedSteps = recordedUpdate.$set["params.steps"];
      expect(updatedSteps[0].status).toBe("done");
      // Step 1 was marked interrupted with uncertainty flag
      expect(updatedSteps[1].status).toBe("interrupted");
      expect(updatedSteps[1].isUncertain).toBe(true);
      // Step 2 was marked skipped
      expect(updatedSteps[2].status).toBe("skipped");
    } finally {
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      verifyProjSpy.mockRestore();
    }
  });

  it("reconciles plan where all steps completed before crash and updates outcome to completed without re-execution", async () => {
    const { reconcileStaleProposal } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-full", userId: "507f1f77bcf86cd799439011", role: "admin" };
    // Simulated state: Both steps executed, but crash occurred before final status update
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439088",
      tenantId: "t-full",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-full",
        executing: true,
        execution: {
          runId: "run_full_789",
          startedAt: new Date(Date.now() - 300000),
          heartbeatAt: new Date(Date.now() - 250000),
          currentStep: 2,
          status: "running",
        },
        steps: [
          { tool: "create_project", args: { name: "Project Beta" }, summary: 'Create project "Project Beta"', status: "done", resultRef: "507f1f77bcf86cd799439001" },
          { tool: "create_project_task", args: { title: "Setup Database", projectId: "507f1f77bcf86cd799439001" }, summary: 'Create task "Setup Database"', status: "done", resultRef: "507f1f77bcf86cd799439002" },
        ],
        results: [
          { id: "507f1f77bcf86cd799439001", properties: { id: "507f1f77bcf86cd799439001" } },
          { id: "507f1f77bcf86cd799439002", properties: { id: "507f1f77bcf86cd799439002" } },
        ],
      },
    };

    let recordedUpdate: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdate = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    let claimedDoc: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      claimedDoc = JSON.parse(JSON.stringify(mockProposal));
      if (update?.$set?.["params.execution.runId"]) {
        claimedDoc.params.execution.runId = update.$set["params.execution.runId"];
      }
      return { lean: async () => claimedDoc } as any;
    });

    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);
    const verifyTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "verify" as any).mockResolvedValue(true);
    const precheckTaskSpy = vi.spyOn(WRITE_TOOLS.create_project_task, "precheck" as any).mockResolvedValue(undefined);

    try {
      const res = await reconcileStaleProposal(mockProposal, scope);
      expect(res.reconciled).toBe(true);
      expect(res.message).toContain("all 2 step(s) completed successfully");
      expect(res.message).toContain("✓ 1.");
      expect(res.message).toContain("✓ 2.");

      expect(recordedUpdate.$set.status).toBe("executed");
      expect(recordedUpdate.$set["params.outcome"]).toBe("completed");
      expect(recordedUpdate.$set["params.executing"]).toBe(false);
      expect(recordedUpdate.$set["params.execution.status"]).toBe("completed");
    } finally {
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      verifyProjSpy.mockRestore();
      verifyTaskSpy.mockRestore();
      precheckTaskSpy.mockRestore();
    }
  });

  it("marks step interrupted when previously marked done but fails database verification", async () => {
    const { reconcileStaleProposal } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-fail-verify", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439077",
      tenantId: "t-fail-verify",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-fail-verify",
        executing: true,
        execution: {
          runId: "run_bad_verify",
          startedAt: new Date(Date.now() - 300000),
          heartbeatAt: new Date(Date.now() - 250000),
          currentStep: 1,
          status: "running",
        },
        steps: [
          { tool: "create_project", args: { name: "Ghost Project" }, summary: "Create ghost project", status: "done", resultRef: "507f1f77bcf86cd799439099" },
        ],
      },
    };

    let recordedUpdate: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdate = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    let claimedDoc: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      claimedDoc = JSON.parse(JSON.stringify(mockProposal));
      if (update?.$set?.["params.execution.runId"]) {
        claimedDoc.params.execution.runId = update.$set["params.execution.runId"];
      }
      return { lean: async () => claimedDoc } as any;
    });

    // Verification fails: record does not exist in DB
    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(false);

    try {
      const res = await reconcileStaleProposal(mockProposal, scope);
      expect(res.reconciled).toBe(true);
      expect(res.message).toContain("INTERRUPTED: outcome uncertain");
      expect(res.message).toContain("previously marked done, but record could not be verified in database");

      expect(recordedUpdate.$set["params.steps"][0].status).toBe("interrupted");
      expect(recordedUpdate.$set["params.steps"][0].isUncertain).toBe(true);
      expect(recordedUpdate.$set["params.outcome"]).toBe("failed");
    } finally {
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      verifyProjSpy.mockRestore();
    }
  });

  it("reconciles step that succeeded in database while marked running and confirms completion", async () => {
    const { reconcileStaleProposal } = await import("@/lib/ai/brain/executor");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-running-recover", userId: "507f1f77bcf86cd799439011", role: "admin" };
    // Crash occurred right after database write: resultRef was captured, but step was still "running"
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439089",
      tenantId: "t-running-recover",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-recover",
        executing: true,
        execution: {
          runId: "run_crash_after_write",
          startedAt: new Date(Date.now() - 300000),
          heartbeatAt: new Date(Date.now() - 250000),
          currentStep: 0,
          status: "running",
        },
        steps: [
          { tool: "create_project", args: { name: "Recovered Project" }, summary: 'Create project "Recovered Project"', status: "running", resultRef: "507f1f77bcf86cd799439001" },
        ],
      },
    };

    let recordedUpdate: any = null;
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockImplementation(async (_filter: any, update: any) => {
      recordedUpdate = update;
      return { matchedCount: 1, modifiedCount: 1 };
    });

    let claimedDoc: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      claimedDoc = JSON.parse(JSON.stringify(mockProposal));
      if (update?.$set?.["params.execution.runId"]) {
        claimedDoc.params.execution.runId = update.$set["params.execution.runId"];
      }
      return { lean: async () => claimedDoc } as any;
    });

    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);

    try {
      const res = await reconcileStaleProposal(mockProposal, scope);
      expect(res.reconciled).toBe(true);
      expect(res.message).toContain("all 1 step(s) completed successfully");
      expect(res.message).toContain("✓ 1.");

      expect(recordedUpdate.$set["params.steps"][0].status).toBe("done");
      expect(recordedUpdate.$set["params.outcome"]).toBe("completed");
      expect(recordedUpdate.$set["params.execution.status"]).toBe("completed");
    } finally {
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      verifyProjSpy.mockRestore();
    }
  });

  it("enforces tenant isolation during reconciliation", async () => {
    const { reconcileStaleProposal, reconcileProposalById } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "tenant-A", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const foreignProposal: any = {
      _id: "507f1f77bcf86cd799439066",
      tenantId: "tenant-B", // Different tenant
      userId: "507f1f77bcf86cd799439022",
      params: { steps: [] },
    };

    // 1. Direct object call rejects mismatched tenant
    await expect(reconcileStaleProposal(foreignProposal, scope)).rejects.toThrow("Access denied: proposal belongs to a different workspace.");

    // 2. Lookup by ID query pins tenantId
    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      lean: async () => null, // Project.findOne({ _id, tenantId: "tenant-A" }) finds nothing
    } as any);

    try {
      await expect(reconcileProposalById("507f1f77bcf86cd799439066", scope)).rejects.toThrow("Proposal not found in your workspace.");
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("slow execution cannot overwrite proposal after runId has been rotated (runId fencing)", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");

    const scope = { tenantId: "t-fence", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439088",
      tenantId: "t-fence",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-fence",
        steps: [
          { tool: "create_project", args: { name: "Project Fence" }, summary: 'Create project "Project Fence"', status: "pending" },
          { tool: "create_project_task", args: { title: "Task 2", projectId: "{{step:1.id}}" }, summary: 'Create task "Task 2"', status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    let lockedProposal: any = null;
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      lockedProposal = JSON.parse(JSON.stringify(mockProposal));
      lockedProposal.params.executing = true;
      lockedProposal.params.execution = update.$set["params.execution"];
      return { lean: async () => lockedProposal } as any;
    });

    // Simulate runId rotation: updateOne matches 0 documents because reconciliation rotated the runId
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({
      matchedCount: 0,
      modifiedCount: 0,
    });

    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);
    let step2Executed = false;
    const projExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439071",
      result: { _id: "507f1f77bcf86cd799439071", name: "Project Fence" },
    });
    const taskExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute").mockImplementation(async () => {
      step2Executed = true;
      return { resultRef: "507f1f77bcf86cd799439072", result: {} };
    });

    try {
      const outcome = await confirmPlan(scope, "conv-fence");
      // Execution aborted immediately when runId fence detected matchedCount === 0
      expect(outcome.message).toContain("halted safely without changes");
      // Step 2 was never executed because lagging execution halted
      expect(step2Executed).toBe(false);
    } finally {
      findOneSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      verifyProjSpy.mockRestore();
      projExecSpy.mockRestore();
      taskExecSpy.mockRestore();
    }
  });

  it("guarantees only one concurrent stale reconciler can acquire ownership", async () => {
    const { reconcileStaleProposal } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-concurrent", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const staleProposal: any = {
      _id: "507f1f77bcf86cd799439099",
      tenantId: "t-concurrent",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      params: {
        executing: true,
        execution: {
          heartbeatAt: new Date(Date.now() - 300000), // Stale
        },
        steps: [],
      },
    };

    // When second reconciler arrives, atomic findOneAndUpdate matches 0 documents (null)
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
      lean: async () => null,
    } as any);

    try {
      await expect(reconcileStaleProposal(staleProposal, scope)).rejects.toThrow("This plan is already being run or reconciled.");
    } finally {
      findOneAndUpdateSpy.mockRestore();
    }
  });

  it("fresh active heartbeat still prevents reconciliation", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");

    const scope = { tenantId: "t-fresh", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const freshProposal: any = {
      _id: "507f1f77bcf86cd799439099",
      tenantId: "t-fresh",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-fresh",
        executing: true,
        execution: {
          heartbeatAt: new Date(Date.now() - 30000), // 30s ago (fresh, < 2 min)
        },
        steps: [],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => freshProposal }),
        lean: async () => freshProposal,
      }),
    } as any);

    try {
      await expect(confirmPlan(scope, "conv-fresh")).rejects.toThrow("This plan is already being run.");
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it("cleans up in-process heartbeat timer after success and failure", async () => {
    const { confirmPlan } = await import("@/lib/ai/brain/executor");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const audit = await import("@/lib/ai/brain/audit");

    const scope = { tenantId: "t-timer", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal: any = {
      _id: "507f1f77bcf86cd799439088",
      tenantId: "t-timer",
      userId: "507f1f77bcf86cd799439011",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId: "conv-timer",
        steps: [{ tool: "create_project", args: { name: "Project Timer" }, summary: "Create project", status: "pending" }],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        select: () => ({ lean: async () => mockProposal }),
        lean: async () => mockProposal,
      }),
    } as any);

    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({ role: "admin", userRole: "admin" }),
      }),
    } as any);

    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
      const doc = JSON.parse(JSON.stringify(mockProposal));
      doc.params.executing = true;
      doc.params.execution = update.$set["params.execution"];
      return { lean: async () => doc } as any;
    });

    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const recordActionSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);
    const verifyProjSpy = vi.spyOn(WRITE_TOOLS.create_project, "verify" as any).mockResolvedValue(true);
    const projExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439071",
      result: { _id: "507f1f77bcf86cd799439071", name: "Project Timer" },
    });

    const clearIntervalSpy = vi.spyOn(global, "clearInterval");

    try {
      // 1. Success case: timer is cleared in finally
      await confirmPlan(scope, "conv-timer");
      expect(clearIntervalSpy).toHaveBeenCalled();

      // 2. Failure case: timer is cleared in finally when an error occurs
      clearIntervalSpy.mockClear();
      projExecSpy.mockRejectedValueOnce(new Error("DB exploded"));
      await confirmPlan(scope, "conv-timer");
      expect(clearIntervalSpy).toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      recordActionSpy.mockRestore();
      verifyProjSpy.mockRestore();
      projExecSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });
});

describe("Batch 6: Pre-Execution Business-Rule Verification & Attribute-Level Verification", () => {
  let auditSpy: any;
  beforeEach(async () => {
    const audit = await import("@/lib/ai/brain/audit");
    auditSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);
  });
  afterEach(() => {
    auditSpy?.mockRestore();
  });
  it("pre-execution reference validation: non-existent ID fails immediately before write", async () => {
    const { default: Customer } = await import("@/models/sales/Customer");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439061",
      conversationId: "conv-b6-invalid-ref",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_invoice", args: { customerId: "507f1f77bcf86cd799439099", lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }] }, summary: "Create invoice", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute");
    const custExistsSpy = (vi.spyOn(Customer, "exists") as any).mockResolvedValue(null);

    try {
      const outcome = await confirmPlan(scope, "conv-b6-invalid-ref");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Customer not found in your workspace");
      // Execution was never called
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
      custExistsSpy.mockRestore();
    }
  });

  it("cross-tenant customer reference rejection: validates tenant ownership", async () => {
    const { default: Customer } = await import("@/models/sales/Customer");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-alpha", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439062",
      conversationId: "conv-b6-cross-tenant",
      tenantId: "tenant-alpha",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_invoice", args: { customerId: "507f1f77bcf86cd799439088", lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }] }, summary: "Create invoice", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute");
    // Customer exists for tenant-beta, but NOT for tenant-alpha
    const custExistsSpy = (vi.spyOn(Customer, "exists") as any).mockImplementation(async (query: any) => {
      return query?.tenantId === "tenant-beta" ? ({ _id: query._id } as any) : null;
    });

    try {
      const outcome = await confirmPlan(scope, "conv-b6-cross-tenant");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Customer not found in your workspace");
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
      custExistsSpy.mockRestore();
    }
  });

  it("cross-tenant journal account rejection: validates account ownership before execution", async () => {
    const { default: Account } = await import("@/models/finance/Account");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-alpha", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439063",
      conversationId: "conv-b6-journal-account",
      tenantId: "tenant-alpha",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          {
            tool: "create_journal_entry",
            args: {
              lines: [
                { accountId: "507f1f77bcf86cd799439011", debit: 5000, credit: 0 },
                { accountId: "507f1f77bcf86cd799439022", debit: 0, credit: 5000 },
              ],
            },
            summary: "Create journal entry",
            status: "pending",
          },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_journal_entry, "execute");
    // Account 022 belongs to tenant-beta, so Account.findOne with tenant-alpha returns null
    const accFindSpy = vi.spyOn(Account, "findOne").mockImplementation((query: any) => ({
      select: () => ({
        lean: async () => {
          if (query?._id === "507f1f77bcf86cd799439011" && query?.tenantId === "tenant-alpha") {
            return { _id: "507f1f77bcf86cd799439011", name: "Bank Account", isActive: true };
          }
          return null; // 022 not found in tenant-alpha
        },
      }),
    } as any));

    try {
      const outcome = await confirmPlan(scope, "conv-b6-journal-account");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain('Ledger account "507f1f77bcf86cd799439022" not found in your workspace');
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
      accFindSpy.mockRestore();
    }
  });

  it("customer phone and email format validation on resolved arguments", async () => {
    const { default: Customer } = await import("@/models/sales/Customer");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439064",
      conversationId: "conv-b6-cust-fmt",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_customer", args: { name: "Bad Format Customer", email: "invalid-email-address" }, summary: "Create customer", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute");

    try {
      const outcome = await confirmPlan(scope, "conv-b6-cust-fmt");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Invalid email address format");
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
    }
  });

  it("project lifecycle business-rule validation: rejects task on completed project", async () => {
    const { default: Project } = await import("@/models/shared/Project");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439065",
      conversationId: "conv-b6-completed-proj",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_project_task", args: { title: "New Task", projectId: "507f1f77bcf86cd799439001" }, summary: "Create task", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute");
    const projFindSpy = vi.spyOn(Project, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439001", name: "Done Project", status: "completed" }),
      }),
    } as any);

    try {
      const outcome = await confirmPlan(scope, "conv-b6-completed-proj");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain('Cannot add tasks to a completed project ("Done Project")');
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
      projFindSpy.mockRestore();
    }
  });

  it("receivable purchase order status validation: rejects receipt on draft PO", async () => {
    const { default: PurchaseOrder } = await import("@/models/finance/PurchaseOrder");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439066",
      conversationId: "conv-b6-draft-po",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_goods_receipt", args: { purchaseOrder: "PO/2026/0001", receiveAll: true }, summary: "Create receipt", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_goods_receipt, "execute");
    const poFindSpy = vi.spyOn(PurchaseOrder, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439050", name: "PO/2026/0001", status: "draft" }),
      }),
    } as any);

    try {
      const outcome = await confirmPlan(scope, "conv-b6-draft-po");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Purchase order PO/2026/0001 is draft; goods can only be received against an approved purchase order");
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
      poFindSpy.mockRestore();
    }
  });

  it("post-write attribute verification mismatch: marks step failed with uncertain outcome and halts", async () => {
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439067",
      conversationId: "conv-b6-verify-fail",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_customer", args: { name: "Target Customer", email: "target@customer.com" }, summary: "Create customer", status: "pending" },
          { tool: "create_invoice", args: { customerId: "{{step:1.id}}", lineItems: [{ name: "Item A", qty: 1, unitPrice: 100 }] }, summary: "Create invoice", status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const precheckCustSpy = vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
    // Execute succeeds and returns record ID
    const custExecSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439001",
      result: { _id: "507f1f77bcf86cd799439001", header: { name: "Target Customer" } },
    });
    // But verify() fails due to attribute mismatch
    const custVerifySpy = vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(false);
    const invExecSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute");

    try {
      const outcome = await confirmPlan(scope, "conv-b6-verify-fail");
      expect(outcome.ranAny).toBe(false);
      // Uncertain outcome because write occurred
      expect(outcome.message).toContain("Execution stopped with an uncertain outcome. Changes may have been saved in your workspace");
      expect(outcome.message).toContain("? 1. Create customer — outcome uncertain");
      expect(outcome.message).toContain("– 2. Create invoice — skipped (prerequisite step 1 did not complete).");
      // Downstream step 2 must NEVER execute
      expect(invExecSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      precheckCustSpy.mockRestore();
      custExecSpy.mockRestore();
      custVerifySpy.mockRestore();
      invExecSpy.mockRestore();
    }
  });

  it("successful end-to-end attribute-level verification across dependent steps", async () => {
    const { default: Customer } = await import("@/models/sales/Customer");
    const { default: Project } = await import("@/models/shared/Project");
    const { default: AdminTask } = await import("@/models/admin/Task");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439068",
      conversationId: "conv-b6-success-verify",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_project", args: { name: "ERP Migration", status: "planning" }, summary: "Create project", status: "pending" },
          { tool: "create_project_task", args: { title: "Migrate Schema", projectId: "{{step:1.id}}", priority: "high" }, summary: "Create project task", status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);

    // Mock DB queries for precheck & attribute verification
    const projFindSpy = vi.spyOn(Project, "findOne").mockImplementation((query: any) => ({
      select: () => ({
        lean: async () => ({ _id: query._id || "507f1f77bcf86cd799439001", name: "ERP Migration", status: "planning", priority: "Medium" }),
      }),
    } as any));

    const taskFindSpy = vi.spyOn(AdminTask, "findOne").mockImplementation((query: any) => ({
      select: () => ({
        lean: async () => ({ _id: query._id || "507f1f77bcf86cd799439002", title: "Migrate Schema", project: "507f1f77bcf86cd799439001", priority: "high" }),
      }),
    } as any));

    const projExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439001",
      result: { _id: "507f1f77bcf86cd799439001", name: "ERP Migration", status: "planning" },
    });

    const taskExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439002",
      result: { _id: "507f1f77bcf86cd799439002", title: "Migrate Schema", project: "507f1f77bcf86cd799439001", priority: "high" },
    });

    try {
      const outcome = await confirmPlan(scope, "conv-b6-success-verify");
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("Done. All 2 steps completed and verified");
      expect(outcome.message).toContain("✓ 1. Create project — done and verified.");
      expect(outcome.message).toContain("✓ 2. Create project task — done and verified.");
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      projFindSpy.mockRestore();
      taskFindSpy.mockRestore();
      projExecSpy.mockRestore();
      taskExecSpy.mockRestore();
    }
  });

  it("permission revocation immediately before execution halts without write", async () => {
    const { ErpToolError } = await import("@/lib/ai/erpQuery");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "sales" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439069",
      conversationId: "conv-b6-perm-revoked",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_customer", args: { name: "Perm Customer" }, summary: "Create customer", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    // requireToolAccess throws permission denied immediately
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockRejectedValue(
      new ErpToolError("PERMISSION_DENIED", "Your permissions don't allow this action.", 403)
    );
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute");

    try {
      const outcome = await confirmPlan(scope, "conv-b6-perm-revoked");
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Your permissions don't allow this action");
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      executeSpy.mockRestore();
    }
  });

  it("regression: name-resolution compatibility works without step references", async () => {
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "sales" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439070",
      conversationId: "conv-b6-name-res",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_invoice", args: { customerName: "Acme Corp", lineItems: [{ name: "Service", qty: 1, unitPrice: 500 }] }, summary: "Create invoice for Acme Corp", status: "pending" },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const verifySpy = vi.spyOn(WRITE_TOOLS.create_invoice, "verify" as any).mockResolvedValue(true);
    const executeSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439001",
      result: { _id: "507f1f77bcf86cd799439001", status: "draft" },
    });

    try {
      const outcome = await confirmPlan(scope, "conv-b6-name-res");
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("Done. All 1 step completed and verified");
      expect(executeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ customerName: "Acme Corp" }),
        "tenant-b6",
        "507f1f77bcf86cd799439011",
        expect.any(Object)
      );
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      verifySpy.mockRestore();
      executeSpy.mockRestore();
    }
  });

  it("regression: property-based step references resolve and verify cleanly", async () => {
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-b6", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const mockProposal = {
      _id: "507f1f77bcf86cd799439071",
      conversationId: "conv-b6-props",
      tenantId: "tenant-b6",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_customer", args: { name: "Property Corp", email: "prop@corp.com" }, summary: "Create customer", status: "pending" },
          { tool: "create_invoice", args: { customerId: "{{step:1.id}}", customerName: "{{step:1.name}}", lineItems: [{ name: "Support", qty: 1, unitPrice: 1000 }] }, summary: "Create invoice", status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const precheckCustSpy = vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
    const precheckInvSpy = vi.spyOn(WRITE_TOOLS.create_invoice, "precheck" as any).mockResolvedValue(undefined);
    const verifyCustSpy = vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(true);
    const verifyInvSpy = vi.spyOn(WRITE_TOOLS.create_invoice, "verify" as any).mockResolvedValue(true);

    const custExecSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439001",
      result: { _id: "507f1f77bcf86cd799439001", header: { name: "Property Corp" }, contact_details: { email: "prop@corp.com" } },
    });

    let executedInvoiceArgs: any = null;
    const invExecSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute").mockImplementation(async (args) => {
      executedInvoiceArgs = args;
      return {
        resultRef: "507f1f77bcf86cd799439002",
        result: { _id: "507f1f77bcf86cd799439002", status: "draft" },
      };
    });

    try {
      const outcome = await confirmPlan(scope, "conv-b6-props");
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("Done. All 2 steps completed and verified");
      expect(executedInvoiceArgs.customerId).toBe("507f1f77bcf86cd799439001");
      expect(executedInvoiceArgs.customerName).toBe("Property Corp");
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      precheckCustSpy.mockRestore();
      precheckInvSpy.mockRestore();
      verifyCustSpy.mockRestore();
      verifyInvSpy.mockRestore();
      custExecSpy.mockRestore();
      invExecSpy.mockRestore();
    }
  });

  it("financial totals verification: matching persisted totals pass attribute verification for all 4 tools", async () => {
    const { SalesInvoice } = await import("@/models/sales/SalesInvoice");
    const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
    const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
    const { default: PurchaseOrder } = await import("@/models/finance/PurchaseOrder");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");

    const tenantId = "tenant-fin-totals";
    const customerId = "507f1f77bcf86cd799439001";
    const supplierId = "507f1f77bcf86cd799439002";

    // 1. create_invoice: 2 * 500 @ 18% GST = 1180
    const invArgs = { customerId, lineItems: [{ name: "Widget", qty: 2, unitPrice: 500, taxRate: 18 }] };
    const invSpy = vi.spyOn(SalesInvoice, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439010", status: "draft", customerId, lineItems: [{}], totalAmount: 1180 }),
      }),
    } as any);
    const invOk = await WRITE_TOOLS.create_invoice.verify("507f1f77bcf86cd799439010", invArgs, tenantId);
    expect(invOk).toBe(true);
    invSpy.mockRestore();

    // 2. create_sales_order: 1 * 200 @ 18% GST = 236
    const soArgs = { customerId, lineItems: [{ name: "Widget", qty: 1, unitPrice: 200, taxRate: 18 }] };
    const soSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439020", salesOrderStatus: "draft", customerId, orderLines: [{}], totals: { amountTotal: 236 } }),
      }),
    } as any);
    const soOk = await WRITE_TOOLS.create_sales_order.verify("507f1f77bcf86cd799439020", soArgs, tenantId);
    expect(soOk).toBe(true);
    soSpy.mockRestore();

    // 2b. create_sales_order regression: customer ID exists ONLY under header.partnerId (projection includes header.partnerId)
    let selectFields = "";
    const soPartnerSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({
      select: (fields: string) => {
        selectFields = fields;
        return {
          lean: async () => ({
            _id: "507f1f77bcf86cd799439021",
            salesOrderStatus: "draft",
            customerId: undefined,
            header: { partnerId: customerId },
            orderLines: [{}],
            totals: { amountTotal: 236 },
          }),
        };
      },
    } as any);
    const soPartnerOk = await WRITE_TOOLS.create_sales_order.verify("507f1f77bcf86cd799439021", soArgs, tenantId);
    expect(selectFields).toContain("header.partnerId");
    expect(soPartnerOk).toBe(true);
    soPartnerSpy.mockRestore();

    // 3. create_quote: 3 * 100 @ 18% GST = 354
    const quoteArgs = { customerId, lineItems: [{ name: "Widget", qty: 3, unitPrice: 100, taxRate: 18 }] };
    const quoteSpy = vi.spyOn(SalesQuotation, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439030", status: "draft", customerId, lineItems: [{}], totalAmount: 354 }),
      }),
    } as any);
    const quoteOk = await WRITE_TOOLS.create_quote.verify("507f1f77bcf86cd799439030", quoteArgs, tenantId);
    expect(quoteOk).toBe(true);
    quoteSpy.mockRestore();

    // 4. create_purchase_order: 10 * 100 = 1000 + 18% flat tax = 1180
    const poArgs = { supplierId, lines: [{ product: "Steel", qty: 10, unitPrice: 100 }] };
    const poSpy = vi.spyOn(PurchaseOrder, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439040", status: "draft", partnerId: supplierId, orderLines: [{}], totals: { amountTotal: 1180 } }),
      }),
    } as any);
    const poOk = await WRITE_TOOLS.create_purchase_order.verify("507f1f77bcf86cd799439040", poArgs, tenantId);
    expect(poOk).toBe(true);
    poSpy.mockRestore();
  });

  it("financial totals verification: mismatched persisted totals fail verification and halt execution with uncertain outcome", async () => {
    const { SalesInvoice } = await import("@/models/sales/SalesInvoice");
    const { default: AiCommandProposal } = await import("@/models/ai/AiCommandProposal");
    const { default: User } = await import("@/models/auth/User");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const catalogue = await import("@/lib/ai/brain/catalogue");
    const { confirmPlan } = await import("@/lib/ai/brain/executor");

    const scope = { tenantId: "tenant-fin-mismatch", userId: "507f1f77bcf86cd799439011", role: "admin" };
    const customerId = "507f1f77bcf86cd799439001";
    const mockProposal = {
      _id: "507f1f77bcf86cd799439090",
      conversationId: "conv-b6-total-mismatch",
      tenantId: "tenant-fin-mismatch",
      status: "proposed",
      params: {
        executing: false,
        steps: [
          { tool: "create_invoice", args: { customerId, lineItems: [{ name: "Widget", qty: 2, unitPrice: 500, taxRate: 18 }] }, summary: "Create invoice", status: "pending" },
          { tool: "create_project_task", args: { title: "Deliver goods", projectId: "{{step:1.id}}" }, summary: "Create task", status: "pending", dependsOn: [1] },
        ],
      },
    };

    const findOneSpy = vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
      sort: () => ({
        lean: async () => mockProposal,
        select: () => ({ lean: async () => mockProposal }),
      }),
      lean: async () => mockProposal,
    } as any);
    const userSpy = vi.spyOn(User, "findOne").mockReturnValue({ select: () => ({ lean: async () => ({ role: "admin", userRole: "admin", permissions: [] }) }) } as any);
    const findOneAndUpdateSpy = vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({ lean: async () => mockProposal } as any);
    const updateOneSpy = (vi.spyOn(AiCommandProposal, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    const precheckInvSpy = vi.spyOn(WRITE_TOOLS.create_invoice, "precheck" as any).mockResolvedValue(undefined);

    // Step 1 executes successfully
    const invExecSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute").mockResolvedValue({
      resultRef: "507f1f77bcf86cd799439010",
      result: { _id: "507f1f77bcf86cd799439010", status: "draft" },
    });

    // Step 2 execute spy should NEVER be called
    const taskExecSpy = vi.spyOn(COMMAND_ACTIONS.create_project_task, "execute");

    // But DB read-back returns a corrupted/mismatched total: 500 instead of 1180
    const invFindSpy = vi.spyOn(SalesInvoice, "findOne").mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: "507f1f77bcf86cd799439010", status: "draft", customerId, lineItems: [{}], totalAmount: 500 }),
      }),
    } as any);

    try {
      const outcome = await confirmPlan(scope, "conv-b6-total-mismatch");
      expect(outcome.ranAny).toBe(false);
      // Mismatch marks step 1 uncertain because write executed
      expect(outcome.message).toContain("Execution stopped with an uncertain outcome. Changes may have been saved in your workspace");
      expect(outcome.message).toContain("? 1. Create invoice — outcome uncertain, it may have been saved");
      // Downstream step 2 skipped
      expect(outcome.message).toContain("– 2. Create task — skipped (prerequisite step 1 did not complete).");
      expect(taskExecSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      userSpy.mockRestore();
      findOneAndUpdateSpy.mockRestore();
      updateOneSpy.mockRestore();
      requireToolSpy.mockRestore();
      precheckInvSpy.mockRestore();
      invExecSpy.mockRestore();
      taskExecSpy.mockRestore();
      invFindSpy.mockRestore();
    }
  });

  describe("Phase 5A: Intelligent Quotation -> Sales Order Conversion", () => {
    it("precheck rejects missing args, non-existent quotes, already converted quotes, rejected quotes, and invoiced quotes", async () => {
      const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");

      const tool = WRITE_TOOLS.convert_quote_to_order;
      const scope = { tenantId: "tenant-convert-test", userId: "507f1f77bcf86cd799439011", role: "sales" };

      // 1. Missing args
      const missing = await tool.precheck!({}, scope);
      expect(missing?.ask).toContain("Which quotation should I convert to a sales order");

      // 2. Non-existent quote
      const quoteFindSpy = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(null as any);
      try {
        const notFound = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439001" }, scope);
        expect(notFound?.ask).toContain("Quotation not found in your workspace");
      } finally {
        quoteFindSpy.mockRestore();
      }

      // 3. Already converted quote (via quote.saleOrderId)
      const quoteWithOrder = {
        _id: "507f1f77bcf86cd799439001",
        quoteNumber: "QT-001",
        saleOrderId: "507f1f77bcf86cd799439099",
        status: "accepted",
        lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
      };
      const quoteSpy1 = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(quoteWithOrder as any);
      const soSpy1 = vi.spyOn(SaleOrder, "findOne").mockReturnValue({ lean: async () => ({ header: { name: "SO-000099" } }) } as any);
      try {
        const alreadyConverted = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439001" }, scope);
        expect(alreadyConverted?.ask).toContain("already been converted to Sales Order SO-000099");
      } finally {
        quoteSpy1.mockRestore();
        soSpy1.mockRestore();
      }

      // 4. Rejected quote
      const rejectedQuote = {
        _id: "507f1f77bcf86cd799439002",
        quoteNumber: "QT-002",
        status: "rejected",
        lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
      };
      const quoteSpy2 = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(rejectedQuote as any);
      const soSpy2 = vi.spyOn(SaleOrder, "findOne").mockReturnValue({ lean: async () => null } as any);
      try {
        const rejected = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439002" }, scope);
        expect(rejected?.ask).toContain("Quotation is rejected. A rejected quote cannot be converted");
      } finally {
        quoteSpy2.mockRestore();
        soSpy2.mockRestore();
      }

      // 5. Invoiced quote
      const invoicedQuote = {
        _id: "507f1f77bcf86cd799439003",
        quoteNumber: "QT-003",
        status: "invoiced",
        lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
      };
      const quoteSpy3 = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(invoicedQuote as any);
      const soSpy3 = vi.spyOn(SaleOrder, "findOne").mockReturnValue({ lean: async () => null } as any);
      try {
        const invoiced = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439003" }, scope);
        expect(invoiced?.ask).toContain("Quotation has already been invoiced");
      } finally {
        quoteSpy3.mockRestore();
        soSpy3.mockRestore();
      }
    });

    it("precheck enforces genuine explicit user acknowledgement and SHA-256 quotation state signature", async () => {
      const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const { computeQuotationStateSignature } = await import("@/lib/ai/commandActions");

      const tool = WRITE_TOOLS.convert_quote_to_order;
      const scope = { tenantId: "tenant-expiry-test", userId: "507f1f77bcf86cd799439011", role: "sales" };

      const expiredQuote = {
        _id: "507f1f77bcf86cd799439005",
        tenantId: "tenant-expiry-test",
        quoteNumber: "QT-EXP-001",
        version: 1,
        status: "draft",
        expiryDate: new Date("2026-01-01T00:00:00.000Z"),
        totalAmount: 50000,
        lineItems: [{ name: "Old Widget", qty: 2, unitPrice: 25000 }],
      };

      const quoteSpy = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(expiredQuote as any);
      const soSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({ lean: async () => null } as any);

      try {
        // A. Without explicit acknowledgement in scope.userText: precheck halts with interactive question
        const unacked = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439005" }, scope);
        expect(unacked?.ask).toContain("expired on 2026-01-01");
        expect(unacked?.ask).toContain("create a CONFIRMED Sales Order based on outdated terms");
        expect(unacked?.ask).toContain("Convert expired quote QT-EXP-001");

        // B. With LLM-invented argument (allowExpired) but no user consent text: still halts
        const llmSpoof = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439005", allowExpired: true } as any, { ...scope, userText: "convert quote QT-EXP-001" });
        expect(llmSpoof?.ask).toContain("expired on 2026-01-01");

        // C. Genuine explicit acknowledgement from user text: precheck passes and binds server-computed SHA-256 signature
        const args: Record<string, any> = { quoteId: "507f1f77bcf86cd799439005" };
        const validAck = await tool.precheck!(args, { ...scope, userText: "Convert expired quote QT-EXP-001" });
        expect(validAck).toBeUndefined();
        const validSig = computeQuotationStateSignature(expiredQuote);
        expect(args.expiryAcknowledgementSignature).toBe(validSig);

        // D. Re-validation on changed quotation terms: prior signature is invalidated and rejected
        const modifiedQuote = { ...expiredQuote, totalAmount: 55000 };
        quoteSpy.mockResolvedValue(modifiedQuote as any);
        const driftedAck = await tool.precheck!({ quoteId: "507f1f77bcf86cd799439005", expiryAcknowledgementSignature: validSig }, scope);
        expect(driftedAck?.ask).toContain("terms or expiry have changed since expiry acknowledgement");
      } finally {
        quoteSpy.mockRestore();
        soSpy.mockRestore();
      }
    });

    it("describeDependent discloses CONFIRMED and ACCEPTED lifecycle status transitions", async () => {
      const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
      const tool = WRITE_TOOLS.convert_quote_to_order;

      const summary = tool.describeDependent!({ quoteId: "{{step:1.id}}" }, (ref) => ref === "{{step:1.id}}" ? '"QT-0001" from step 1' : undefined);
      expect(summary).toContain("Convert \"QT-0001\" from step 1 into a CONFIRMED Sales Order");
      expect(summary).toContain("The quote will become ACCEPTED");
      expect(summary).toContain("ready for fulfillment/invoicing");
    });

    it("verify checks persisted SaleOrder and SalesQuotation attributes, and flags drift", async () => {
      const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");

      const tool = WRITE_TOOLS.convert_quote_to_order;
      const tenantId = "tenant-verify-test";
      const soId = "507f1f77bcf86cd799439088";
      const quoteId = "507f1f77bcf86cd799439077";

      // SalesQuotation is always accepted with 70800 total in the database
      const quoteSpy = vi.spyOn(SalesQuotation, "findOne").mockReturnValue({
        select: () => ({
          lean: async () => ({
            _id: quoteId,
            saleOrderId: soId,
            status: "accepted",
            totalAmount: 70800,
          }),
        }),
      } as any);

      // 1. Success case: matching totals, confirmed order, accepted quote
      const soSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        select: () => ({
          lean: async () => ({
            _id: soId,
            salesOrderStatus: "confirmed",
            quoteId,
            totals: { amountTotal: 70800 },
          }),
        }),
      } as any);

      try {
        const ok = await tool.verify(soId, { quoteId }, tenantId);
        expect(ok).toBe(true);
      } finally {
        soSpy.mockRestore();
      }

      // 2. Failure case: SalesOrder status is draft instead of confirmed
      const soDraftSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        select: () => ({
          lean: async () => ({
            _id: soId,
            salesOrderStatus: "draft",
            quoteId,
            totals: { amountTotal: 70800 },
          }),
        }),
      } as any);

      try {
        const failedStatus = await tool.verify(soId, { quoteId }, tenantId);
        expect(failedStatus).toBe(false);
      } finally {
        soDraftSpy.mockRestore();
      }

      // 3. Failure case: Financial total drift
      const soDriftSpy = vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        select: () => ({
          lean: async () => ({
            _id: soId,
            salesOrderStatus: "confirmed",
            quoteId,
            totals: { amountTotal: 70000 }, // drifted from 70800
          }),
        }),
      } as any);

      try {
        const failedTotal = await tool.verify(soId, { quoteId }, tenantId);
        expect(failedTotal).toBe(false);
      } finally {
        soDriftSpy.mockRestore();
        quoteSpy.mockRestore();
      }
    });

    it("action execute self-heals state if SaleOrder already exists without creating duplicates", async () => {
      const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const { default: CrmAuditLog } = await import("@/models/crm/CrmAuditLog");
      const db = await import("@/lib/db");

      const dbSpy = vi.spyOn(db, "default").mockResolvedValue(undefined as any);
      const action = COMMAND_ACTIONS.convert_quote_to_order;
      const tenantId = "tenant-recon-test";
      const userId = "507f1f77bcf86cd799439011";
      const customerId = "507f1f77bcf86cd799439033";
      const quoteId = "507f1f77bcf86cd799439055";
      const existingSoId = "507f1f77bcf86cd799439066";

      const quoteDoc = {
        _id: quoteId,
        tenantId,
        quoteNumber: "QT-RECON-01",
        customerId,
        status: "draft",
        saleOrderId: null, // crash happened before quote was updated!
        totalAmount: 20000,
        lineItems: [{ name: "Motor", qty: 1, unitPrice: 20000 }],
      };

      const existingOrder = {
        _id: existingSoId,
        tenantId,
        header: { name: "SO-RECON-01", partnerId: customerId },
        quoteId,
        quoteNumber: "QT-RECON-01",
        salesOrderStatus: "confirmed",
        totals: { amountTotal: 20000 },
      };

      const quoteFindSpy = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(quoteDoc as any);
      const soFindSpy = vi.spyOn(SaleOrder, "findOne").mockResolvedValue(existingOrder as any);
      const quoteUpdateSpy = (vi.spyOn(SalesQuotation, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      const auditSpy = vi.spyOn(CrmAuditLog, "create").mockResolvedValue({} as any);

      try {
        const res = await action.execute({ quoteId }, tenantId, userId);
        expect(res.resultRef).toBe(existingSoId);
        expect(res.result).toEqual(existingOrder);
        // Assert quotation was healed to link to existing order and set accepted
        expect(quoteUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({ _id: quoteId, tenantId }),
          expect.objectContaining({
            $set: expect.objectContaining({
              saleOrderId: existingSoId,
              status: "accepted",
              isConvertingToOrder: false,
            }),
          })
        );
      } finally {
        dbSpy.mockRestore();
        quoteFindSpy.mockRestore();
        soFindSpy.mockRestore();
        quoteUpdateSpy.mockRestore();
        auditSpy.mockRestore();
      }
    });

    it("reconciliation rejects existing Sales Order with mismatched customer or financial totals without mutating quotation", async () => {
      const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const db = await import("@/lib/db");

      const dbSpy = vi.spyOn(db, "default").mockResolvedValue(undefined as any);
      const action = COMMAND_ACTIONS.convert_quote_to_order;
      const tenantId = "tenant-guard-test";
      const userId = "507f1f77bcf86cd799439011";
      const customerId = "507f1f77bcf86cd799439033";
      const quoteId = "507f1f77bcf86cd799439055";

      const quoteDoc = {
        _id: quoteId,
        tenantId,
        quoteNumber: "QT-GUARD-01",
        customerId,
        status: "draft",
        saleOrderId: null,
        totalAmount: 20000,
        lineItems: [{ name: "Motor", qty: 1, unitPrice: 20000 }],
      };

      const quoteFindSpy = vi.spyOn(SalesQuotation, "findOne").mockResolvedValue(quoteDoc as any);
      const quoteUpdateSpy = (vi.spyOn(SalesQuotation, "updateOne") as any).mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

      try {
        // A. Customer mismatch
        const wrongCustomerOrder = {
          _id: "507f1f77bcf86cd799439066",
          tenantId,
          header: { name: "SO-WRONG-CUST", partnerId: "507f1f77bcf86cd799439099" }, // different customer!
          quoteId,
          salesOrderStatus: "confirmed",
          totals: { amountTotal: 20000 },
        };
        const soFindSpy1 = vi.spyOn(SaleOrder, "findOne").mockResolvedValue(wrongCustomerOrder as any);
        await expect(action.execute({ quoteId }, tenantId, userId)).rejects.toThrow(/customer mismatch/);
        expect(quoteUpdateSpy).not.toHaveBeenCalled();
        soFindSpy1.mockRestore();

        // B. Financial totals mismatch
        const wrongTotalsOrder = {
          _id: "507f1f77bcf86cd799439066",
          tenantId,
          header: { name: "SO-WRONG-TOTALS", partnerId: customerId },
          quoteId,
          salesOrderStatus: "confirmed",
          totals: { amountTotal: 99999 }, // mismatched totals!
        };
        const soFindSpy2 = vi.spyOn(SaleOrder, "findOne").mockResolvedValue(wrongTotalsOrder as any);
        await expect(action.execute({ quoteId }, tenantId, userId)).rejects.toThrow(/financial total mismatch/);
        expect(quoteUpdateSpy).not.toHaveBeenCalled();
        soFindSpy2.mockRestore();

        // C. Invalid order status (draft instead of confirmed)
        const draftOrder = {
          _id: "507f1f77bcf86cd799439066",
          tenantId,
          header: { name: "SO-DRAFT", partnerId: customerId },
          quoteId,
          salesOrderStatus: "draft",
          status: "draft",
          totals: { amountTotal: 20000 },
        };
        const soFindSpy3 = vi.spyOn(SaleOrder, "findOne").mockResolvedValue(draftOrder as any);
        await expect(action.execute({ quoteId }, tenantId, userId)).rejects.toThrow(/order lifecycle status/);
        expect(quoteUpdateSpy).not.toHaveBeenCalled();
        soFindSpy3.mockRestore();
      } finally {
        dbSpy.mockRestore();
        quoteFindSpy.mockRestore();
        quoteUpdateSpy.mockRestore();
      }
    });

    it("createOrderFromQuote: lease release in catch block is strictly fenced by acquired timestamp", async () => {
      const { createOrderFromQuote, DealError } = await import("@/lib/sales/pipelineDeals");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const numbering = await import("@/lib/sales/saleOrderNumbering");

      const tenantId = "tenant-fence-test";
      const userId = "507f1f77bcf86cd799439011";
      const quoteId = "507f1f77bcf86cd799439077";
      const acquiredAt = new Date(Date.now() - 65000); // 65 seconds ago

      const quoteDoc: any = {
        _id: quoteId,
        tenantId,
        quoteNumber: "QT-FENCE-01",
        customerId: "507f1f77bcf86cd799439033",
        status: "draft",
        lineItems: [{ name: "Line 1", qty: 1, unitPrice: 1000 }],
        totalAmount: 1000,
      };

      const numSpy = vi.spyOn(numbering, "generateSaleOrderNumber").mockResolvedValue({ number: "SO-FENCE-01" } as any);

      // Lock acquisition returns acquiredAt
      const findOneAndUpdateSpy = vi.spyOn(SalesQuotation as any, "findOneAndUpdate").mockResolvedValueOnce({
        _id: quoteId,
        tenantId,
        isConvertingToOrder: true,
        orderConversionStartedAt: acquiredAt,
      });

      // SaleOrder.create fails (e.g. duplicate key or timeout)
      const soCreateSpy = vi.spyOn(SaleOrder as any, "create").mockRejectedValueOnce({ code: 11000 });
      const soFindSpy = vi.spyOn(SaleOrder as any, "findOne")
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as any)
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ _id: "existing-so-99", header: { name: "SO-EXISTING" } }) } as any);

      const quoteUpdateSpy = vi.spyOn(SalesQuotation as any, "updateOne").mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as any);

      try {
        await expect(createOrderFromQuote({ tenantId, userId, quote: quoteDoc })).rejects.toThrow(DealError);

        // Verify updateOne in catch block strictly required orderConversionStartedAt: acquiredAt
        expect(quoteUpdateSpy).toHaveBeenCalledWith(
          {
            _id: quoteId,
            tenantId,
            orderConversionStartedAt: acquiredAt,
          },
          {
            $set: { isConvertingToOrder: false },
            $unset: { orderConversionStartedAt: 1 },
          }
        );
      } finally {
        numSpy.mockRestore();
        findOneAndUpdateSpy.mockRestore();
        soCreateSpy.mockRestore();
        soFindSpy.mockRestore();
        quoteUpdateSpy.mockRestore();
      }
    });

    it("createOrderFromQuote: quotation finalization refuses to overwrite an existing relationship with a different sales order", async () => {
      const { createOrderFromQuote, DealError } = await import("@/lib/sales/pipelineDeals");
      const { default: SalesQuotation } = await import("@/models/sales/SalesQuotation");
      const { default: SaleOrder } = await import("@/models/sales/SaleOrder");
      const numbering = await import("@/lib/sales/saleOrderNumbering");

      const tenantId = "tenant-fence-test-2";
      const userId = "507f1f77bcf86cd799439011";
      const quoteId = "507f1f77bcf86cd799439088";
      const acquiredAt = new Date();

      const quoteDoc: any = {
        _id: quoteId,
        tenantId,
        quoteNumber: "QT-FENCE-02",
        customerId: "507f1f77bcf86cd799439033",
        status: "draft",
        lineItems: [{ name: "Line 1", qty: 1, unitPrice: 1000 }],
        totalAmount: 1000,
      };

      const numSpy = vi.spyOn(numbering, "generateSaleOrderNumber").mockResolvedValue({ number: "SO-FENCE-02" } as any);

      // Call 1: Lock acquisition succeeds
      // Call 2: Finalization returns null (because quote already has a different saleOrderId)
      const findOneAndUpdateSpy = vi.spyOn(SalesQuotation as any, "findOneAndUpdate")
        .mockResolvedValueOnce({
          _id: quoteId,
          tenantId,
          isConvertingToOrder: true,
          orderConversionStartedAt: acquiredAt,
        })
        .mockResolvedValueOnce(null);

      const soCreateSpy = vi.spyOn(SaleOrder as any, "create").mockResolvedValueOnce({
        _id: "my-new-order-id",
        header: { name: "SO-NEW" },
      });

      const soFindSpy = vi.spyOn(SaleOrder as any, "findOne")
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as any)
        .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ _id: "other-order-id", header: { name: "SO-OTHER" } }) } as any);

      const quoteUpdateSpy = vi.spyOn(SalesQuotation as any, "updateOne").mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as any);

      try {
        await expect(createOrderFromQuote({ tenantId, userId, quote: quoteDoc })).rejects.toThrow(
          /Quotation was linked to another sales order/
        );

        // Verify finalization query strictly guarded against overwriting
        expect(findOneAndUpdateSpy).toHaveBeenNthCalledWith(
          2,
          {
            _id: quoteId,
            tenantId,
            $or: [{ saleOrderId: null }, { saleOrderId: "my-new-order-id" }],
          },
          expect.any(Object),
          { new: true }
        );
      } finally {
        numSpy.mockRestore();
        findOneAndUpdateSpy.mockRestore();
        soCreateSpy.mockRestore();
        soFindSpy.mockRestore();
        quoteUpdateSpy.mockRestore();
      }
    });
  });
});




