import mongoose from "mongoose";
import { LEAD_STATUSES, leadRemoved, leadUpdateApplied } from "@/lib/ai/commandActions";
import CrmLead from "@/models/crm/Lead";
import CrmTask from "@/models/crm/Task";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmAccount from "@/models/crm/Account";
import CrmCase from "@/models/crm/Case";
import CrmCampaign from "@/models/crm/Campaign";
import CrmContract from "@/models/crm/Contract";
import CrmContact from "@/models/crm/Contact";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, exists, isStepRef, type BrainModule } from "../tools";
import { findAccountDuplicates } from "@/lib/ai/customerDuplicates";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { CLOSED_OPPORTUNITY_STAGES } from "@/lib/crm/pipelineEngine";

export const crm: BrainModule = {
  module: "crm",
  read: {
    pipeline_summary: {
      spec: {
        name: "pipeline_summary",
        description: "CRM sales pipeline totals across all records: how many open opportunities, their total value, and a breakdown by stage. Open excludes Closed Won and Closed Lost. Use for any pipeline, forecast or 'how much is in play' question. Count 0 means no open deals.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      async run(_args, scope) {
        const groups = await CrmOpportunity.aggregate([
          { $match: { tenantId: scope.tenantId } },
          { $group: { _id: "$stage", count: { $sum: 1 }, value: { $sum: { $ifNull: ["$amount", 0] } } } },
        ]).option({ maxTimeMS: 5000 });
        const closed = (stage: string) => groups.find((g) => g._id === stage)?.count ?? 0;
        const stages = groups.filter((g) => !CLOSED_OPPORTUNITY_STAGES.includes(g._id)).map((g) => ({ stage: g._id ?? "Unknown", count: g.count, value: g.value })).sort((a, b) => b.value - a.value);
        return readResult("pipeline_summary", [{
          id: "pipeline_summary",
          openCount: stages.reduce((n, s) => n + s.count, 0),
          openValue: stages.reduce((n, s) => n + s.value, 0),
          stages,
          closedWonCount: closed("Closed Won"),
          closedLostCount: closed("Closed Lost"),
        }]);
      },
    },
    crm_lookup: lookupTool("crm_lookup", "List, count or total CRM leads, opportunities (deals), accounts, contacts (people at an account), cases, campaigns, contracts and tasks. For opportunities, status open means every stage except Closed Won and Closed Lost.", {
      lead: { model: CrmLead, search: ["lead_name", "company_name", "email", "phone"], statusField: "status", dateField: "createdAt",
        fields: { name: "lead_name", company: "company_name", email: "email", phone: "phone", status: "status", score: "lead_score", source: "source", nextFollowUp: "next_followup_date" },
        links: { campaignId: "campaign_id", accountId: "converted_account_id", opportunityId: "converted_opportunity_id" } },
      opportunity: { model: CrmOpportunity, search: ["deal_name"], statusField: "stage", statusGroups: { open: { filter: () => ({ stage: { $nin: CLOSED_OPPORTUNITY_STAGES } }) } }, dateField: "expected_close_date", amountField: "amount", sort: { expected_close_date: -1 },
        fields: { name: "deal_name", stage: "stage", amount: "amount", probability: "probability", expectedClose: "expected_close_date", priority: "priority", nextAction: "next_action" },
        links: { accountId: "account_id", leadId: "lead_id", campaignId: "campaign_id" } },
      account: { model: CrmAccount, search: ["company_name", "industry"], statusField: "status", dateField: "createdAt",
        fields: { name: "company_name", type: "type", industry: "industry", status: "status", segment: "segment", health: "account_health_score" } },
      contact: { model: CrmContact, search: ["first_name", "last_name", "email", "designation", "department"], dateField: "createdAt",
        fields: { firstName: "first_name", lastName: "last_name", designation: "designation", department: "department", email: "email", mobile: "mobile", buyingRole: "role_in_buying", primary: "is_primary", decisionMaker: "is_decision_maker" }, links: { accountId: "account_id" } },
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
    create_contact: {
      action: "create_contact",
      exportedProperties: ["id", "first_name", "last_name", "email", "mobile"],
      crmPermissions: ["contact.create", "contact.write"], // as POST /api/crm/contacts
      describeDependent: (args, refLabel) => {
        const account = refLabel(args.accountId) ?? (args.accountName ? `"${args.accountName}"` : "the account");
        return `Create CRM contact "${args.first_name} ${args.last_name}" at account ${account}.`;
      },
      precheck: async (args, scope) => {
        if (args.accountId && !isStepRef(args.accountId)) {
          if (!mongoose.isValidObjectId(args.accountId) || !(await CrmAccount.exists({ _id: args.accountId, tenantId: scope.tenantId }))) {
            return { ask: "CRM account not found in your workspace." };
          }
        }
        return contactDuplicateCheck(args, scope.tenantId);
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const c = await CrmContact.findOne({ _id: id, tenantId }).select("first_name last_name account_id").lean<any>();
        if (!c || !c.first_name) return false;
        if (args.first_name && c.first_name.trim().toLowerCase() !== String(args.first_name).trim().toLowerCase()) return false;
        if (args.accountId && mongoose.isValidObjectId(args.accountId) && String(c.account_id) !== String(args.accountId)) return false;
        return true;
      },
      spec: {
        name: "create_contact",
        description: "Create a CRM contact (a person) at an existing CRM account. If a matching contact already exists you will be told; then ask the user.",
        parameters: {
          type: "object",
          properties: {
            first_name: text("First name"), last_name: text("Last name"),
            accountName: text("Existing CRM account's exact name"), accountId: text(`CRM account id, if known. ${REF_NOTE}`),
            email: text("Email"), mobile: text("Mobile number"), designation: text("Job title"), department: text("Department"),
            role_in_buying: { type: "string", enum: (CrmContact.schema.path("role_in_buying") as any).enumValues },
            preferred_communication: { type: "string", enum: (CrmContact.schema.path("preferred_communication") as any).enumValues },
            is_primary: { type: "boolean" }, is_decision_maker: { type: "boolean" },
            confirmNew: { type: "boolean", description: "Set true ONLY if the user, after being told about a matching contact, explicitly said this is a different person." },
          },
          required: ["first_name", "last_name"], additionalProperties: false,
        },
      },
    },
    create_account: {
      action: "create_account",
      exportedProperties: ["id", "company_name", "type", "industry"],
      crmPermissions: ["account.create", "account.write"], // as POST /api/crm/accounts
      describeDependent: (args, refLabel) => {
        const ref = Object.values(args).map(refLabel).find(Boolean);
        return `Create CRM account "${args.company_name}"${ref ? ` for ${ref}` : ""}${args.industry ? ` (${args.industry})` : ""}.`;
      },
      precheck: (args, scope) => accountDuplicateCheck(args, scope.tenantId),
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const a = await CrmAccount.findOne({ _id: id, tenantId }).select("company_name").lean<any>();
        if (!a || !a.company_name) return false;
        if (args.company_name && a.company_name.trim().toLowerCase() !== String(args.company_name).trim().toLowerCase()) return false;
        return true;
      },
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
      exportedProperties: ["id", "deal_name", "amount", "stage", "leadId"],
      crmPermissions: ["opportunity.create"], // as POST /api/crm/opportunities
      describeDependent: (args, refLabel) => `Create a CRM opportunity "${args.deal_name}" for account ${refLabel(args.accountId) ?? "(not given)"}${args.amount !== undefined ? `: ₹${Number(args.amount).toLocaleString("en-IN")}` : ": amount not given (₹0)"}${args.stage ? `, stage ${args.stage}` : ""}. Owner: you.`,
      precheck: async (args, scope) => {
        if (args.accountId && !isStepRef(args.accountId)) {
          if (!mongoose.isValidObjectId(args.accountId) || !(await CrmAccount.exists({ _id: args.accountId, tenantId: scope.tenantId }))) {
            return { ask: "CRM account not found in your workspace." };
          }
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const opp = await CrmOpportunity.findOne({ _id: id, tenantId }).select("deal_name account_id amount stage").lean<any>();
        if (!opp || !opp.deal_name) return false;
        if (args.deal_name && opp.deal_name.trim().toLowerCase() !== String(args.deal_name).trim().toLowerCase()) return false;
        if (args.accountId && mongoose.isValidObjectId(args.accountId) && String(opp.account_id) !== String(args.accountId)) return false;
        return true;
      },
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
      exportedProperties: ["id", "lead_name", "company_name", "email", "phone", "status"],
      crmPermissions: ["lead.create", "lead.write"], // as POST /api/crm/leads
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const l = await CrmLead.findOne({ _id: id, tenantId }).select("lead_name").lean<any>();
        if (!l || !l.lead_name) return false;
        if (args.lead_name && l.lead_name.trim().toLowerCase() !== String(args.lead_name).trim().toLowerCase()) return false;
        return true;
      },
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
    update_lead: {
      action: "update_lead",
      crmPermissions: ["lead.edit", "lead.write"], // as PUT /api/crm/leads/[id]
      async precheck(args) {
        if (!args.leadId && !args.leadName) return { ask: "Which lead should be updated?" };
        const fields = ["newName", "company_name", "email", "phone", "location", "industry", "priority", "source", "notes", "budget_range", "expected_timeline", "next_followup_date"];
        return fields.some((f) => args[f]) ? undefined : { ask: "What should change on this lead?" };
      },
      verify: (id, args, tenantId) => leadUpdateApplied(id, args, tenantId),
      spec: {
        name: "update_lead",
        description: "Change a CRM lead's details such as email, phone or company. Pass only the fields the user asked to change. For the lead's status use update_lead_status. A new value must come from the user, never be guessed.",
        parameters: {
          type: "object",
          properties: {
            leadName: text("The lead's current name"), leadId: text(`Lead id, if known. ${REF_NOTE}`),
            newName: text("New lead name, only if renaming"), company_name: text("Company"), email: text("Email"), phone: text("Phone"),
            location: text("Location"), industry: text("Industry"), notes: text("Notes; replaces the current notes"), budget_range: text("Budget range"), expected_timeline: text("Expected timeline"),
            priority: { type: "string", enum: (CrmLead.schema.path("priority") as any).enumValues },
            source: { type: "string", enum: (CrmLead.schema.path("source") as any).enumValues },
            next_followup_date: text("YYYY-MM-DD"),
          },
          additionalProperties: false,
        },
      },
    },
    remove_lead: {
      action: "remove_lead",
      crmPermissions: ["lead.delete"], // as DELETE /api/crm/leads/[id]
      precheck: async (args) => (args.leadId || args.leadName ? undefined : { ask: "Which lead should be deleted?" }),
      verify: (id, _args, tenantId) => leadRemoved(id, tenantId),
      spec: {
        name: "remove_lead",
        description: "Delete one CRM lead when the user asks to delete or remove it. As on the CRM screen, the lead is marked Disqualified with the reason Deleted and the record stays in CRM. One lead at a time.",
        parameters: { type: "object", properties: { leadName: text("The lead's name"), leadId: text(`Lead id, if known. ${REF_NOTE}`) }, additionalProperties: false },
      },
    },
    create_task: {
      action: "create_task",
      exportedProperties: ["id", "title", "status", "category", "due_date"],
      describeDependent: (args, refLabel) => {
        const target = refLabel(args.leadId) ?? Object.values(args).map(refLabel).find(Boolean);
        const targetDesc = target ? ` linked to ${target}` : "";
        const due = args.dueInDays !== undefined ? ` due in ${args.dueInDays} day(s)` : "";
        return `Create CRM task "${args.title}"${targetDesc}${due}, assigned to you.`;
      },
      precheck: async (args, scope) => {
        if (args.leadId && !isStepRef(args.leadId)) {
          if (!mongoose.isValidObjectId(args.leadId) || !(await CrmLead.exists({ _id: args.leadId, tenantId: scope.tenantId }))) {
            return { ask: "CRM lead not found in your workspace." };
          }
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const t = await CrmTask.findOne({ _id: id, tenantId }).select("title priority status linked_lead_id").lean<any>();
        if (!t || !t.title) return false;
        if (args.title && t.title.trim().toLowerCase() !== String(args.title).trim().toLowerCase()) return false;
        if (args.leadId && mongoose.isValidObjectId(args.leadId) && String(t.linked_lead_id) !== String(args.leadId)) return false;
        return true;
      },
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

/**
 * Likely existing contacts in THIS workspace (read-only; never merged or changed). Same email or mobile → ask (the
 * route itself refuses an exact email duplicate); same full name at the same account → ask; at another account → note.
 */
async function contactDuplicateCheck(args: Record<string, any>, tenantId: string): Promise<{ ask?: string; note?: string } | undefined> {
  const email = String(args.email ?? "").trim().toLowerCase();
  const mobile = String(args.mobile ?? "").replace(/\D/g, "").slice(-10);
  const first = String(args.first_name ?? "").trim(), last = String(args.last_name ?? "").trim();
  const or: Record<string, unknown>[] = [];
  if (email) or.push({ email: { $regex: `^${escapeRegex(email)}$`, $options: "i" } });
  if (mobile.length === 10) or.push({ mobile: { $regex: `${mobile.split("").join("\D*")}$` } });
  if (first && last) or.push({ first_name: { $regex: `^${escapeRegex(first)}$`, $options: "i" }, last_name: { $regex: `^${escapeRegex(last)}$`, $options: "i" } });
  if (!or.length) return undefined;
  const rows = await CrmContact.find({ tenantId, $or: or }).populate("account_id", "company_name").select("first_name last_name email mobile account_id").limit(20).maxTimeMS(5000).lean<any[]>();
  if (!rows.length) return undefined;
  const sameAccount = (c: any) => (args.accountName && String(c.account_id?.company_name ?? "").toLowerCase() === String(args.accountName).trim().toLowerCase()) || (args.accountId && String(c.account_id?._id) === String(args.accountId));
  const matches = rows.map((c) => {
    const reason = email && String(c.email ?? "").toLowerCase() === email ? "same email" : mobile.length === 10 && String(c.mobile ?? "").replace(/\D/g, "").slice(-10) === mobile ? "same mobile" : sameAccount(c) ? "same name, same account" : "same name";
    return { reason, line: `- ${c.first_name} ${c.last_name}${c.account_id?.company_name ? ` (${c.account_id.company_name})` : ""}${c.email ? `, ${c.email}` : ""}${c.mobile ? `, ${c.mobile}` : ""} (${reason})` };
  });
  const shown = matches.slice(0, 3).map((m) => m.line).join("\n");
  if (args.confirmNew === true) return { note: `(You confirmed this is a different person from:\n${shown})` };
  if (matches.every((m) => m.reason === "same name")) return { note: `(A contact with the same name exists at another account:\n${shown})` };
  return { ask: `A contact that looks the same already exists in your workspace:\n${shown}\nDo you mean this existing contact, or should I create a separate new one?` };
}
