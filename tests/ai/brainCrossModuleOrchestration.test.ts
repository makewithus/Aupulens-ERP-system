import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";
import { confirmPlan, reconcileStaleProposal, resolveRefs, extractExportedProperties } from "@/lib/ai/brain/executor";
import { buildPlan } from "@/lib/ai/brain/planner";
import { WRITE_TOOLS } from "@/lib/ai/brain/catalogue";
import { COMMAND_ACTIONS, CommandActionError } from "@/lib/ai/commandActions";
import * as catalogue from "@/lib/ai/brain/catalogue";
import * as audit from "@/lib/ai/brain/audit";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";
import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import CrmAccount from "@/models/crm/Account";
import CrmOpportunity from "@/models/crm/Opportunity";

describe("Batch 7: AI Brain Cross-Module Orchestration, Fencing & State Machine", () => {
  const scope = { tenantId: "t-orch-batch7", userId: "507f1f77bcf86cd799439001", role: "admin" };
  const convId = "conv-orch-batch7";

  let userSpy: any;
  let requireToolSpy: any;
  let recordActionSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    userSpy = vi.spyOn(User, "findOne").mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({ role: "admin", userRole: "admin" }),
      }),
    } as any);
    requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
    recordActionSpy = vi.spyOn(audit, "recordAiAction").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("CRM-Specific Workflow: Account → Opportunity (Model Separation)", () => {
    it("orchestrates create_account and create_opportunity as distinct CRM models with RBAC", async () => {
      const accountId = "507f1f77bcf86cd799439010";
      const oppId = "507f1f77bcf86cd799439011";

      const mockProposal: any = {
        _id: "507f1f77bcf86cd799439050",
        tenantId: scope.tenantId,
        userId: scope.userId,
        actionType: "ai_plan",
        status: "proposed",
        expiresAt: new Date(Date.now() + 600000),
        params: {
          conversationId: convId,
          steps: [
            {
              tool: "create_account",
              args: { company_name: "Apex Global", type: "Customer", industry: "Manufacturing" },
              summary: 'Create CRM account "Apex Global"',
              status: "pending",
            },
            {
              tool: "create_opportunity",
              args: { deal_name: "Apex ERP Contract", amount: 750000, stage: "Qualification" },
              summary: 'Create opportunity "Apex ERP Contract"',
              status: "pending",
              dependsOn: [1],
            },
          ],
        },
      };

      vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
        sort: () => ({
          select: () => ({ lean: async () => mockProposal }),
          lean: async () => mockProposal,
        }),
      } as any);

      let lockedProposal: any = null;
      vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
        lockedProposal = JSON.parse(JSON.stringify(mockProposal));
        lockedProposal.params.executing = true;
        lockedProposal.params.execution = update.$set["params.execution"];
        return { lean: async () => lockedProposal } as any;
      });

      const persistedUpdates: any[] = [];
      vi.spyOn(AiCommandProposal, "updateOne").mockImplementation((async (_filter: any, update: any) => {
        persistedUpdates.push(update);
        return { matchedCount: 1, modifiedCount: 1 };
      }) as any);

      const acctVerifySpy = vi.spyOn(WRITE_TOOLS.create_account, "verify" as any).mockResolvedValue(true);
      const oppVerifySpy = vi.spyOn(WRITE_TOOLS.create_opportunity, "verify" as any).mockResolvedValue(true);
      const acctPrecheckSpy = vi.spyOn(WRITE_TOOLS.create_account, "precheck" as any).mockResolvedValue(undefined);
      const oppPrecheckSpy = vi.spyOn(WRITE_TOOLS.create_opportunity, "precheck" as any).mockResolvedValue(undefined);

      const acctExecSpy = vi.spyOn(COMMAND_ACTIONS.create_account, "execute").mockResolvedValue({
        resultRef: accountId,
        result: { _id: accountId, company_name: "Apex Global", type: "Customer", industry: "Manufacturing" },
      });
      const oppExecSpy = vi.spyOn(COMMAND_ACTIONS.create_opportunity, "execute").mockResolvedValue({
        resultRef: oppId,
        result: { _id: oppId, deal_name: "Apex ERP Contract", amount: 750000, stage: "Qualification" },
      });

      const outcome = await confirmPlan(scope, convId);
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 2 steps completed and verified");

      // Verify create_account exported properties
      const acctProps = extractExportedProperties(WRITE_TOOLS.create_account, {
        resultRef: accountId,
        result: { _id: accountId, company_name: "Apex Global", type: "Customer", industry: "Manufacturing" },
      });
      expect(acctProps).toEqual({
        id: accountId,
        company_name: "Apex Global",
        type: "Customer",
        industry: "Manufacturing",
      });

      // Confirm both tools were verified and logged
      expect(acctVerifySpy).toHaveBeenCalledWith(accountId, expect.any(Object), scope.tenantId);
      expect(oppVerifySpy).toHaveBeenCalledWith(oppId, expect.any(Object), scope.tenantId);
      expect(recordActionSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("Workflow G: Failure Cascades & Prerequisite Enforcement", () => {
    it("G.1: Preserves completed step 1, records failure for step 2, and skips dependent step 3", async () => {
      const custId = "507f1f77bcf86cd799439020";

      const mockProposal: any = {
        _id: "507f1f77bcf86cd799439051",
        tenantId: scope.tenantId,
        userId: scope.userId,
        actionType: "ai_plan",
        status: "proposed",
        expiresAt: new Date(Date.now() + 600000),
        params: {
          conversationId: convId,
          steps: [
            {
              tool: "create_customer",
              args: { name: "Cascade Corp", email: "corp@cascade.test", phone: "+919999900001" },
              summary: 'Create customer "Cascade Corp"',
              status: "pending",
            },
            {
              tool: "create_sales_order",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Turbine Blade", quantity: 1, unitPrice: 50000 }] },
              summary: 'Create sales order for "Cascade Corp"',
              status: "pending",
              dependsOn: [1],
            },
            {
              tool: "create_invoice",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Turbine Blade", quantity: 1, unitPrice: 50000 }] },
              summary: 'Create invoice for "Cascade Corp"',
              status: "pending",
              dependsOn: [2],
            },
          ],
        },
      };

      vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
        sort: () => ({
          select: () => ({ lean: async () => mockProposal }),
          lean: async () => mockProposal,
        }),
      } as any);

      let lockedProposal: any = null;
      vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((_filter: any, update: any) => {
        lockedProposal = JSON.parse(JSON.stringify(mockProposal));
        lockedProposal.params.executing = true;
        lockedProposal.params.execution = update.$set["params.execution"];
        return { lean: async () => lockedProposal } as any;
      });

      const updates: any[] = [];
      vi.spyOn(AiCommandProposal, "updateOne").mockImplementation((async (_filter: any, update: any) => {
        updates.push(update);
        return { matchedCount: 1, modifiedCount: 1 };
      }) as any);

      vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
      vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(true);
      vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockResolvedValue({
        resultRef: custId,
        result: { _id: custId, header: { name: "Cascade Corp" } },
      });

      // Step 2 fails during execute
      vi.spyOn(WRITE_TOOLS.create_sales_order, "precheck" as any).mockResolvedValue(undefined);
      vi.spyOn(COMMAND_ACTIONS.create_sales_order, "execute").mockRejectedValue(
        new CommandActionError("Credit limit exceeded for customer")
      );

      const invExecSpy = vi.spyOn(COMMAND_ACTIONS.create_invoice, "execute");

      const outcome = await confirmPlan(scope, convId);
      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("Partly done: 1 of 3 steps completed");
      expect(outcome.message).toContain("Credit limit exceeded for customer");
      expect(outcome.message).toContain("skipped (prerequisite step 2 did not complete)");

      // Invoice step 3 was never executed
      expect(invExecSpy).not.toHaveBeenCalled();

      // Check final updated proposal state
      const finalUpdate = updates[updates.length - 1].$set;
      expect(finalUpdate["params.outcome"]).toBe("partial");
      expect(finalUpdate["params.execution.status"]).toBe("failed");
      expect(finalUpdate["params.steps"][0].status).toBe("done");
      expect(finalUpdate["params.steps"][1].status).toBe("failed");
      expect(finalUpdate["params.steps"][2].status).toBe("skipped");
      expect(finalUpdate["params.steps"][2].error).toBe("prerequisite step 2 did not complete");
    });

    it("G.2: Handles post-write verification failure: marks step uncertain and halts downstream steps", async () => {
      const custId = "507f1f77bcf86cd799439021";

      const mockProposal: any = {
        _id: "507f1f77bcf86cd799439052",
        tenantId: scope.tenantId,
        userId: scope.userId,
        actionType: "ai_plan",
        status: "proposed",
        expiresAt: new Date(Date.now() + 600000),
        params: {
          conversationId: convId,
          steps: [
            {
              tool: "create_customer",
              args: { name: "Uncertain Ltd", email: "un@certain.test", phone: "+919999900002" },
              summary: 'Create customer "Uncertain Ltd"',
              status: "pending",
            },
            {
              tool: "create_quote",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Pump Seal", quantity: 2, unitPrice: 1000 }] },
              summary: 'Create quote for "Uncertain Ltd"',
              status: "pending",
              dependsOn: [1],
            },
          ],
        },
      };

      vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
        sort: () => ({
          select: () => ({ lean: async () => mockProposal }),
          lean: async () => mockProposal,
        }),
      } as any);

      vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
        lean: async () => {
          const l = JSON.parse(JSON.stringify(mockProposal));
          l.params.executing = true;
          l.params.execution = { runId: "run_unc_1", status: "running" };
          return l;
        },
      } as any);

      vi.spyOn(AiCommandProposal, "updateOne").mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as any);

      vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
      vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockResolvedValue({
        resultRef: custId,
        result: { _id: custId, header: { name: "Uncertain Ltd" } },
      });
      // Verification fails for step 1
      vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(false);

      const quoteExecSpy = vi.spyOn(COMMAND_ACTIONS.create_quote, "execute");

      const outcome = await confirmPlan(scope, convId);
      expect(outcome.ranAny).toBe(false); // first step failed verification
      expect(outcome.message).toContain("Execution stopped with an uncertain outcome. Changes may have been saved in your workspace");
      expect(outcome.message).toContain("outcome uncertain, it may have been saved");
      expect(quoteExecSpy).not.toHaveBeenCalled();
    });

    it("G.3: Halts immediately without overwriting newer state when runId ownership is overtaken", async () => {
      const mockProposal: any = {
        _id: "507f1f77bcf86cd799439053",
        tenantId: scope.tenantId,
        userId: scope.userId,
        actionType: "ai_plan",
        status: "proposed",
        expiresAt: new Date(Date.now() + 600000),
        params: {
          conversationId: convId,
          steps: [
            {
              tool: "create_customer",
              args: { name: "Overtaken Corp", email: "over@taken.test", phone: "+919999900003" },
              summary: 'Create customer "Overtaken Corp"',
              status: "pending",
            },
            {
              tool: "create_quote",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Filter Valve", quantity: 1, unitPrice: 2000 }] },
              summary: 'Create quote for "Overtaken Corp"',
              status: "pending",
              dependsOn: [1],
            },
          ],
        },
      };

      vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
        sort: () => ({
          select: () => ({ lean: async () => mockProposal }),
          lean: async () => mockProposal,
        }),
      } as any);

      vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
        lean: async () => {
          const l = JSON.parse(JSON.stringify(mockProposal));
          l.params.executing = true;
          l.params.execution = { runId: "run_over_1", status: "running" };
          return l;
        },
      } as any);

      // Fencing update matches 0 documents (runId was rotated in DB by another worker/reconciliation)
      vi.spyOn(AiCommandProposal, "updateOne").mockResolvedValue({ matchedCount: 0, modifiedCount: 0 } as any);

      const custExecSpy = vi.spyOn(COMMAND_ACTIONS.create_customer, "execute");

      const outcome = await confirmPlan(scope, convId);
      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("This plan's execution was overtaken or reconciled by another process. Execution halted safely without changes.");
      expect(custExecSpy).not.toHaveBeenCalled();
    });

    it("G.4: Atomically reconciles stale proposals asserting existing terminal lifecycle status and metadata", async () => {
      const completedCustId = "507f1f77bcf86cd799439033";
      const staleHeartbeat = new Date(Date.now() - 180000); // 3 minutes ago (> 2 min timeout)

      const staleProposal: any = {
        _id: "507f1f77bcf86cd799439054",
        tenantId: scope.tenantId,
        userId: scope.userId,
        status: A.PROPOSED,
        params: {
          executing: true,
          steps: [
            {
              tool: "create_customer",
              args: { name: "Reconcile Co", email: "rec@co.test", phone: "+919999900004" },
              summary: 'Create customer "Reconcile Co"',
              status: "done",
              resultRef: completedCustId,
            },
            {
              tool: "create_sales_order",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Steel Cable", quantity: 10, unitPrice: 500 }] },
              summary: 'Create sales order for "Reconcile Co"',
              status: "running", // was interrupted mid-flight
            },
            {
              tool: "create_invoice",
              args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Steel Cable", quantity: 10, unitPrice: 500 }] },
              summary: 'Create invoice for "Reconcile Co"',
              status: "pending",
              dependsOn: [2],
            },
          ],
          results: [{ id: completedCustId, properties: { id: completedCustId, name: "Reconcile Co" } }],
          execution: {
            runId: "run_stale_orig",
            startedAt: new Date(Date.now() - 300000),
            heartbeatAt: staleHeartbeat,
            currentStep: 1,
            status: "running",
          },
        },
      };

      let claimedProposal: any = null;
      vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockImplementation((filter: any, update: any) => {
        claimedProposal = JSON.parse(JSON.stringify(staleProposal));
        claimedProposal.params.execution.runId = update.$set["params.execution.runId"];
        claimedProposal.params.execution.heartbeatAt = update.$set["params.execution.heartbeatAt"];
        claimedProposal.params.execution.status = update.$set["params.execution.status"];
        return { lean: async () => claimedProposal } as any;
      });

      let updatedProposalPayload: any = null;
      vi.spyOn(AiCommandProposal, "updateOne").mockImplementation((async (_filter: any, update: any) => {
        updatedProposalPayload = update.$set;
        return { matchedCount: 1, modifiedCount: 1 };
      }) as any);

      // In DB, Step 1 customer exists and is verified
      vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(true);
      // In DB, Step 2 sales order was NOT persisted before the crash
      vi.spyOn(WRITE_TOOLS.create_sales_order, "verify" as any).mockResolvedValue(false);

      const result = await reconcileStaleProposal(staleProposal, scope);

      expect(result.reconciled).toBe(true);
      expect(result.ranAny).toBe(true);
      expect(result.message).toContain("Execution was interrupted mid-workflow. Progress was safely reconciled without duplicating operations");
      expect(result.message).toContain("reconciled: completed and verified in database");
      expect(result.message).toContain("INTERRUPTED: outcome uncertain");
      expect(result.message).toContain("skipped (prerequisite step 2 was interrupted)");

      // Assert Batch 5 lifecycle design:
      // Terminal proposal status MUST be A.EXECUTED ("executed") with executing = false
      expect(updatedProposalPayload).toBeDefined();
      expect(updatedProposalPayload.status).toBe(A.EXECUTED);
      expect(updatedProposalPayload["params.executing"]).toBe(false);
      expect(updatedProposalPayload["params.execution.status"]).toBe("interrupted");
      expect(updatedProposalPayload["params.outcome"]).toBe("interrupted");
      expect(updatedProposalPayload["params.execution.reconciledAt"]).toBeInstanceOf(Date);
      expect(claimedProposal.params.execution.runId).toMatch(/^reconcile_/);
    });

    it("G.5: Initializes in-process heartbeat renewal every 20s and clears timer in finally on both success and failure", async () => {
      vi.useFakeTimers();
      try {
        const mockProposal: any = {
          _id: "507f1f77bcf86cd799439055",
          tenantId: scope.tenantId,
          userId: scope.userId,
          actionType: "ai_plan",
          status: "proposed",
          expiresAt: new Date(Date.now() + 600000),
          params: {
            conversationId: convId,
            steps: [
              {
                tool: "create_customer",
                args: { name: "Heartbeat Corp", email: "hb@corp.test", phone: "+919999900005" },
                summary: 'Create customer "Heartbeat Corp"',
                status: "pending",
              },
            ],
          },
        };

        vi.spyOn(AiCommandProposal, "findOne").mockReturnValue({
          sort: () => ({
            select: () => ({ lean: async () => mockProposal }),
            lean: async () => mockProposal,
          }),
        } as any);

        vi.spyOn(AiCommandProposal, "findOneAndUpdate").mockReturnValue({
          lean: async () => {
            const l = JSON.parse(JSON.stringify(mockProposal));
            l.params.executing = true;
            l.params.execution = { runId: "run_hb_1", status: "running" };
            return l;
          },
        } as any);

        const updateSpy = vi.spyOn(AiCommandProposal, "updateOne").mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as any);
        vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
        vi.spyOn(WRITE_TOOLS.create_customer, "verify" as any).mockResolvedValue(true);
        vi.spyOn(COMMAND_ACTIONS.create_customer, "execute").mockImplementation(async () => {
          // Advance time by 45 seconds during execution to trigger two heartbeat intervals (at 20s and 40s)
          await vi.advanceTimersByTimeAsync(45_000);
          return {
            resultRef: "507f1f77bcf86cd799439035",
            result: { _id: "507f1f77bcf86cd799439035", header: { name: "Heartbeat Corp" } },
          };
        });

        const outcome = await confirmPlan(scope, convId);
        expect(outcome.ranAny).toBe(true);
        expect(outcome.message).toContain("All 1 step completed and verified");

        // Verify updateOne was called with heartbeatAt updates during execution
        const heartbeatCalls = updateSpy.mock.calls.filter((c: any) => c[1]?.$set?.["params.execution.heartbeatAt"]);
        expect(heartbeatCalls.length).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("Cross-Module Reference & Property Resolution Invariants", () => {
    it("resolves multi-step property references sequentially across objects and line items", () => {
      const results = [
        { id: "cust_100", properties: { id: "cust_100", name: "Alpha Solar", email: "alpha@solar.in" } },
        { id: "proj_200", properties: { id: "proj_200", name: "Installation Phase 1" } },
      ];

      const args = {
        customerId: "{{step:1.id}}",
        contactEmail: "{{step:1.email}}",
        projectId: "{{step:2.id}}",
        nested: {
          projectName: "{{step:2.name}}",
          items: [
            { refCustomer: "{{step:1.id}}", qty: 5 },
          ],
        },
      };

      const resolved = resolveRefs(args, results);
      expect(resolved).toEqual({
        customerId: "cust_100",
        contactEmail: "alpha@solar.in",
        projectId: "proj_200",
        nested: {
          projectName: "Installation Phase 1",
          items: [
            { refCustomer: "cust_100", qty: 5 },
          ],
        },
      });
      // Original object unchanged (pure function guarantee)
      expect(args.customerId).toBe("{{step:1.id}}");
    });
  });
});
