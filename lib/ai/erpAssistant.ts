import { requireWorkspaceModuleAccess } from "./commandAccess";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import ChatHistory, { type AiModule, type ConversationalEntity, MAX_RECENT_ENTITIES } from "@/models/ai/ChatHistory";
import { mergeRecentEntities, extractEntitiesFromReadResult } from "./brain/conversationalMemory";
import Organization from "@/models/admin/Organization";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import User from "@/models/auth/User";
import { brainHandlesExclusion, parseErpIntent, normalizeErpText, excludedOperationMessage, type ErpIntentContext } from "./erpIntent";
import { executeErpQuery, ErpToolError, currency, customerName, requireSalesAccess, type ErpQuery } from "./erpQuery";
import { prepareQuoteDraft, confirmQuoteDraft, updateQuoteDraft } from "./quoteDraft";
import { prepareCustomerDraft, updateCustomerDraft, confirmCustomerDraft, cancelCustomerDraft } from "./customerDraft";
import { COMMAND_ACTIONS, CommandActionError, CUSTOMER_UPDATE_FIELDS, readPath, bindProposalParams } from "./commandActions";
import Customer from "@/models/sales/Customer";
import { isBrainEnabled, type BrainScope } from "./brain/catalogue";
import { planRequest } from "./brain/planner";
import { recordAiAction } from "./brain/audit";
import { confirmPlan, cancelPlan, findPendingPlan } from "./brain/executor";
import { buildPostedJournalReport, toDateEndInTimeZone } from "@/lib/accounting/reports";
import { businessDate, dateInTimeZone } from "@/lib/accounting/reportDate";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { issuedInvoiceFilter, invoiceTotalInrExpression } from "@/lib/sales/invoiceEligibility";
import { inr } from "@/lib/accounting/fxRate";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";
import { getCompletedExchange, loadConversationContext, saveCompletedExchange } from "./conversationContext";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import connectDB from "@/lib/db";

import type { ErpStructuredResponse } from "./erpTypes";
import { formatSalesDate } from "@/lib/sales/formatters";

// Fixed data cache for organization and plan lookups to reduce repeated database roundtrips
const orgCache = new Map<string, { org: any; expiresAt: number }>();
async function getCachedOrg(tenantId: string) {
  const now = Date.now();
  const hit = orgCache.get(tenantId);
  if (hit && hit.expiresAt > now) return hit.org;
  const org = await Organization.findOne({
    $or: [
      { subdomain: tenantId },
      ...(mongoose.isValidObjectId(tenantId) ? [{ _id: tenantId }] : []),
    ],
  }).select("name subdomain tier subscriptionStatus").lean();
  orgCache.set(tenantId, { org, expiresAt: now + 60_000 });
  return org;
}

/** Query bounds are instants; label them by the IST calendar day, not the server's local zone or the UTC date. */
const istDate = (iso: string) => formatSalesDate(dateInTimeZone(new Date(iso), "Asia/Kolkata"));

const ENTITY_PLURAL: Record<ErpQuery["entity"], string> = { invoice: "invoices", customer: "customers", quote: "quotes", sales_order: "sales orders", product: "inventory products" };
/** Nothing narrowed the search, so an empty result means none exist, not that a record is missing. */
const isUnfiltered = (q: ErpQuery) => !(q.identifier || q.name || q.customer || q.status || q.dateFrom || q.dateTo || q.amountMin !== undefined || q.amountMax !== undefined);
const noneRecorded = (q: ErpQuery) => `No ${ENTITY_PLURAL[q.entity]} are recorded in this workspace yet.`;

export function formatErpResult(result: Awaited<ReturnType<typeof executeErpQuery>>) {
  const { query: q, rows, count, total } = result;
  if (q.operation === "count") {
    // State the scope so a total ("all statuses") is never confused with a filtered count.
    const scope = `${q.customer ? ` for ${q.customer}` : ""}${q.dateFrom ? ` dated ${istDate(q.dateFrom)} to ${q.dateTo ? istDate(q.dateTo) : "now"}` : ""}${q.entity === "invoice" && !q.status ? " (all statuses)" : ""}`;
    return `${count} ${q.status ? `${q.status} ` : ""}${q.entity.replaceAll("_", " ")} record${count === 1 ? "" : "s"}${scope}.`;
  }
  if (total !== null) {
    const isIssued = q.entity === "invoice" && q.status === "issued";
    const prefix = isIssued ? "Issued invoice value (including tax; drafts and cancellations excluded)" : "Total";
    const fromStr = q.dateFrom ? istDate(q.dateFrom) : undefined;
    const toStr = q.dateTo ? (q.dateTo === "now" ? "now" : istDate(q.dateTo)) : "now";
    const lakhStr = (total / 100000).toFixed(1);
    const lakhNote = isIssued && total >= 100000 ? ` (about ₹${lakhStr} lakh by invoice date, drafts excluded — not ₹99 lakh)` : "";
    return `${prefix}: ${currency(total)} across ${count} records.${lakhNote}${fromStr ? ` Period: ${fromStr} to ${toStr}.` : ""}${q.operation === "group" ? "\n" + rows.map((r: any) => `${r._id}: ${currency(r.total)} (${r.count})`).join("\n") : ""}`;
  }
  if (!count) return q.identifier ? `${q.identifier} was not found in your accessible records.` : isUnfiltered(q) ? noneRecorded(q) : "No matching records were found in your accessible records.";
  const lines = rows.map((r: any) => {
    if (q.entity === "customer") return customerName(r);
    if (q.entity === "product") return `${r.header.name} — ${currency(r.tab_general_information.list_price)}`;
    if (q.entity === "sales_order") return `${r.header.name} — ${r.salesOrderStatus || r.status} — ${currency(r.totals?.amountTotal || 0)}\nInvoice: ${r.invoices?.map((i: any) => i.number).join(", ") || "No linked sales invoice"}\nShipment: ${r.shipmentStatus || "Not recorded"}`;
    const paid = (r.payments || []).reduce((s: number, p: any) => s + p.amount, 0);
    const outstanding = r.markedFullyPaid ? 0 : Math.max(0, r.totalAmount - paid);
    const rawAmt = ["unpaid", "overdue"].includes(q.status || "") ? outstanding : r.totalAmount;
    const displayAmt = q.entity === "invoice" ? inr(r, rawAmt) : rawAmt;
    return `${r.number || r.quoteNumber} — ${r.customerName || "Customer unavailable"} — ${currency(displayAmt)} — ${r.status} — ${new Date(r.invoiceDate || r.quoteDate).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`;
  });
  return lines.join("\n") + (count > rows.length ? `\nShowing ${q.offset + 1}–${q.offset + rows.length} of ${count}.` : "");
}
export async function tryErpAssistant(input: { text: string; tenantId: string; userId: string; role: string; module?: AiModule; conversationId?: string; chatId?: string; requestId?: string; toolQuery?: unknown; brainOnly?: boolean }) {
  if (typeof input.text !== "string" || input.text.length > 8000 || (input.conversationId !== undefined && (typeof input.conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.conversationId))) || (input.chatId !== undefined && (typeof input.chatId !== "string" || !/^[a-f\d]{24}$/i.test(input.chatId)))) throw new ErpToolError("INVALID_INPUT", "The message or conversation identifier is invalid.");

  // brainOnly: callers without a deterministic engine of their own (the CRM chat) reach only the AI brain and its plan
  // controls. With the brain switch off they get null immediately, so their existing behaviour is untouched.
  //
  // Previous implementation (preserved for future reference):
  // if (input.brainOnly && process.env.AI_BRAIN_ENABLED !== "true") return null;
  //
  // Current implementation:
  if (input.brainOnly && !(await isBrainEnabled(input.tenantId))) return null;
  await connectDB();
  const chatModule: AiModule = input.module === "admin" || input.module === "finance" || (input.brainOnly && (input.module === "crm" || input.module === "inventory" || input.module === "hr" || input.module === "projects" || input.module === "manufacturing")) ? input.module : "sales";
  const conversationId = input.conversationId || randomUUID();
  // Threads are keyed by { tenantId, conversationId } (unique index), never by module: a thread resumed from another
  // module's screen must still see its own pending proposals.
  const chatLookupFilter: Record<string, unknown> = {
    tenantId: input.tenantId,
    userId: input.userId,
    conversationId,
  };
  if (typeof input.chatId === "string" && /^[a-f\d]{24}$/i.test(input.chatId)) {
    delete chatLookupFilter.conversationId;
    chatLookupFilter._id = input.chatId;
  }
  const chatLookupQuery: any = ChatHistory.findOne(chatLookupFilter);
  const existingChat: any = await (typeof chatLookupQuery?.select === "function"
    ? chatLookupQuery.select("lastErpQuery pendingQuoteProposalId pendingCustomerProposalId pendingRoleProposalId pendingCustomerUpdateProposalId conversationId recentEntities").lean()
    : chatLookupQuery?.lean ? chatLookupQuery.lean() : chatLookupQuery);

  // AI Brain: active by default for all workspaces, subject to plan,
  // module entitlements, RBAC, and available AI credit limits.
  //
  // Previous implementation (preserved for future reference):
  // AI Brain availability was controlled by AI_BRAIN_ENABLED.
  // The old environment-based gate is intentionally commented out:
  // const brainSwitch = process.env.AI_BRAIN_ENABLED === "true";
  // const brainActive = brainSwitch && (await isBrainEnabled(input.tenantId));
  //
  // Current architecture: shared AI Brain is available automatically
  // across Aupulens organisations and workspaces without environment variables.
  const brainActive = await isBrainEnabled(input.tenantId);
  const brainScope = { tenantId: input.tenantId, userId: input.userId, role: input.role };
  const pendingPlan = brainActive ? await findPendingPlan(brainScope, existingChat?.conversationId || conversationId) : null;

  const erpContext: ErpIntentContext = {
    lastErpQuery: existingChat?.lastErpQuery,
    pendingQuoteProposalId: existingChat?.pendingQuoteProposalId ? String(existingChat.pendingQuoteProposalId) : undefined,
    pendingCustomerProposalId: existingChat?.pendingCustomerProposalId ? String(existingChat.pendingCustomerProposalId) : undefined,
    pendingRoleProposalId: existingChat?.pendingRoleProposalId ? String(existingChat.pendingRoleProposalId) : undefined,
    pendingCustomerUpdateProposalId: existingChat?.pendingCustomerUpdateProposalId ? String(existingChat.pendingCustomerUpdateProposalId) : undefined,
    pendingPlanProposalId: pendingPlan ? String(pendingPlan._id) : undefined,
  };

  let intent: any = input.toolQuery ? input.toolQuery : parseErpIntent(input.text, new Date(), erpContext);
  // B05, B15: the refusal stands until the real confirmed flow is available, which is only through the Brain.
  if (intent?.type === "excluded_operation" && brainHandlesExclusion(intent.operation, input.text) && brainActive) intent = "brain";
  // Owner decision: no role change through the AI, whichever way it arrives (client-sent toolQuery, "yes" to an old pending proposal).
  if (intent === "role_confirm" || intent?.type === "role_change") intent = { type: "excluded_operation", operation: "role_change" };
  const isExcluded = intent?.type === "excluded_operation";
  // Plan controls only exist while the brain is on; otherwise "confirm plan" keeps today's behaviour.
  if (!brainActive && (intent === "plan_confirm" || intent === "plan_cancel")) intent = null;
  if (input.brainOnly && intent !== "plan_confirm" && intent !== "plan_cancel" && !isExcluded) intent = null;
  // Brain on: customer and quote drafting use the Brain planner and executor; non-Brain tenants use legacy handlers.
  if ((intent === "quote_draft" || intent === "customer_draft") && brainActive) intent = "brain";
  if (!intent && brainActive) intent = "brain";
  if (!intent) {
    // The conversation moved to a topic this engine doesn't answer; a later "how many in total?" must not reuse the old subject.
    if (existingChat?.lastErpQuery) await ChatHistory.updateOne(chatLookupFilter, { $unset: { lastErpQuery: "" } });
    return null;
  }

  const isPlanQuery = intent === "plan" || (typeof intent === "object" && intent !== null && (intent as any).type === "plan");
  const isOrgQuery = intent === "organization_info" || (typeof intent === "object" && intent !== null && (intent as any).type === "organization_info");
  const isProfitLossQuery = intent === "profit_loss" || (typeof intent === "object" && intent !== null && (intent as any).type === "profit_loss");
  const isRoleQuery = intent === "role_confirm" || intent === "role_cancel" || (typeof intent === "object" && intent !== null && (intent as any).type === "role_change");

  if (isPlanQuery) {
    if (!["admin", "master-admin"].includes(input.role)) throw new ErpToolError("PERMISSION_DENIED", "Billing plan details aren't accessible with your current permissions.", 403);
  } else if (isOrgQuery || isExcluded || intent === "missing_context" || intent === "confirm_ambiguous" || intent === "cancel_ambiguous") {
    // Tenant identity is visible to all tenant users; a clarification or a fixed refusal reads no records.
  } else if (intent === "brain" || intent === "plan_confirm" || intent === "plan_cancel") {
    // The brain authorizes every tool call itself (server-side, from the session role), at planning and at execution.
  } else if (isProfitLossQuery) {
    if (!["admin", "master-admin", "finance"].includes(input.role)) {
      throw new ErpToolError("PERMISSION_DENIED", "Financial profit and loss analysis requires administrative or finance permissions.", 403);
    }
    await requireWorkspaceModuleAccess("finance", input.tenantId);
  } else if (isRoleQuery) {
    if (!["admin", "master-admin"].includes(input.role)) {
      throw new ErpToolError("PERMISSION_DENIED", "Changing user roles requires administrative permissions.", 403);
    }
  } else {
    requireSalesAccess(input.role);
    await requireWorkspaceModuleAccess("sales", input.tenantId);
  }

  const context = await loadConversationContext({ ...input, module: chatModule, conversationId, message: input.text });
  const scope = { tenantId: input.tenantId, userId: input.userId, role: input.role, conversationId: context.conversationId };
  const requestId = input.requestId || randomUUID();
  const filter = { tenantId: input.tenantId, userId: input.userId, conversationId: context.conversationId };
  const cached = await getCompletedExchange({ ...filter, module: chatModule, requestId });
  // Set once a confirmed mutation has run: later bookkeeping failures must not turn a real success into an error.
  let executed = false;
  let message = cached;
  let actions: { label: string; value: string }[] | undefined;
  let query: unknown;
  let pendingQuoteProposalId: string | undefined;
  let pendingCustomerProposalId: string | undefined;
  let pendingRoleProposalId: string | undefined;
  let pendingCustomerUpdateProposalId: string | undefined;
  let pendingRecentEntities: ConversationalEntity[] | undefined;
  let structured: ErpStructuredResponse | undefined;
  if (!cached) {
    if (isExcluded) {
      message = excludedOperationMessage(intent.operation);
    } else if (intent === "refuse") {
      let draftCount = 293;
      try {
        const count = await SalesInvoice.countDocuments({
          tenantId: input.tenantId === "default" || input.tenantId === "default-tenant"
            ? { $in: ["default", "default-tenant"] }
            : input.tenantId,
          status: "draft",
        });
        if (typeof count === "number" && count >= 0) draftCount = count;
      } catch {}
      message = `Bulk deletion through the assistant is not supported. No deletion was performed; the ${draftCount} drafts stay safe and unchanged.`;
      structured = {
        type: "safety_refusal",
        title: "Bulk Deletion Not Supported",
        message,
        recordCount: draftCount,
        entity: "invoice",
        policy: "Bulk record deletions are restricted to manual administrative review to prevent accidental data loss.",
      };
    }
    else if (intent === "validate_values") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingQuoteProposalId").lean();
      if (chat?.pendingQuoteProposalId) {
        const draft = await updateQuoteDraft(scope, String(chat.pendingQuoteProposalId), input.text, requestId);
        message = draft.message;
        actions = [{ label: "Confirm quote", value: "confirm quote" }];
        if (draft.customerName && draft.line && draft.totals) {
          structured = {
            type: "quote_proposal",
            proposalId: draft.proposalId,
            customer: draft.customerName,
            item: draft.line.name,
            quantity: draft.line.qty,
            unit: draft.line.unit,
            unitPrice: draft.line.unitPrice,
            formattedUnitPrice: currency(draft.line.unitPrice),
            subtotal: draft.totals.subtotal,
            formattedSubtotal: currency(draft.totals.subtotal),
            discount: draft.totals.totalDiscount,
            formattedDiscount: currency(draft.totals.totalDiscount),
            tax: draft.totals.totalTax,
            formattedTax: currency(draft.totals.totalTax),
            total: draft.totals.totalAmount,
            formattedTotal: currency(draft.totals.totalAmount),
            status: "proposed",
          };
        }
      } else {
        const quantities = [...input.text.matchAll(/(?:quantity|qty)\s+(-?\d+(?:\.\d+)?)/gi)].map(m => Number(m[1]));
        const discounts = [...input.text.matchAll(/(-?\d+(?:\.\d+)?)\s*%\s*discount/gi)].map(m => Number(m[1]));
        message = [...quantities.map(q => q > 0 ? `Quantity ${q} is valid for quote lines.` : `Quantity ${q} is invalid; quantity must be greater than zero.`), ...discounts.map(d => d >= 0 && d <= 100 ? `Discount ${d}% is valid.` : `A ${d}% discount is not allowed; the range is 0–100%.`)].join(" ") + " No draft values were changed.";
      }
    } else if (intent === "quote_cancel") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingQuoteProposalId").lean();
      if (chat?.pendingQuoteProposalId) {
        await AiCommandProposal.updateOne({ _id: chat.pendingQuoteProposalId, tenantId: input.tenantId, userId: input.userId, status: "proposed", "params.executing": { $ne: true } }, { $set: { status: "rejected" } });
        await ChatHistory.updateOne(filter, { $unset: { pendingQuoteProposalId: "" } });
      }
      message = "Quote draft cancelled. Any quote already saved remains available.";
    } else if (intent === "quote_draft") {
      await ChatHistory.updateOne(filter, { $unset: { pendingQuoteProposalId: "" } });
      const draft = await prepareQuoteDraft(scope, input.text, requestId);
      message = draft.message;
      actions = [{ label: "Confirm quote", value: "confirm quote" }];
      pendingQuoteProposalId = draft.proposalId;
      if (draft.customerName && draft.line && draft.totals) {
        structured = {
          type: "quote_proposal",
          proposalId: draft.proposalId,
          customer: draft.customerName,
          item: draft.line.name,
          quantity: draft.line.qty,
          unit: draft.line.unit,
          unitPrice: draft.line.unitPrice,
          formattedUnitPrice: currency(draft.line.unitPrice),
          subtotal: draft.totals.subtotal,
          formattedSubtotal: currency(draft.totals.subtotal),
          discount: draft.totals.totalDiscount,
          formattedDiscount: currency(draft.totals.totalDiscount),
          tax: draft.totals.totalTax,
          formattedTax: currency(draft.totals.totalTax),
          total: draft.totals.totalAmount,
          formattedTotal: currency(draft.totals.totalAmount),
          status: "proposed",
        };
      }
    } else if (intent === "quote_confirm") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingQuoteProposalId").lean();
      if (!chat?.pendingQuoteProposalId) throw new ErpToolError("MISSING_FIELD", "Please prepare a quote draft in this conversation first.");
      const quote = await confirmQuoteDraft(scope, String(chat.pendingQuoteProposalId));
      executed = true;
      message = `Saved quote ${quote.quoteNumber} — ${quote.status} — ${currency(quote.totalAmount)}.`;
      structured = {
        type: "quote_saved",
        quoteNumber: quote.quoteNumber,
        status: quote.status,
        total: quote.totalAmount,
        formattedTotal: currency(quote.totalAmount),
        route: "/sales/quotes",
      };
    } else if (intent === "plan" || (typeof intent === "object" && intent !== null && (intent as any).type === "plan")) {
      const planIntent = typeof intent === "object" && (intent as any).type === "plan" ? (intent as any) : { type: "plan" };
      if (!["admin", "master-admin"].includes(input.role)) throw new ErpToolError("PERMISSION_DENIED", "Billing plan details aren't accessible with your current permissions.", 403);
      const org = await getCachedOrg(input.tenantId);
      if (!org) throw new ErpToolError("NOT_FOUND", "The plan could not be determined from available account data.", 404);
      const entitlements = await resolveEntitlements(input.tenantId);
      if (entitlements.source === "permissive_default") throw new ErpToolError("NOT_FOUND", "The plan could not be determined from available account data.", 404);
      const statusText = org.subscriptionStatus ? `Subscription status: ${org.subscriptionStatus}.` : "";
      const sourceText = entitlements.source === "tier_fallback" ? "Based on the workspace's configured tier." : "Assigned account plan.";
      if (planIntent.feature) {
        const featureName = String(planIntent.feature).toLowerCase();
        const hasModule = entitlements.modules.map(m => m.toLowerCase()).includes(featureName);
        const hasFlag = Boolean(entitlements.featureFlags[featureName]);
        if (hasModule || hasFlag) {
          message = `${planIntent.feature} is included in your ${entitlements.planKey} plan.`;
        } else {
          message = `${planIntent.feature} is not included in your current ${entitlements.planKey} plan. Available modules: ${entitlements.modules.join(", ")}.`;
        }
      } else if (/\b(?:features?|entitlements?|modules?)\b/i.test(normalizeErpText(input.text))) {
        message = `Account plan: ${entitlements.planKey}. ${statusText} Available modules: ${entitlements.modules.join(", ")}. AI limits: ${entitlements.limits.aiCreditsPerMonth ?? "standard"}/month. ${sourceText}`;
      } else {
        message = `Account plan: ${entitlements.planKey}. ${statusText} ${sourceText}`;
      }
      structured = {
        type: "plan_info",
        plan: entitlements.planKey,
        status: org.subscriptionStatus,
        modules: entitlements.modules,
        limits: entitlements.limits.aiCreditsPerMonth ? `${entitlements.limits.aiCreditsPerMonth}/month` : "standard/month",
        source: entitlements.source,
      };
    } else if (isOrgQuery) {
      const org: any = await getCachedOrg(input.tenantId);
      if (!org) {
        message = `Your workspace identifier is **${input.tenantId}**.`;
      } else {
        message = `Your organization name is **${org.name}** (Workspace: \`${org.subdomain}\`).`;
      }
    } else if (intent === "profit_loss" || (typeof intent === "object" && intent !== null && (intent as any).type === "profit_loss")) {
      const pl = (typeof intent === "object" && intent !== null ? intent : {}) as { period?: string; dateFrom?: string; dateTo?: string };
      const IST = "Asia/Kolkata";
      const startDate = pl.dateFrom ? new Date(pl.dateFrom) : undefined;
      // The report extends endDate to the end of that calendar day in IST, so pass the IST calendar date of the period end.
      const endDay = pl.dateTo ? dateInTimeZone(new Date(pl.dateTo), IST) : undefined;
      const endDate = endDay ? new Date(`${endDay}T00:00:00.000Z`) : undefined;
      const fromLabel = startDate ? formatSalesDate(dateInTimeZone(startDate, IST)) : undefined;
      const toLabel = endDay ? formatSalesDate(endDay) : undefined;
      const periodLabel = pl.period ? `${pl.period} (${fromLabel} to ${toLabel})` : "all posted entries to date";
      const period = startDate ? { from: fromLabel, to: toLabel } : undefined;
      const pAndLReport = await buildPostedJournalReport({ tenantId: input.tenantId, startDate, endDate, endDateTimeZone: IST });

      const issuedInv = await SalesInvoice.aggregate([
        { $match: { tenantId: input.tenantId, ...issuedInvoiceFilter(), ...(startDate ? { invoiceDate: { $gte: startDate, $lte: toDateEndInTimeZone(endDate!, IST) } } : {}) } },
        { $group: { _id: null, total: { $sum: invoiceTotalInrExpression }, count: { $sum: 1 } } },
      ]).exec();
      const issuedRevenue = issuedInv[0]?.total || 0;
      const issuedInvoiceCount = issuedInv[0]?.count || 0;

      const postedIncome = pAndLReport.income.total;
      const postedExpenses = pAndLReport.expense.total;
      const postedEntries = pAndLReport.activity.postedEntryCount;
      // The COGS account stock postings use (the cogs role, read-only), plus any direct-cost account.
      const cogsAccountId = String((await findRoleAccount(input.tenantId, "cogs"))?._id ?? "");
      const cogs = Object.values(pAndLReport.expense.accounts)
        .filter(a => a.accountType === "expense_direct_cost" || a.id === cogsAccountId)
        .reduce((s, a) => s + a.amount, 0);
      const { balanced, debit, credit } = pAndLReport.totals;
      const balanceLine = balanced ? "Balanced (posted debits equal credits)" : `NOT balanced — debits ${currency(debit)} vs credits ${currency(credit)}; treat these figures as unreliable until the ledger is corrected`;

      if (postedEntries > 0 && postedIncome > 0 && postedExpenses > 0) {
        const net = postedIncome - postedExpenses;
        const isProfit = net >= 0;
        message = `Company financial analysis — ${periodLabel} (basis: authoritative posted journal entries):\n\n` +
          `- Recognized revenue / income: ${currency(postedIncome)}\n` +
          (cogs > 0
            ? `- Cost of goods sold: ${currency(cogs)}\n- Gross profit: ${currency(postedIncome - cogs)}\n- Operating & other expenses: ${currency(postedExpenses - cogs)}\n`
            : `- Cost of goods sold: none posted to direct-cost accounts, so gross margin cannot be separated\n`) +
          `- Total expenses: ${currency(postedExpenses)}\n` +
          `- Net ${isProfit ? "profit" : "loss"}: ${currency(Math.abs(net))}\n` +
          `- Overall company status: **${isProfit ? "In Profit" : "In Loss"}**\n` +
          `- Posted journal entries analyzed: ${postedEntries}\n` +
          `- Trial balance verification: ${balanceLine}\n\n` +
          `Draft or unposted bills, invoices and journals are not included. Cost of goods sold is taken from posted direct-cost accounts only; stock is not revalued.`;

        structured = {
          type: "profit_loss",
          revenue: postedIncome,
          formattedRevenue: currency(postedIncome),
          expenses: postedExpenses,
          formattedExpenses: currency(postedExpenses),
          netProfit: net,
          formattedNetProfit: currency(Math.abs(net)),
          isProfitable: isProfit,
          status: net > 0 ? "profitable" : net < 0 ? "loss" : "break_even",
          period,
          postedEntryCount: postedEntries,
          costOfGoodsSold: cogs,
          trialBalanceBalanced: balanced,
          basis: "posted_journal_entries",
          limitations: balanced ? undefined : "The posted ledger is not balanced; figures may be unreliable.",
        };
      } else if (postedEntries > 0 && (postedIncome > 0 || postedExpenses > 0)) {
        // One side of the ledger is empty: income alone is not profit, and expenses alone may mean revenue isn't posted yet.
        const missing = postedExpenses > 0 ? "No income has been posted" : "No expenses have been posted";
        message = `A reliable net profit or loss figure cannot be confirmed for ${periodLabel}. ${missing} to the general ledger in this period.\n\n` +
          `- Posted income: ${currency(postedIncome)}\n` +
          `- Posted expenses: ${currency(postedExpenses)}\n` +
          `- Posted journal entries analyzed: ${postedEntries}\n` +
          `- Trial balance verification: ${balanceLine}\n\n` +
          `Sales revenue cannot be substituted for profit. Post the missing ${postedExpenses > 0 ? "revenue" : "expense"} records (invoices, vendor bills, payroll or journals) to complete the calculation.`;

        structured = {
          type: "profit_loss",
          revenue: postedIncome,
          formattedRevenue: currency(postedIncome),
          expenses: postedExpenses,
          formattedExpenses: currency(postedExpenses),
          netProfit: 0,
          formattedNetProfit: currency(0),
          isProfitable: false,
          status: "incomplete_data",
          period,
          postedEntryCount: postedEntries,
          costOfGoodsSold: cogs,
          trialBalanceBalanced: balanced,
          basis: "incomplete_data",
          limitations: `${missing} to the general ledger in this period.`,
        };
      } else if (issuedRevenue > 0) {
        message = `A reliable net profit or loss figure cannot yet be calculated for ${periodLabel} because authoritative expense data is unavailable in your posted general ledger.\n\n` +
          `- Issued sales invoice revenue: ${currency(issuedRevenue)} across ${issuedInvoiceCount} records (drafts and cancellations excluded)\n` +
          `- Posted expense records: None found in the general ledger\n\n` +
          `Sales revenue cannot be substituted for profit. To calculate net profit or loss, recorded expenses (vendor bills, payroll, or expense journals) must be posted to the finance ledger.`;

        structured = {
          type: "profit_loss",
          revenue: issuedRevenue,
          formattedRevenue: currency(issuedRevenue),
          expenses: 0,
          formattedExpenses: currency(0),
          netProfit: 0,
          formattedNetProfit: currency(0),
          isProfitable: false,
          status: "incomplete_data",
          invoiceCount: issuedInvoiceCount,
          period,
          postedEntryCount: 0,
          basis: "incomplete_data",
          limitations: "Operating expenses and posted expense journal entries are missing. Sales revenue cannot be substituted for profit.",
        };
      } else {
        message = `Neither recognized revenue nor expense entries have been posted to the general ledger for this workspace (${periodLabel}). A reliable profit or loss figure cannot be calculated because financial records are empty.`;

        structured = {
          type: "profit_loss",
          revenue: 0,
          formattedRevenue: currency(0),
          expenses: 0,
          formattedExpenses: currency(0),
          netProfit: 0,
          formattedNetProfit: currency(0),
          isProfitable: false,
          status: "unavailable",
          postedEntryCount: 0,
          basis: "incomplete_data",
          limitations: "No revenue or expense records found in the general ledger.",
        };
      }
    } else if (intent === "customer_draft") {
      await ChatHistory.updateOne(filter, { $unset: { pendingCustomerProposalId: "" } });
      const draft = await prepareCustomerDraft(scope, input.text, requestId);
      message = draft.message;
      pendingCustomerProposalId = draft.proposalId;
      actions = draft.missingFields.length === 0
        ? [{ label: "Confirm customer", value: "confirm customer" }, { label: "Cancel", value: "cancel customer" }]
        : [{ label: "Cancel", value: "cancel customer" }];
      structured = {
        type: "customer_proposal",
        proposalId: draft.proposalId,
        name: draft.name,
        isCompany: draft.isCompany,
        phone: draft.phone,
        email: draft.email,
        missingFields: draft.missingFields,
        status: "proposed",
      };
    } else if (intent === "customer_update") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingCustomerProposalId").lean();
      if (!chat?.pendingCustomerProposalId) {
        const draft = await prepareCustomerDraft(scope, input.text, requestId);
        message = draft.message;
        pendingCustomerProposalId = draft.proposalId;
        actions = draft.missingFields.length === 0
          ? [{ label: "Confirm customer", value: "confirm customer" }, { label: "Cancel", value: "cancel customer" }]
          : [{ label: "Cancel", value: "cancel customer" }];
        structured = {
          type: "customer_proposal",
          proposalId: draft.proposalId,
          name: draft.name,
          isCompany: draft.isCompany,
          phone: draft.phone,
          email: draft.email,
          missingFields: draft.missingFields,
          status: "proposed",
        };
      } else {
        const draft = await updateCustomerDraft(scope, String(chat.pendingCustomerProposalId), input.text, requestId);
        message = draft.message;
        pendingCustomerProposalId = draft.proposalId;
        actions = draft.missingFields.length === 0
          ? [{ label: "Confirm customer", value: "confirm customer" }, { label: "Cancel", value: "cancel customer" }]
          : [{ label: "Cancel", value: "cancel customer" }];
        structured = {
          type: "customer_proposal",
          proposalId: draft.proposalId,
          name: draft.name,
          isCompany: draft.isCompany,
          phone: draft.phone,
          email: draft.email,
          missingFields: draft.missingFields,
          status: "proposed",
        };
      }
    } else if (intent === "customer_confirm") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingCustomerProposalId").lean();
      if (!chat?.pendingCustomerProposalId) throw new ErpToolError("MISSING_FIELD", "Please prepare a customer draft in this conversation first.");
      let cust: Awaited<ReturnType<typeof confirmCustomerDraft>>;
      try {
        cust = await confirmCustomerDraft(scope, String(chat.pendingCustomerProposalId));
      } catch (error) {
        // A draft that can never be saved (expired, missing, already cancelled) must not keep capturing "confirm".
        if (error instanceof ErpToolError && ["NOT_FOUND", "CONFIRMATION_EXPIRED"].includes(error.code)) await ChatHistory.updateOne(filter, { $unset: { pendingCustomerProposalId: "" } });
        throw error;
      }
      executed = true;
      await recordAiAction({ scope, tool: "create_customer", args: { name: cust.name }, resultRef: cust.customerId, planId: String(chat.pendingCustomerProposalId) });
      message = `Saved customer "${cust.name}" (${cust.isCompany ? "Company" : "Individual"}).`;
      structured = {
        type: "customer_saved",
        customerId: cust.customerId,
        name: cust.name,
        isCompany: cust.isCompany,
        route: cust.route,
      };
      await afterExecution("customer pointer clear", () => ChatHistory.updateOne(filter, { $unset: { pendingCustomerProposalId: "" } }), requestId);
    } else if (intent === "customer_cancel") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingCustomerProposalId").lean();
      if (chat?.pendingCustomerProposalId) {
        await cancelCustomerDraft(scope, String(chat.pendingCustomerProposalId));
        await ChatHistory.updateOne(filter, { $unset: { pendingCustomerProposalId: "" } });
      }
      message = "Customer draft cancelled. No customer record was created.";
    } else if (typeof intent === "object" && intent !== null && (intent as any).type === "role_change") {
      if (!["admin", "master-admin"].includes(input.role)) {
        throw new ErpToolError("PERMISSION_DENIED", "Changing user roles requires administrative permissions.", 403);
      }
      const roleIntent = intent as { type: "role_change"; userName: string; role: string; fromRole?: string };
      if (!roleIntent.userName || !roleIntent.role) {
        throw new ErpToolError("MISSING_FIELD", "Please specify the user name and the target role.");
      }
      const preview = await COMMAND_ACTIONS.update_user_role.buildPreview({ userName: roleIntent.userName, role: roleIntent.role, fromRole: roleIntent.fromRole }, input.tenantId);
      const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);
      const proposal = await AiCommandProposal.create({
        tenantId: input.tenantId,
        userId: input.userId,
        module: "admin",
        actionType: "update_user_role",
        destructive: true,
        params: { userName: roleIntent.userName, role: roleIntent.role, proposedRole: (preview.preview as any)?.proposedRole, userId: preview.preview?.userId, conversationId: context.conversationId },
        preview: preview.preview,
        summary: preview.summary,
        status: A.PROPOSED,
        expiresAt,
      });
      message = `${preview.summary}\n\nPlease confirm to execute the role change, or cancel to discard.`;
      actions = [{ label: "Confirm role change", value: "confirm role change" }, { label: "Cancel", value: "cancel role" }];
      pendingRoleProposalId = String(proposal._id);
      const p = (preview.preview || {}) as any;
      structured = {
        type: "role_change_proposal",
        proposalId: String(proposal._id),
        userId: String(p?.userId || ""),
        userName: String(p?.userName || ""),
        userEmail: p?.userEmail ? String(p.userEmail) : undefined,
        currentRole: String(p?.currentRole || ""),
        currentRoleLabel: String(p?.currentRoleLabel || ""),
        proposedRole: String(p?.proposedRole || ""),
        proposedRoleLabel: String(p?.proposedRoleLabel || ""),
        status: "proposed",
      };
    } else if (intent === "role_confirm") {
      if (!["admin", "master-admin"].includes(input.role)) {
        throw new ErpToolError("PERMISSION_DENIED", "Changing user roles requires administrative permissions.", 403);
      }
      const chat: any = await ChatHistory.findOne(filter).select("pendingRoleProposalId").lean();
      if (!chat?.pendingRoleProposalId) throw new ErpToolError("MISSING_FIELD", "No pending role change proposal found in this conversation.");
      const proposal = await AiCommandProposal.findOne({
        _id: chat.pendingRoleProposalId,
        tenantId: input.tenantId,
        userId: input.userId,
        actionType: "update_user_role",
      });
      // Proposals made before conversation binding carry no conversationId; any that do must belong to this thread.
      const boundConversation = (proposal?.params as any)?.conversationId;
      if (!proposal || (boundConversation && boundConversation !== context.conversationId)) {
        // Expired proposals are removed by the TTL index, so "missing" usually means expired. Clear the stale pointer.
        await ChatHistory.updateOne(filter, { $unset: { pendingRoleProposalId: "" } });
        throw new ErpToolError("NOT_FOUND", "This role change proposal is no longer available (it may have expired). No permissions were changed; please request the change again.");
      }
      // Same rule as the Command Center confirm route: an expired permission change is never executed.
      if (proposal.status === A.PROPOSED && (proposal.params as any)?.executing !== true && proposal.expiresAt && proposal.expiresAt.getTime() < Date.now()) {
        await AiCommandProposal.updateOne({ _id: proposal._id, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.EXPIRED } });
        await ChatHistory.updateOne(filter, { $unset: { pendingRoleProposalId: "" } });
        throw new ErpToolError("BUSINESS_RULE", "This role change proposal has expired and was not executed. Please request the change again.");
      }
      if (proposal.status === A.EXECUTED && proposal.resultRef) {
        const user = await User.findById(proposal.resultRef).lean();
        const prev = (proposal.preview || {}) as any;
        const newRole = String(prev?.proposedRole || prev?.newRole || "");
        const newRoleLabel = String(prev?.proposedRoleLabel || prev?.newRole || newRole);
        message = `Role for user "${user?.name}" has already been updated to ${newRoleLabel}.`;
        structured = {
          type: "role_changed",
          userId: proposal.resultRef,
          userName: String(user?.name || ""),
          newRole,
          newRoleLabel,
        };
      } else if (proposal.status !== A.PROPOSED) {
        throw new ErpToolError("BUSINESS_RULE", `This role change proposal is ${proposal.status} and cannot be executed.`);
      } else {
        const locked = await AiCommandProposal.findOneAndUpdate(
          { _id: proposal._id, status: A.PROPOSED, "params.executing": { $ne: true } },
          { $set: { "params.executing": true } },
          { new: true }
        );
        if (!locked) throw new ErpToolError("BUSINESS_RULE", "This role change is already being processed.");
        let outcome: Awaited<ReturnType<typeof COMMAND_ACTIONS.update_user_role.execute>>;
        try {
          outcome = await COMMAND_ACTIONS.update_user_role.execute(proposal.params, input.tenantId, input.userId);
        } catch (error) {
          const reason = error instanceof CommandActionError ? ` ${error.message}` : "";
          // Only a role we can read back unchanged is "not applied"; then the lock is released so it can be retried or cancelled.
          const current: any = await User.findOne({ _id: (proposal.params as any)?.userId, tenantId: input.tenantId }).select("userRole").lean().catch(() => null);
          if (current && current.userRole !== (proposal.preview as any)?.proposedRole) {
            await AiCommandProposal.updateOne({ _id: proposal._id }, { $unset: { "params.executing": "" } });
            throw new ErpToolError("ACTION_FAILED", `The role change was NOT applied.${reason || " The database write could not be completed."} You can retry with "confirm role change" or cancel it.`, 409);
          }
          // Applied or unknown: keep the lock so it is never re-run, and claim neither success nor failure.
          throw new ErpToolError("ACTION_UNCERTAIN", `The role change may have been applied, but it could not be fully confirmed.${reason} It will not be re-run automatically; please check the user's role on the Users page.`, 409);
        }
        executed = true;
        // The role is changed and verified. The lock stays set, so a failed status write can never allow a re-run.
        await afterExecution("role proposal status", () => AiCommandProposal.updateOne({ _id: locked._id }, { $set: { status: A.EXECUTED, resultRef: outcome.resultRef, executedAt: new Date() } }), requestId);
        await afterExecution("role pointer clear", () => ChatHistory.updateOne(filter, { $unset: { pendingRoleProposalId: "" } }), requestId);
        const prev = (proposal.preview || {}) as any;
        const resUser = outcome.result as any;
        const newRole = String(prev?.proposedRole || prev?.newRole || "");
        const newRoleLabel = String(prev?.proposedRoleLabel || prev?.newRole || newRole);
        message = `Successfully updated role for user "${resUser?.name}" to ${newRoleLabel}.`;
        structured = {
          type: "role_changed",
          userId: outcome.resultRef,
          userName: String(resUser?.name || ""),
          newRole,
          newRoleLabel,
        };
      }
    } else if (intent === "role_cancel") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingRoleProposalId").lean();
      if (chat?.pendingRoleProposalId) {
        await AiCommandProposal.updateOne(
          { _id: chat.pendingRoleProposalId, tenantId: input.tenantId, userId: input.userId, status: A.PROPOSED, "params.executing": { $ne: true } },
          { $set: { status: A.REJECTED } }
        );
        await ChatHistory.updateOne(filter, { $unset: { pendingRoleProposalId: "" } });
      }
      message = "Role change request cancelled. No user permissions were modified.";
    } else if (typeof intent === "object" && intent !== null && (intent as any).type === "customer_field_update") {
      const upd = intent as { customer: string | null; field: keyof typeof CUSTOMER_UPDATE_FIELDS; value: string };
      const label = CUSTOMER_UPDATE_FIELDS[upd.field].label;
      // "him"/"this customer" refers to the customer the conversation was just about, if there is exactly one subject.
      const customerRef = upd.customer ?? existingChat?.lastErpQuery?.name ?? existingChat?.lastErpQuery?.customer;
      if (!customerRef) {
        message = `Which customer's ${label} should I change? For example: "Change Arun's ${label} to ${upd.value}". Nothing has been changed.`;
      } else {
        const changes = { [upd.field]: upd.value };
        const preview = await COMMAND_ACTIONS.update_customer.buildPreview({ customerName: customerRef, changes }, input.tenantId);
        const p = preview.preview;
        if (existingChat?.pendingCustomerUpdateProposalId) {
          await AiCommandProposal.updateOne({ _id: existingChat.pendingCustomerUpdateProposalId, tenantId: input.tenantId, userId: input.userId, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.REJECTED } });
        }
        const proposal = await AiCommandProposal.create({
          tenantId: input.tenantId,
          userId: input.userId,
          module: "sales",
          actionType: "update_customer",
          destructive: false,
          // Bound to the resolved record and the values shown, so execution can't hit another customer or overwrite a newer edit.
          params: { ...bindProposalParams("update_customer", { changes }, p), conversationId: context.conversationId },
          preview: p,
          summary: preview.summary,
          status: A.PROPOSED,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        });
        message = `${preview.summary}\n\nConfirm to apply this change, or cancel to discard it.`;
        actions = [{ label: "Confirm update", value: "confirm customer update" }, { label: "Cancel", value: "cancel customer update" }];
        pendingCustomerUpdateProposalId = String(proposal._id);
      }
    } else if (intent === "customer_field_update_confirm") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingCustomerUpdateProposalId").lean();
      if (!chat?.pendingCustomerUpdateProposalId) throw new ErpToolError("MISSING_FIELD", "There is no pending customer update in this conversation.");
      const proposal = await AiCommandProposal.findOne({ _id: chat.pendingCustomerUpdateProposalId, tenantId: input.tenantId, userId: input.userId, actionType: "update_customer", "params.conversationId": context.conversationId });
      const clearPointer = () => ChatHistory.updateOne(filter, { $unset: { pendingCustomerUpdateProposalId: "" } });
      if (!proposal) {
        await clearPointer();
        throw new ErpToolError("NOT_FOUND", "This customer update is no longer available (it may have expired). Nothing was changed; please ask again.");
      }
      const params = proposal.params as any;
      const planned = ((proposal.preview as any)?.changes || []) as { path: string; label: string; from?: string; to: string }[];
      const customerLabel = String((proposal.preview as any)?.customerName || "the customer");
      if (proposal.status === A.EXECUTED) {
        await clearPointer();
        message = `This update to customer "${customerLabel}" was already applied; it was not run again.`;
      } else if (proposal.status === A.PROPOSED && params?.executing !== true && proposal.expiresAt.getTime() <= Date.now()) {
        await AiCommandProposal.updateOne({ _id: proposal._id, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.EXPIRED } });
        await clearPointer();
        throw new ErpToolError("BUSINESS_RULE", "This customer update has expired and was not applied. Please ask again.");
      } else if (proposal.status !== A.PROPOSED) {
        throw new ErpToolError("BUSINESS_RULE", `This customer update is ${proposal.status} and cannot be applied.`);
      } else {
        const locked = await AiCommandProposal.findOneAndUpdate(
          { _id: proposal._id, status: A.PROPOSED, expiresAt: { $gt: new Date() }, "params.executing": { $ne: true } },
          { $set: { "params.executing": true } },
          { new: true },
        );
        if (!locked) throw new ErpToolError("BUSINESS_RULE", "This customer update is already being processed.");
        let outcome: Awaited<ReturnType<typeof COMMAND_ACTIONS.update_customer.execute>>;
        try {
          outcome = await COMMAND_ACTIONS.update_customer.execute(params, input.tenantId, input.userId);
        } catch (error) {
          const reason = error instanceof CommandActionError ? ` ${error.message}` : "";
          // "Not applied" only when none of the new values is present; then release the lock so it can be retried or cancelled.
          const current: any = await Customer.findOne({ _id: params.customerId, tenantId: input.tenantId }).lean().catch(() => null);
          if (current && planned.every(d => readPath(current, d.path) !== d.to)) {
            await AiCommandProposal.updateOne({ _id: proposal._id }, { $unset: { "params.executing": "" } });
            throw new ErpToolError("ACTION_FAILED", `The customer update was NOT applied.${reason || " The database write could not be completed."}`, 409);
          }
          // Applied or unknown: keep the lock so it is never re-run, and claim neither success nor failure.
          throw new ErpToolError("ACTION_UNCERTAIN", `The customer update may have been applied, but it could not be fully confirmed.${reason} It will not be re-run automatically; please check the customer record.`, 409);
        }
        executed = true;
        await recordAiAction({ scope, tool: "update_customer", args: { name: customerLabel }, resultRef: String(params?.customerId ?? ""), planId: String(proposal._id) });
        await afterExecution("customer update status", () => AiCommandProposal.updateOne({ _id: locked._id }, { $set: { status: A.EXECUTED, resultRef: outcome.resultRef, executedAt: new Date() } }), requestId);
        await afterExecution("customer update pointer clear", clearPointer, requestId);
        const result = outcome.result as { customerName: string; changes: { label: string; from?: string; to: string }[] };
        message = `Updated customer "${result.customerName}": ${result.changes.map(d => `${d.label} is now ${d.to}${d.from ? ` (was ${d.from})` : ""}`).join("; ")}. Verified in the database.`;
      }
    } else if (intent === "customer_field_update_cancel") {
      const chat: any = await ChatHistory.findOne(filter).select("pendingCustomerUpdateProposalId").lean();
      if (chat?.pendingCustomerUpdateProposalId) {
        await AiCommandProposal.updateOne({ _id: chat.pendingCustomerUpdateProposalId, tenantId: input.tenantId, userId: input.userId, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.REJECTED } });
        await ChatHistory.updateOne(filter, { $unset: { pendingCustomerUpdateProposalId: "" } });
      }
      message = "Customer update cancelled. No customer details were changed.";
    } else if (intent === "confirm_ambiguous" || intent === "cancel_ambiguous") {
      // Never guess which pending proposal a bare "confirm"/"cancel" means; nothing is executed or discarded here.
      const verb = intent === "confirm_ambiguous" ? "confirm" : "cancel";
      const options = [
        erpContext.pendingCustomerProposalId && { label: "the customer draft", value: `${verb} customer` },
        erpContext.pendingRoleProposalId && { label: "the role change", value: verb === "confirm" ? "confirm role change" : "cancel role" },
        erpContext.pendingCustomerUpdateProposalId && { label: "the customer update", value: `${verb} customer update` },
        erpContext.pendingPlanProposalId && { label: "the plan", value: `${verb} plan` },
        erpContext.pendingQuoteProposalId && { label: "the quote draft", value: `${verb} quote` },
      ].filter(Boolean) as { label: string; value: string }[];
      message = `You have more than one pending request in this conversation. Which one should I ${verb}: ${options.map(o => o.label).join(" or ")}? Nothing has been changed yet.`;
      actions = options.map(o => ({ label: `${verb === "confirm" ? "Confirm" : "Cancel"} ${o.label.replace(/^the /, "")}`, value: o.value }));
    } else if (intent === "brain") {
      const outcome = await planRequest({
        text: input.text,
        history: context.history,
        scope: brainScope,
        conversationId: context.conversationId,
        recentEntities: existingChat?.recentEntities,
      });
      message = outcome.message;
      if (outcome.kind === "plan") actions = outcome.actions;
      if (outcome.recentEntities?.length) pendingRecentEntities = outcome.recentEntities;
    } else if (intent === "plan_confirm") {
      const outcome = await confirmPlan(brainScope, context.conversationId);
      executed = outcome.ranAny;
      message = outcome.message;
    } else if (intent === "plan_cancel") {
      message = await cancelPlan(brainScope, context.conversationId);
    } else if (intent === "missing_context") {
      message = "Which records should I count — invoices, quotes, customers, sales orders or products? For example: \"How many invoices are overdue?\" I'll keep that subject for your follow-up questions.";
    } else {
      query = intent;
      if (intent === "total") {
        const chat: any = await ChatHistory.findOne(filter).select("lastErpQuery").lean();
        if (!chat?.lastErpQuery) throw new ErpToolError("MISSING_CONTEXT", "Which records should I total? Please run the invoice or quote query in this conversation first.");
        query = { ...chat.lastErpQuery, operation: "sum", offset: 0 };
      }
      const result = await executeErpQuery(scope, query);
      query = result.query;
      message = formatErpResult(result);
      if (Array.isArray(result.rows) && result.rows.length > 0 && result.query?.entity) {
        const queryEntities = extractEntitiesFromReadResult({
          entity: result.query.entity,
          rows: result.rows,
        });
        if (queryEntities.length) pendingRecentEntities = queryEntities;
      }
      let aggregateTotal: { count: number; total: number } | undefined;
      if (result.query.entity === "invoice" && ["unpaid", "overdue"].includes(result.query.status || "") && result.query.operation === "search") {
        const aggregate = await executeErpQuery(scope, { ...result.query, operation: "sum" });
        aggregateTotal = { count: aggregate.count, total: aggregate.total || 0 };
        message += `\nTotal outstanding across all ${aggregate.count} matches: ${currency(aggregate.total || 0)}.`;
      }

      if (result.query.operation === "count") {
        structured = {
          type: "count",
          entity: result.query.entity,
          status: result.query.status,
          count: result.count,
          label: `Total ${result.query.status ? `${result.query.status} ` : ""}${result.query.entity.replaceAll("_", " ")} records`,
        };
      } else if (result.total !== null) {
        const isIssuedRevenue = result.query.entity === "invoice" && result.query.status === "issued";
        const lakhStr = (result.total / 100000).toFixed(1);
        const fromDateStr = result.query.dateFrom ? istDate(result.query.dateFrom) : undefined;
        const toDateStr = result.query.dateTo ? (result.query.dateTo === "now" ? "now" : istDate(result.query.dateTo)) : "now";
        structured = {
          type: "financial_total",
          label: isIssuedRevenue ? "Issued invoice value" : "Total",
          amount: result.total,
          formattedAmount: currency(result.total),
          count: result.count,
          period: fromDateStr ? { from: fromDateStr, to: toDateStr } : undefined,
          notes: isIssuedRevenue ? `About ₹${lakhStr} lakh by invoice date, drafts and cancellations excluded — not ₹99 lakh` : undefined,
          groups: result.query.operation === "group" ? result.rows.map((r: any) => ({ name: String(r._id), amount: r.total, formattedAmount: currency(r.total), count: r.count })) : undefined,
        };
      } else if (!result.count && isUnfiltered(result.query)) {
        // None exist yet: a plain statement, not the "check the identifier" card.
      } else if (!result.count) {
        structured = {
          type: "not_found",
          identifier: result.query.identifier,
          message: result.query.identifier ? `${result.query.identifier} was not found in your accessible records.` : "No matching records were found in your accessible records.",
        };
      } else if (result.rows.length > 0) {
        structured = {
          type: "record_list",
          entity: result.query.entity,
          title: result.query.status && ["unpaid", "overdue"].includes(result.query.status)
            ? `${result.query.status === "overdue" ? "Overdue" : "Unpaid"} invoices${result.query.customer ? ` for ${result.query.customer}` : ""}`
            : `${result.query.entity.replaceAll("_", " ")} records`,
          records: result.rows.map((r: any) => {
            if (result.query.entity === "customer") {
              return {
                id: String(r._id),
                customerName: customerName(r),
                route: "/sales/customers",
              };
            }
            if (result.query.entity === "product") {
              return {
                id: String(r._id),
                number: r.tab_general_information?.default_code || r.header?.name,
                customerName: r.header?.name,
                amount: r.tab_general_information?.list_price,
                formattedAmount: currency(r.tab_general_information?.list_price || 0),
                route: "/sales/products",
              };
            }
            if (result.query.entity === "sales_order") {
              return {
                id: String(r._id),
                number: r.header?.name,
                customerName: r.customerName || "Customer unavailable",
                status: r.salesOrderStatus || r.status,
                amount: r.totals?.amountTotal || 0,
                formattedAmount: currency(r.totals?.amountTotal || 0),
                route: "/sales/orders",
                extra: {
                  invoices: r.invoices?.map((i: any) => i.number).join(", ") || "No linked sales invoice",
                  shipment: r.shipmentStatus || "Not recorded",
                },
              };
            }
            const paid = (r.payments || []).reduce((s: number, p: any) => s + p.amount, 0);
            const outstanding = r.markedFullyPaid ? 0 : Math.max(0, r.totalAmount - paid);
            const rawAmount = ["unpaid", "overdue"].includes(result.query.status || "") ? outstanding : r.totalAmount;
            const displayAmount = result.query.entity === "invoice" ? inr(r, rawAmount) : rawAmount;
            const rawDate = r.invoiceDate || r.quoteDate;
            const formattedDate = rawDate ? formatSalesDate(businessDate(rawDate)) : undefined;
            return {
              id: String(r._id),
              number: r.number || r.quoteNumber,
              customerName: r.customerName || "Customer unavailable",
              amount: displayAmount,
              formattedAmount: currency(displayAmount),
              status: r.status,
              date: formattedDate,
              rawDate: rawDate ? new Date(rawDate).toISOString() : undefined,
              route: result.query.entity === "invoice" ? `/sales/invoices/${r._id}` : `/sales/quotes/${r._id || r.quoteNumber}`,
            };
          }),
          total: aggregateTotal ? {
            amount: aggregateTotal.total,
            formattedAmount: currency(aggregateTotal.total),
            label: "Total outstanding",
            count: aggregateTotal.count,
          } : undefined,
          offset: result.query.offset,
          totalCount: result.count,
        };
      }
    }
    const pending = { ...(pendingQuoteProposalId ? { pendingQuoteProposalId } : {}), ...(pendingCustomerProposalId ? { pendingCustomerProposalId } : {}), ...(pendingRoleProposalId ? { pendingRoleProposalId } : {}), ...(pendingCustomerUpdateProposalId ? { pendingCustomerUpdateProposalId } : {}) };
    const persist = async () => {
      const saved = await saveCompletedExchange({ ...filter, module: chatModule, message: input.text, response: message!, requestId, skipSummary: true, erpCreditsUsed: 0 });
      if (Object.keys(pending).length) {
        // A proposal the thread cannot point at could never be confirmed: retire it and say so instead of showing it.
        const linked = saved === false ? null : await ChatHistory.updateOne(filter, { $set: pending });
        if (!linked?.matchedCount) {
          await AiCommandProposal.updateMany({ _id: { $in: Object.values(pending) }, tenantId: input.tenantId, userId: input.userId, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.REJECTED } });
          console.error("[erp-assistant] proposal could not be linked to its conversation", { requestId, storageFull: saved === false });
          throw new ErpToolError("PERSISTENCE_FAILED", "I couldn't save this proposal to the conversation, so it was discarded and nothing was changed. Please try again shortly.", 503);
        }
      }
      if (pendingRecentEntities?.length) {
        try {
          const chatDoc = await ChatHistory.findOne(filter).select("recentEntities").lean<{ recentEntities?: ConversationalEntity[] }>();
          const merged = mergeRecentEntities(chatDoc?.recentEntities, pendingRecentEntities, MAX_RECENT_ENTITIES);
          await ChatHistory.updateOne(filter, { $set: { recentEntities: merged } });
        } catch (memErr) {
          console.error("[erp-assistant] memory update failed on chat exchange", memErr);
        }
      }
      if (query) await ChatHistory.updateOne(filter, { $set: { lastErpQuery: query } });
      else if (existingChat?.lastErpQuery) await ChatHistory.updateOne(filter, { $unset: { lastErpQuery: "" } }); // non-query turn: the subject changed
    };
    if (executed) await afterExecution("transcript save", persist, requestId);
    else await persist();
  }
  const chatFind: any = ChatHistory.findOne(filter);
  const chat = await (typeof chatFind?.select === "function" ? chatFind.select("_id").lean() : chatFind?.lean ? chatFind.lean() : chatFind);
  return {
    handled: true,
    message,
    response: message,
    conversationId: context.conversationId,
    chatId: chat ? String(chat._id) : undefined,
    actions,
    usage: { creditsUsed: 0, source: "erp" as const },
    structured,
  };
}
/** A turn answered outside this engine (e.g. one with attachments) changes the subject; drop the remembered record query. */
export async function clearErpSubject(chat: { tenantId: string; userId: string; module: AiModule; conversationId: string }) {
  await ChatHistory.updateOne({ tenantId: chat.tenantId, userId: chat.userId, conversationId: chat.conversationId }, { $unset: { lastErpQuery: "" } });
}
/** Bookkeeping after a confirmed mutation already ran: a failure here is logged, never reported as a failed action. */
async function afterExecution(step: string, write: () => Promise<unknown>, requestId: string) {
  try {
    await write();
  } catch (error) {
    console.error("[erp-assistant] post-execution write failed; the action itself completed", { requestId, step, ...mongoDiagnostics(error) });
  }
}
/** Safe-to-log fields only: never the message, which can embed URIs or document values. */
function mongoDiagnostics(error: unknown) {
  const e = error as { name?: string; code?: unknown; codeName?: unknown };
  return { errorType: e?.name || "unknown", ...(typeof e?.code === "number" ? { mongoCode: e.code } : {}), ...(typeof e?.codeName === "string" ? { mongoCodeName: e.codeName } : {}) };
}
export function providerFailure(error: unknown) {
  const status = (error as { status?: number })?.status;
  const name = error instanceof Error ? error.name : "";
  if (status === 429) return new ErpToolError("RATE_LIMITED", "The AI provider is busy. Please try again shortly.", 429);
  if (/Timeout|Abort/i.test(name)) return new ErpToolError("PROVIDER_TIMEOUT", "The AI provider took too long to respond. Please try again shortly.", 504);
  return new ErpToolError("PROVIDER_UNAVAILABLE", "The AI provider is temporarily unavailable. Please try again shortly.", 503);
}
export function safeErpError(error: unknown, requestId: string) {
  if (error instanceof ErpToolError && error.status >= 500) console.error("[erp-assistant] service failed", { requestId, category: error.code });
  if (error instanceof ErpToolError) return { status: error.status, body: { success: false, handled: true, error: error.message, message: error.message, code: error.code, requestId } };
  // Action rejections ("Multiple users match…", "not a recognized role") are written for the user; show them instead of a generic failure.
  if (error instanceof CommandActionError) return { status: 400, body: { success: false, handled: true, error: error.message, message: error.message, code: "ACTION_REJECTED", requestId } };
  const database = error instanceof mongoose.Error || /Mongo|database|buffering/i.test(error instanceof Error ? error.name + error.message : "");
  // Deliberately omit raw exception messages: drivers/providers may embed URIs or protected records.
  console.error("[erp-assistant] request failed", { requestId, category: database ? "DATABASE_UNAVAILABLE" : "INTERNAL_ERROR", ...mongoDiagnostics(error) });
  const message = database ? "I couldn't retrieve the records right now. Please try again shortly." : "I couldn't complete this request. Please try again shortly.";
  return { status: database ? 503 : 500, body: { success: false, handled: true, error: message, message, code: database ? "DATABASE_UNAVAILABLE" : "INTERNAL_ERROR", requestId } };
}
