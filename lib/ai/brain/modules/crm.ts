import { LEAD_STATUSES } from "@/lib/ai/commandActions";
import CrmLead from "@/models/crm/Lead";
import CrmTask from "@/models/crm/Task";
import { text, REF_NOTE, exists, type BrainModule } from "../tools";

export const crm: BrainModule = {
  module: "crm",
  write: {
    create_lead: {
      action: "create_lead",
      verify: exists(CrmLead),
      spec: {
        name: "create_lead",
        description: "Create a new CRM lead.",
        parameters: {
          type: "object",
          properties: { lead_name: text("Person or company name"), company_name: text("Company"), email: text("Email"), phone: text("Phone"), source: text("Lead source, e.g. Referral"), notes: text("Notes") },
          required: ["lead_name"], additionalProperties: false,
        },
      },
    },
    update_lead_status: {
      action: "update_lead_status",
      verify: async (id, args, tenantId) => (await CrmLead.findOne({ _id: id, tenantId }).select("status").lean<{ status?: string }>())?.status === args.status,
      spec: {
        name: "update_lead_status",
        description: "Change a CRM lead's status.",
        parameters: {
          type: "object",
          properties: { leadName: text("Lead name"), leadId: text(`Lead id, if known. ${REF_NOTE}`), status: { type: "string", enum: LEAD_STATUSES } },
          required: ["status"], additionalProperties: false,
        },
      },
    },
    create_task: {
      action: "create_task",
      verify: exists(CrmTask),
      spec: {
        name: "create_task",
        description: "Create a follow-up task assigned to the current user.",
        parameters: {
          type: "object",
          properties: { title: text("What to do"), dueInDays: { type: "number", description: "Days from today until due" }, priority: { type: "string", enum: ["Low", "Medium", "High"] }, leadId: text(`Related lead id, optional. ${REF_NOTE}`) },
          required: ["title"], additionalProperties: false,
        },
      },
    },
  },
};
