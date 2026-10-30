import { LEAD_STATUSES } from "@/lib/ai/commandActions";
import CrmLead from "@/models/crm/Lead";
import CrmTask from "@/models/crm/Task";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmAccount from "@/models/crm/Account";
import CrmCase from "@/models/crm/Case";
import CrmCampaign from "@/models/crm/Campaign";
import CrmContract from "@/models/crm/Contract";
import { lookupTool } from "../lookup";
import { text, REF_NOTE, exists, type BrainModule } from "../tools";
import { findAccountDuplicates } from "@/lib/ai/customerDuplicates";

export const crm: BrainModule = {
  module: "crm",
  read: {
    crm_lookup: lookupTool("crm_lookup", "List, count or total CRM leads, opportunities (deals), accounts, cases, campaigns, contracts and tasks.", {
      lead: { model: CrmLead, search: ["lead_name", "company_name", "email", "phone"], statusField: "status", dateField: "createdAt",
        fields: { name: "lead_name", company: "company_name", email: "email", phone: "phone", status: "status", score: "lead_score", source: "source", nextFollowUp: "next_followup_date" },
        links: { campaignId: "campaign_id", accountId: "converted_account_id", opportunityId: "converted_opportunity_id" } },
      opportunity: { model: CrmOpportunity, search: ["deal_name"], statusField: "stage", dateField: "expected_close_date", amountField: "amount", sort: { expected_close_date: -1 },
        fields: { name: "deal_name", stage: "stage", amount: "amount", probability: "probability", expectedClose: "expected_close_date", priority: "priority", nextAction: "next_action" },
        links: { accountId: "account_id", leadId: "lead_id", campaignId: "campaign_id" } },
      account: { model: CrmAccount, search: ["company_name", "industry"], statusField: "status", dateField: "createdAt",
        fields: { name: "company_name", type: "type", industry: "industry", status: "status", segment: "segment", health: "account_health_score" } },
      case: { model: CrmCase, search: ["case_number", "title"], statusField: "status", dateField: "createdAt",
        fields: { number: "case_number", title: "title", severity: "severity", status: "status", slaBreached: "sla_breached" }, links: { accountId: "account_id" } },
      campaign: { model: CrmCampaign, search: ["campaign_name", "campaign_code"], statusField: "status", dateField: "start_date", amountField: "budget",
        fields: { name: "campaign_name", code: "campaign_code", status: "status", budget: "budget", startDate: "start_date", endDate: "end_date", expectedRevenue: "expected_revenue", actualRevenue: "actual_revenue" } },
      contract: { model: CrmContract, search: ["contract_number"], statusField: "status", dateField: "end_date", amountField: "contract_value", sort: { end_date: 1 },
        fields: { number: "contract_number", status: "status", value: "contract_value", startDate: "start_date", endDate: "end_date", autoRenew: "auto_renew" },
        links: { accountId: "account_id", opportunityId: "opportunity_id" } },
      task: { model: CrmTask, search: ["title"], statusField: "status", dateField: "due_date", sort: { due_date: 1 },
        fields: { title: "title", category: "category", priority: "priority", status: "status", dueDate: "due_date" },
        links: { leadId: "linked_lead_id", accountId: "linked_account_id", opportunityId: "linked_opportunity_id", caseId: "linked_case_id" } },
    }, {
      accountId: { model: CrmAccount, search: ["company_name"] },
      leadId: { model: CrmLead, search: ["lead_name", "company_name"] },
      opportunityId: { model: CrmOpportunity, search: ["deal_name"] },
      campaignId: { model: CrmCampaign, search: ["campaign_name", "campaign_code"] },
      caseId: { model: CrmCase, search: ["case_number", "title"] },
    }),
  },
  write: {
    create_account: {
      action: "create_account",
      crmPermissions: ["account.create", "account.write"], // as POST /api/crm/accounts
      precheck: (args, scope) => accountDuplicateCheck(args, scope.tenantId),
      verify: async (id, _args, tenantId) => Boolean(await CrmAccount.exists({ _id: id, tenantId })),
      spec: {
        name: "create_account",
        description: "Create a CRM account (a company you sell to or work with), owned by the current user. If a matching account already exists you will be told; then ask the user whether they mean the existing account.",
        parameters: {
          type: "object",
          properties: {
            company_name: text("Company name"),
            type: { type: "string", enum: (CrmAccount.schema.path("type") as any).enumValues },
            industry: text("Industry"),
            size: { type: "string", enum: (CrmAccount.schema.path("size") as any).enumValues, description: "Employees" },
            segment: { type: "string", enum: (CrmAccount.schema.path("segment") as any).enumValues },
            website: text("Website"), tax_id: text("GSTIN or other tax id"),
            billing_address: text("Billing address"), shipping_address: text("Shipping address"), source: text("Source, e.g. Referral"),
            confirmNew: { type: "boolean", description: "Set true ONLY if the user, after being told about a similar existing account, explicitly said this is a different, new account." },
          },
          required: ["company_name"], additionalProperties: false,
        },
      },
    },
    create_opportunity: {
      action: "create_opportunity",
      crmPermissions: ["opportunity.create"], // as POST /api/crm/opportunities
      describeDependent: (args, refLabel) => `Create a CRM opportunity "${args.deal_name}" for account ${refLabel(args.accountId) ?? "(not given)"}${args.amount !== undefined ? `: ₹${Number(args.amount).toLocaleString("en-IN")}` : ": amount not given (₹0)"}${args.stage ? `, stage ${args.stage}` : ""}. Owner: you.`,
      verify: async (id, _args, tenantId) => Boolean(await CrmOpportunity.exists({ _id: id, tenantId })),
      spec: {
        name: "create_opportunity",
        description: "Create a CRM opportunity (deal) for an existing CRM account, owned by the current user. Look the account up first if unsure of its exact name.",
        parameters: {
          type: "object",
          properties: {
            deal_name: text("Opportunity / deal name"),
            accountName: text("Existing CRM account's exact name"),
            accountId: text(`CRM account id, if known. ${REF_NOTE}`),
            amount: { type: "number", description: "Deal value in rupees" },
            stage: { type: "string", enum: (CrmOpportunity.schema.path("stage") as any).enumValues },
            probability: { type: "number", description: "0-100" },
            priority: { type: "string", enum: ["Low", "Medium", "High"] },
            expected_close_date: text("YYYY-MM-DD"),
            next_action: text("Next step"), notes: text("Notes"), source: text("Source, e.g. Referral"),
          },
          required: ["deal_name"], additionalProperties: false,
        },
      },
    },
    create_lead: {
      action: "create_lead",
      crmPermissions: ["lead.create", "lead.write"], // as POST /api/crm/leads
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
      crmPermissions: ["lead.edit", "lead.write"], // as PATCH /api/crm/leads/[id]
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
        description: "Create a follow-up task or reminder assigned to the current user. Only a title is required: put who or what it is about in the title. Link a lead only if one is already known; if none is found, still create the task without it. Never ask the user to create a lead or account first.",
        parameters: {
          type: "object",
          properties: { title: text("What to do"), dueInDays: { type: "number", description: "Days from today until due" }, priority: { type: "string", enum: ["Low", "Medium", "High"] }, leadId: text(`Related lead id, optional. ${REF_NOTE}`) },
          required: ["title"], additionalProperties: false,
        },
      },
    },
  },
};

/**
 * Brain decision on likely existing accounts (shared rule: lib/ai/customerDuplicates.ts). Never merges or changes them.
 * An exact same-name account can't be created at all: POST /api/crm/accounts refuses it.
 */
async function accountDuplicateCheck(args: Record<string, any>, tenantId: string): Promise<{ ask?: string; note?: string } | undefined> {
  const matches = await findAccountDuplicates(args, tenantId);
  if (!matches.length) return undefined;
  const shown = matches.slice(0, 3).map((m) => m.line).join("\n");
  if (matches.some((m) => m.exactName)) return { ask: `An account with this exact name already exists in your workspace:\n${shown}\nThe CRM doesn't allow two accounts with the same name. Do you mean the existing account, or should the new one have a distinguishing name?` };
  if (args.confirmNew === true) return { note: `(You confirmed this is a separate account from:\n${shown})` };
  if (matches.every((m) => m.differs)) return { note: `(A similarly named account exists with a different tax id or website, so this creates a separate account:\n${shown})` };
  return { ask: `An account that looks the same already exists in your workspace:\n${shown}\nDo you mean this existing account, or should I create a separate new one?` };
}
