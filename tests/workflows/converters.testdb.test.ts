/**
 * PLT-09 (CM03 pp. 10, 34): Converters for Studio, CRM automation rules, and CRM
 * visual builder onto the unified workflow engine, idempotent migration, and deprecation headers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import CrmWorkflowDefinition from "@/models/crm/WorkflowDefinition";
import CrmTask from "@/models/crm/Task";
import CrmNotification from "@/models/crm/Notification";
import Workflow, { WORKFLOW_SOURCE, WORKFLOW_STATUS } from "@/models/studio/Workflow";
import WorkflowRun from "@/models/studio/WorkflowRun";
import { triggerAutomation } from "@/lib/crm/automationEngine";
import { runWorkflow } from "@/lib/studio/actions";
import { dispatchEvent } from "@/lib/studio/dispatch";
import {
  compileGraphToUnifiedWorkflow,
  crmActionsToUnifiedSteps,
  crmConditionsToJsonLogic,
  crmRuleToUnifiedWorkflowInput,
  unifiedWorkflowToLegacyRuleDto,
} from "@/lib/workflows/converters";
import { migrateLegacyWorkflows } from "@/lib/workflows/migrate";
import { GET as getCrmAutomations, POST as postCrmAutomation } from "@/app/api/crm/automations/route";
import { PUT as putCrmAutomation, DELETE as deleteCrmAutomation } from "@/app/api/crm/automations/[id]/route";
import { POST as postStudioWorkflow } from "@/app/api/studio/workflows/route";

const TENANT_A = "t-plt09-a";
const ADMIN_ID = new mongoose.Types.ObjectId();

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: String(ADMIN_ID), tenantId: TENANT_A, role: "admin", name: "Admin 09" },
  })),
}));

const runDb = process.env.QA_RUN_DB_TESTS === "1";

function req(url: string, opts?: { method?: string; body?: unknown }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: opts?.body !== undefined ? { "content-type": "application/json" } : {},
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

describe("PLT-09 converters (pure unit checks)", () => {
  it("converts CRM rule conditions and actions into unified steps + JSONLogic", () => {
    const logic = crmConditionsToJsonLogic([
      { field: "amount", operator: "greater_than", value: 10000 },
      { field: "stage", operator: "equals", value: "Negotiation" },
    ]);
    expect(logic).toEqual({
      and: [
        { ">": [{ var: "payload.amount" }, 10000] },
        { "==": [{ var: "payload.stage" }, "Negotiation"] },
      ],
    });

    const steps = crmActionsToUnifiedSteps("Quote", [
      { type: "trigger_approval", payload: { policyKey: "quote.discount" } },
      { type: "create_task", payload: { title: "Follow up" } },
      { type: "send_whatsapp", payload: { message: "Sent quote" } },
    ]);
    expect(steps).toEqual([
      { kind: "approval", policyKey: "quote.discount", args: { entity: "Quote", policyKey: "quote.discount" } },
      { kind: "action", action: "create_task", args: { entity: "Quote", title: "Follow up" } },
      { kind: "action", action: "send_message", args: { entity: "Quote", channel: "WhatsApp", message: "Sent quote" } },
    ]);
  });

  it("compiles React Flow graph nodes to unified Workflow input cleanly", () => {
    const compiled = compileGraphToUnifiedWorkflow("Deal follow-up", [
      { id: "t1", data: { kind: "trigger", entity: "Opportunity", trigger: "stage_changed" } },
      { id: "c1", data: { kind: "condition", field: "stage", operator: "equals", value: "Negotiation" } },
      { id: "a1", data: { kind: "action", actionType: "create_task", payload: '{"title":"Prep contract"}' } },
    ]);
    expect("workflow" in compiled).toBe(true);
    if ("workflow" in compiled) {
      expect(compiled.workflow.source).toBe(WORKFLOW_SOURCE.CRM_BUILDER);
      expect(compiled.workflow.trigger).toEqual({ event: "crm.opportunity.stage_changed", entity: "Opportunity" });
      expect(compiled.workflow.steps).toHaveLength(1);
    }
  });

  it("round-trips unified workflow to CRM UI DTO", () => {
    const input = crmRuleToUnifiedWorkflowInput(
      {
        name: "Lead welcome",
        entity: "Lead",
        trigger: "record_created",
        conditions: [{ field: "source", operator: "equals", value: "Web" }],
        actions: [{ type: "send_notification", payload: { title: "New Web Lead" } }],
        enabled: true,
      },
      { tenantId: TENANT_A, createdBy: String(ADMIN_ID) },
    );
    const dto = unifiedWorkflowToLegacyRuleDto({ ...input, _id: "abc" });
    expect(dto).toMatchObject({
      name: "Lead welcome",
      entity: "Lead",
      trigger: "record_created",
      enabled: true,
      actions: [{ type: "send_notification", payload: { title: "New Web Lead" } }],
    });
  });
});

describe.skipIf(!runDb)("PLT-09 Unified CRM/Studio Routing & Idempotent Migration (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      CrmAutomationRule.init(),
      CrmWorkflowDefinition.init(),
      CrmTask.init(),
      CrmNotification.init(),
      Workflow.init(),
      WorkflowRun.init(),
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      CrmAutomationRule.deleteMany({ tenantId: TENANT_A }),
      CrmWorkflowDefinition.deleteMany({ tenantId: TENANT_A }),
      CrmTask.deleteMany({ tenantId: TENANT_A }),
      CrmNotification.deleteMany({ tenantId: TENANT_A }),
      Workflow.deleteMany({ tenantId: TENANT_A }),
      WorkflowRun.deleteMany({ tenantId: TENANT_A }),
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect().catch(() => {});
  });

  it("migrates legacy CRM rules, definitions, and Studio workflows idempotently", async () => {
    await CrmAutomationRule.create({
      tenantId: TENANT_A,
      name: "Legacy Lead Rule",
      trigger: "record_created",
      entity: "Lead",
      conditions: [{ field: "country", operator: "equals", value: "IN" }],
      actions: [{ type: "create_task", payload: { title: "Call IN lead" } }],
      enabled: true,
      createdBy: ADMIN_ID,
    });

    await CrmWorkflowDefinition.create({
      tenantId: TENANT_A,
      name: "Legacy Visual Flow",
      entity: "Opportunity",
      trigger: "stage_changed",
      isActive: true,
      nodes: [
        { id: "c1", data: { kind: "condition", field: "stage", operator: "equals", value: "Won" } },
        { id: "a1", data: { kind: "action", actionType: "send_notification", payload: { title: "Deal won" } } },
      ],
      edges: [],
      compiledActions: [],
      createdBy: ADMIN_ID,
    });

    const dry = await migrateLegacyWorkflows(TENANT_A, { apply: false });
    expect(dry.dryRun).toBe(true);
    expect(dry.created).toBe(2);
    expect(await Workflow.countDocuments({ tenantId: TENANT_A })).toBe(0);

    const applied = await migrateLegacyWorkflows(TENANT_A, { apply: true });
    expect(applied.created).toBe(2);
    expect(await Workflow.countDocuments({ tenantId: TENANT_A })).toBe(2);

    const second = await migrateLegacyWorkflows(TENANT_A, { apply: true });
    expect(second.created).toBe(0);
    expect(second.skippedAlreadyMigrated).toBe(2);

    // Executing migrated CRM trigger runs unified engine ONCE without duplicating task
    const leadId = new mongoose.Types.ObjectId().toString();
    await triggerAutomation(TENANT_A, "record_created", "Lead", leadId, { country: "IN", owner_id: ADMIN_ID });
    expect(await CrmTask.countDocuments({ tenantId: TENANT_A, title: "Call IN lead" })).toBe(1);
    expect(await WorkflowRun.countDocuments({ tenantId: TENANT_A })).toBe(1);
  });

  it("routes /api/crm/automations and /api/studio/* onto unified Workflow with deprecation headers", async () => {
    const postRes = await postCrmAutomation(
      req("http://localhost/api/crm/automations", {
        method: "POST",
        body: {
          name: "VIP Lead Rule",
          entity: "Lead",
          trigger: "record_created",
          conditions: [{ field: "budget", operator: "greater_than", value: 50000 }],
          actions: [{ type: "create_task", payload: { title: "Assign AE" } }],
          enabled: true,
        },
      }),
    );
    expect(postRes.status).toBe(201);
    expect(postRes.headers.get("deprecation")).toBe("true");
    expect(postRes.headers.get("link")).toContain("/api/v2/workflows");
    const createdJson = await postRes.json();

    // Stored in unified workflows collection, NOT legacy CrmAutomationRule
    expect(await CrmAutomationRule.countDocuments({ tenantId: TENANT_A })).toBe(0);
    expect(await Workflow.countDocuments({ tenantId: TENANT_A, source: WORKFLOW_SOURCE.CRM_RULE })).toBe(1);

    // Visual graph submission via same endpoint stores source: crm_builder
    const builderRes = await postCrmAutomation(
      req("http://localhost/api/crm/automations", {
        method: "POST",
        body: {
          name: "Canvas Flow",
          nodes: [
            { id: "t1", data: { kind: "trigger", entity: "Quote", trigger: "quote_accepted" } },
            { id: "a1", data: { kind: "action", actionType: "send_notification", payload: { title: "Quote signed" } } },
          ],
          enabled: true,
        },
      }),
    );
    expect(builderRes.status).toBe(201);
    expect(await Workflow.countDocuments({ tenantId: TENANT_A, source: WORKFLOW_SOURCE.CRM_BUILDER })).toBe(1);

    const listRes = await getCrmAutomations();
    const listJson = await listRes.json();
    expect(listJson.data).toHaveLength(2);

    // Toggle disabled via PUT
    const putRes = await putCrmAutomation(
      req(`http://localhost/api/crm/automations/${createdJson.data._id}`, {
        method: "PUT",
        body: { enabled: false },
      }),
      { params: Promise.resolve({ id: String(createdJson.data._id) }) },
    );
    expect(putRes.status).toBe(200);
    const updatedWf = await Workflow.findById(createdJson.data._id).lean();
    expect(updatedWf?.status).toBe(WORKFLOW_STATUS.PAUSED);

    // Studio create + runWorkflow + dispatchEvent execute via unified engine
    const studioRes = await postStudioWorkflow(
      req("http://localhost/api/studio/workflows", {
        method: "POST",
        body: {
          name: "Studio Event Flow",
          triggerType: "event",
          eventKey: "customer.created",
          steps: [{ type: "notify", params: { title: "New Cust", message: "Hi {{payload.name}}" } }],
          enabled: true,
        },
      }),
    );
    expect(studioRes.status).toBe(200);
    expect(studioRes.headers.get("deprecation")).toBe("true");
    const studioJson = await studioRes.json();
    const wfDoc = await Workflow.findById(studioJson.data._id);

    const runOut = await runWorkflow(wfDoc!, { name: "Acme" }, { trigger: "manual", userId: String(ADMIN_ID) });
    expect(runOut.status).toBe("success");

    const dispatchOut = await dispatchEvent(TENANT_A, "customer.created", { name: "Beta" });
    expect(dispatchOut.ran).toBe(1);
    expect(await CrmNotification.countDocuments({ tenantId: TENANT_A, title: "New Cust" })).toBe(2);

    const delRes = await deleteCrmAutomation(
      req(`http://localhost/api/crm/automations/${createdJson.data._id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(createdJson.data._id) }) },
    );
    expect(delRes.status).toBe(200);
    expect(await Workflow.countDocuments({ _id: createdJson.data._id })).toBe(0);
  });
});

