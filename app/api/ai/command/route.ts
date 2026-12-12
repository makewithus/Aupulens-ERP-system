import { requireCommandAccess } from "@/lib/ai/commandAccess";
import { safeErpError } from "@/lib/ai/erpAssistant";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { resolveTenantAiSettings, callClaudeForTenant } from "@/lib/ai/tenantAi";
import { AI_MAX_TOKENS } from "@/lib/ai/featureLimits";
import { runCombinedSearch } from "@/lib/search/universalSearch";
import { COMMAND_ACTIONS, COMMAND_ACTION_TYPES, CommandActionError, isCommandAction, bindProposalParams, resolveActionParams } from "@/lib/ai/commandActions";
import { resolveNavDestination, topNavSuggestions } from "@/lib/ai/navRoutes";
import { brainHandlesExclusion, excludedOperation } from "@/lib/ai/erpIntent";
import { isBrainEnabled } from "@/lib/ai/brain/catalogue";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import CrmLead from "@/models/crm/Lead";
import CrmOpportunity from "@/models/crm/Opportunity";
import { calculateForecast } from "@/lib/crm/forecast";
import { resolveWorkflowIntentCheap, unmatchedResponse } from "@/lib/aiRuntime/nl/resolveIntent";
import { handleWorkflowIntent } from "@/lib/aiRuntime/nl/workflowChatHandler";
import { listWorkflows } from "@/lib/aiRuntime/runtime/registry";
import { bootstrapAiRuntime } from "@/lib/aiRuntime/bootstrap";
import { isDemoMode } from "@/lib/demo/config";
import { buildDemoCommandResponse } from "@/lib/demo/cannedAi";

/**
 * AI Command Center dispatcher.
 *
 * AI-NL (docs/ai/BRIEF-08b-FINAL.md Part B) widens this from seven hard-coded accounting actions
 * to the 30 registered AI runtime workflows — same proposal record (`AiCommandProposal`), same
 * confirm gate, same TTL, no second chat. **Resolution is layered, cheapest first**: a curated
 * keyword table (`lib/aiRuntime/nl/resolveIntent.ts`) is tried BEFORE any LLM call; only an
 * utterance it can't match falls through to the LLM classification below, whose own prompt is
 * extended with a `"workflow"` intent constrained to the real registry (`listWorkflows()`) —
 * never a workflow id the model invented. **If this whole layer were deleted, all 30 workflows
 * keep running on their triggers and schedules** — nothing here is imported by
 * `lib/aiRuntime/runtime/**`, `lib/aiRuntime/bootstrap.ts`, or any cron route (asserted directly,
 * `tests/ai/aiRuntime/aiNl.test.ts`).
 *
 * One LLM call classifies the natural-language command into an intent, then we
 * dispatch to a REAL implementation for each:
 *   - navigate      → return a target URL.
 *   - search        → runUniversalSearch (the same cross-module, role-scoped
 *                     query as the header search box).
 *   - explain_report→ pull a compact live metrics snapshot and have the model
 *                     explain it in plain language (grounded in real numbers).
 *   - action        → resolve the target, build a preview, and store an
 *                     AiCommandProposal. NEVER executes here — the mutation only
 *                     happens after an explicit human confirm click via
 *                     /api/ai/command/actions/[id]/confirm.
 *   - workflow      → AI-NL: resolve to a registered AI-XX workflow and run it (OBSERVE) or
 *                     preview + propose it (above OBSERVE) through the exact same executor and
 *                     autonomy gate an event trigger uses.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    const tenantId = (session?.user as any)?.tenantId as string | undefined;
    if (!session || !tenantId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const role = ((session.user as any).role || "").toLowerCase();
    const userId = String((session.user as any).id ?? "");

    const { command, context } = await req.json();
    if (!command) return NextResponse.json({ error: "No command provided" }, { status: 400 });

    if (isDemoMode()) {
      return NextResponse.json(buildDemoCommandResponse(String(command)));
    }

    // Owner-excluded operations (role changes, approvals, postings) are refused by rule, before any workflow or model call.
    const excluded = excludedOperation(String(command));
    // B05, B15: with the Brain on, "unknown" sends this to the role's assistant, where the confirmed flow runs.
    if (excluded && brainHandlesExclusion(excluded.operation, String(command)) && (await isBrainEnabled(tenantId))) return NextResponse.json({ action: "unknown" });
    if (excluded) return NextResponse.json({ action: "refused", message: excluded.message });

    // Layer 1/2 — cheap, deterministic, no LLM call (docs/ai/BRIEF-08b-FINAL.md B.1).
    bootstrapAiRuntime();
    const cheapMatch = resolveWorkflowIntentCheap(command);
    if (cheapMatch) {
      if (cheapMatch.alternatives.length > 0) {
        return NextResponse.json({
          action: "clarify",
          message: `Did you mean ${cheapMatch.workflowId}, or one of: ${cheapMatch.alternatives.join(", ")}? Please say which.`,
          resolvedBy: cheapMatch.resolvedBy,
        });
      }
      const result = await handleWorkflowIntent(tenantId, userId, cheapMatch.workflowId, cheapMatch.eventKey, cheapMatch.parameters);
      return NextResponse.json({ ...result, resolvedBy: cheapMatch.resolvedBy });
    }

    const registeredWorkflowIds = listWorkflows().map((w) => w.id);

    const prompt = `You are the command dispatcher for Aupulens ERP. Classify the user's command into ONE intent and extract its parameters.

User command: "${command}"
Current page: "${context?.pathname ?? "unknown"}"

Intents:
- "navigate": user wants to OPEN / GO TO a page. Provide "destination" = the page in plain words (e.g. "leads", "customers", "invoices", "profit and loss", "employees"). Do NOT invent or guess a URL path — just the destination words.
- "search": user wants to FIND, VIEW, or LIST records (e.g. "show me all invoices from last month"). Provide "searchTerm" (the thing to find).
- "explain_report": user wants an EXPLANATION of a report/metric/trend (e.g. "why are sales down"). Provide "reportType" (one of: "pipeline", "leads", "sales").
- "action": user wants to CREATE, CHANGE, or DELETE data. Provide "actionType" (one of: ${COMMAND_ACTION_TYPES.join(", ")}) and "actionParams". Examples:
    • create_task → {"title":"...","dueInDays":3}
    • update_lead_status → {"leadName":"...","status":"Qualified"}
    • create_lead → {"lead_name":"...","company_name":"...","email":"...","phone":"...","source":"Referral"}
    • create_customer → {"name":"...","is_company":true,"email":"...","phone":"...","gstin":"...","currency":"INR"}
    • update_customer → {"customerName":"...","changes":{"email":"..."}}  (changes may only contain email, phone, mobile, gstin, pan)
    • create_employee → {"firstName":"...","lastName":"...","email":"...","phone":"...","designation":"...","employmentType":"full-time"}
    • create_ledger → {"name":"...","type":"expense|income|asset|liability|equity|bank|cash|receivable|payable"}
    • delete_ledger → {"name":"..."}
    • create_invoice → {"customerName":"...","lineItems":[{"name":"...","qty":1,"unitPrice":1000,"taxRate":18,"hsn":"..."}],"notes":"...","reference":"..."}
    • create_journal_entry → {"narration":"...","journalType":"general|sale|purchase|cash|bank","lines":[{"account":"<ledger name>","debit":5000,"credit":0,"label":"..."},{"account":"<ledger name>","debit":0,"credit":5000}]}  (debits MUST equal credits; each line is debit XOR credit)
  Extract every detail the user gives (names, emails, phones, amounts, GSTIN, quantities, tax rates) into actionParams. Do NOT invent values the user did not state. For journal entries, infer the correct debit/credit sides so the entry balances, using ledger names as the user refers to them.
- "batch": user wants MULTIPLE actions in one request (e.g. "create a customer AND an invoice for them", "add a lead and a follow-up task and a ledger"). Provide "actions": an ARRAY of {"actionType":"...","actionParams":{...}} using the SAME actionTypes/params as "action" above, ordered so that anything others depend on is created FIRST (e.g. create the customer before the invoice that references it).
- "workflow": user wants the AI OPERATING LAYER to DO or EXPLAIN something it already owns — reconcile an account, explain a margin/variance, prepare accruals, check close readiness, find duplicate bills/payments, chase collections, forecast cash, show supporting evidence for a number, or explain why the system did something. Provide "workflowId" — ONE of exactly these registered ids, never another: ${registeredWorkflowIds.join(", ")}. Pick the closest real match; if truly nothing fits, use "unknown" instead.
- "unknown": if none apply.

Return ONLY JSON (no markdown):
{"intent":"...","destination":"...","searchTerm":"...","reportType":"...","actionType":"...","actionParams":{...},"actions":[{"actionType":"...","actionParams":{...}}],"workflowId":"...","message":"short friendly message"}`;

    const { tier, aiSettings } = await resolveTenantAiSettings(tenantId);
    const result = await callClaudeForTenant(tenantId, tier, aiSettings, prompt, { language: { rawText: command, replyInUserLanguage: false, showInterpretation: false }, maxTokens: AI_MAX_TOKENS.intent });

    // strictNullChecks is off in this project — narrow on "text" in result.
    if (!("text" in result)) {
      return NextResponse.json({ error: result.error, code: result.code, action: "unknown" }, { status: 403 });
    }

    let parsed: any;
    try {
      parsed = JSON.parse(result.text.replace(/^```json\n?/, "").replace(/\n?```$/, "").trim());
    } catch {
      return NextResponse.json({ action: "unknown", message: "I didn't quite understand that command." });
    }

    let response: NextResponse;
    switch (parsed.intent) {
      case "navigate": {
        // Resolve against REAL app routes — never trust an AI-guessed URL (that
        // caused 404s like /admin/leads). Fall back to the raw command so
        // "go to leads" resolves even if the model omits "destination".
        const dest = resolveNavDestination(parsed.destination || parsed.url || parsed.searchTerm || command);
        if (dest) {
          response = NextResponse.json({ action: "navigate", url: dest.href, message: `Opening ${dest.title}…` });
          break;
        }
        // No confident match → offer a search instead of navigating somewhere wrong.
        const { results } = await runCombinedSearch(tenantId, role, parsed.searchTerm || command, { semantic: true });
        if (results.length) {
          response = NextResponse.json({ action: "search", results, message: `I couldn't find a page called that, but here are matching records.` });
          break;
        }
        response = NextResponse.json({ action: "unknown", navMiss: true, message: `I couldn't find a page called that. I can open pages like: ${topNavSuggestions().join(", ")}.` });
        break;
      }

      case "search": {
        // Natural-language commands benefit most from the semantic layer.
        const { results } = await runCombinedSearch(tenantId, role, parsed.searchTerm || command, { semantic: true });
        response = NextResponse.json({
          action: "search",
          results,
          message: results.length ? `Found ${results.length} result(s) for "${parsed.searchTerm}".` : `No results for "${parsed.searchTerm}".`,
        });
        break;
      }

      case "explain_report":
        response = await explainReport(tenantId, tier, aiSettings, parsed.reportType || "pipeline", command);
        break;

      case "action":
        response = await proposeAction(tenantId, session.user.id, role, parsed.actionType, parsed.actionParams || {});
        break;

      case "batch":
        response = await proposeBatch(tenantId, session.user.id, role, parsed.actions || []);
        break;

      case "workflow": {
        if (!parsed.workflowId || !registeredWorkflowIds.includes(parsed.workflowId)) {
          const fallback = unmatchedResponse(command);
          response = NextResponse.json({ action: "unknown", message: fallback.message, suggestions: fallback.suggestions });
          break;
        }
        const wfResult = await handleWorkflowIntent(tenantId, userId, parsed.workflowId, "ai.sweep.hourly", {});
        response = NextResponse.json({ ...wfResult, resolvedBy: "llm" });
        break;
      }

      default: {
        const fallback = unmatchedResponse(command);
        response = NextResponse.json({ action: "unknown", message: parsed.message || fallback.message, suggestions: fallback.suggestions });
        break;
      }
    }

    const langTrace = "language" in result ? (result as any).language : undefined;
    if (langTrace && langTrace.kind !== "english" && langTrace.kind !== "none") {
      try {
        const data = await response.json();
        if (data.message) {
          const { applyLanguageReply, finaliseLanguage } = await import("@/lib/ai/language/tenantBridge");
          const r = await applyLanguageReply(data.message, langTrace, { rawText: command, replyInUserLanguage: true, showInterpretation: false });
          if (r.calls.length) {
            // Input translation was already metered by tenantAi. Record only this
            // separately translated confirmation, never replay the input calls.
            await finaliseLanguage(tenantId, "command_reply", { ...langTrace, providerCalls: [] }, r.calls, session.user.id);
          }
          data.message = r.text;
          return NextResponse.json(data, { status: response.status });
        }
      } catch (e) {
        // Ignore JSON parse errors or translation errors, fall back to the original response
      }
    }

    return response;
  } catch (error: any) {
    const failure = safeErpError(error, "command-request");
    return NextResponse.json(failure.body, { status: failure.status });
  }
}

/** Build a compact, REAL metrics snapshot and have the model explain it. */
async function explainReport(tenantId: string, tier: string, aiSettings: any, reportType: string, command: string) {
  await connectDB();
  const openOpps = await CrmOpportunity.find({ tenantId, stage: { $nin: ["Closed Won", "Closed Lost"] } })
    .select("deal_name stage amount probability")
    .lean();
  const forecast = calculateForecast(openOpps as any[]);
  const leadCount = await CrmLead.countDocuments({ tenantId });
  const qualifiedLeads = await CrmLead.countDocuments({ tenantId, status: "Qualified" });

  const snapshot = {
    reportType,
    openOpportunities: openOpps.length,
    totalPipeline: forecast.totalPipeline,
    weightedPipeline: forecast.weightedPipeline,
    leadCount,
    qualifiedLeads,
    stageBreakdown: openOpps.reduce((acc: Record<string, number>, o: any) => { acc[o.stage] = (acc[o.stage] || 0) + 1; return acc; }, {}),
  };

  const prompt = `Explain this ERP report snapshot in plain language for a business user, answering their question. Use ONLY the numbers given — never invent figures. Be concise (3-5 sentences) and end with one actionable insight.

User question: "${command}"
Report snapshot (JSON): ${JSON.stringify(snapshot)}`;

  const result = await callClaudeForTenant(tenantId, tier, aiSettings, prompt, { maxTokens: AI_MAX_TOKENS.summary });
  if (!("text" in result)) {
    // Graceful non-AI fallback: return the raw snapshot so the user still sees data.
    return NextResponse.json({ action: "explain", message: `Pipeline: ${snapshot.openOpportunities} open deals worth ${snapshot.totalPipeline} (weighted ${snapshot.weightedPipeline}). ${snapshot.qualifiedLeads}/${snapshot.leadCount} leads qualified.`, snapshot, aiUsed: false });
  }
  return NextResponse.json({ action: "explain", message: result.text, snapshot, aiUsed: true });
}

/**
 * Resolve the action's target (by name) and build a proposal — the CONFIRM
 * GATE. Never mutates. For destructive actions we refuse to guess when the
 * name is ambiguous.
 */
// resolveActionParams moved to lib/ai/commandActions.ts so the AI brain shares it (route files may only export handlers).

async function proposeAction(tenantId: string, userId: string, role: string, actionType: string, actionParams: any) {
  if (!actionType || !isCommandAction(actionType)) {
    return NextResponse.json({ action: "unknown", message: `I can't perform that action. I can: ${COMMAND_ACTION_TYPES.join(", ")}.` });
  }
  await connectDB();

  try {
    const def = COMMAND_ACTIONS[actionType];
    await requireCommandAccess(def.module, role, tenantId);
    const params = await resolveActionParams(actionType, actionParams, tenantId);
    const { summary, preview } = await def.buildPreview(params, tenantId);
    const proposal = await AiCommandProposal.create({
      tenantId, userId, module: def.module, actionType, destructive: def.destructive,
      params: bindProposalParams(actionType, params, preview), preview, summary, expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    return NextResponse.json({
      action: "confirm",
      proposalId: proposal._id,
      actionType,
      destructive: def.destructive,
      summary,
      preview,
      requiresConfirmation: true,
      message: `${summary} Confirm to proceed.`,
    });
  } catch (error: any) {
    if (error instanceof CommandActionError) return NextResponse.json({ action: "unknown", message: error.message });
    throw error;
  }
}

/**
 * Multi-action proposal. Validates each step (best-effort — a step that depends
 * on an earlier one gets a soft summary since its target won't exist until
 * execute time), stores ONE proposal, and returns a single confirm card listing
 * every step. Execution (sequential, in order) happens only on confirm.
 */
async function proposeBatch(tenantId: string, userId: string, role: string, actions: any[]) {
  if (!Array.isArray(actions) || actions.length === 0) {
    return NextResponse.json({ action: "unknown", message: "I couldn't find any actions to perform." });
  }
  await connectDB();
  try {
    const steps: { actionType: string; params: any; summary: string; destructive: boolean }[] = [];
    for (const a of actions) {
      const actionType = a?.actionType;
      if (!actionType || !isCommandAction(actionType)) {
        return NextResponse.json({ action: "unknown", message: `I can't perform "${actionType}". I can: ${COMMAND_ACTION_TYPES.join(", ")}.` });
      }
      await requireCommandAccess(COMMAND_ACTIONS[actionType].module, role, tenantId);
      const params = await resolveActionParams(actionType, a.actionParams || {}, tenantId);
      const def = COMMAND_ACTIONS[actionType];
      let summary: string;
      try {
        summary = (await def.buildPreview(params, tenantId)).summary;
      } catch (e) {
        if (e instanceof CommandActionError) {
          summary = `${actionType.replace(/_/g, " ")} — will run after the earlier steps`;
        } else throw e;
      }
      steps.push({ actionType, params, summary, destructive: def.destructive });
    }

    const anyDestructive = steps.some((s) => s.destructive);
    const combined = steps.map((s, i) => `${i + 1}. ${s.summary}`).join("\n");
    const preview = { steps: steps.map((s) => ({ actionType: s.actionType, summary: s.summary })) };
    const proposal = await AiCommandProposal.create({
      tenantId, userId, module: "batch", actionType: "batch", destructive: anyDestructive,
      params: { steps: steps.map((s) => ({ actionType: s.actionType, params: s.params })) },
      preview, summary: combined, expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    return NextResponse.json({
      action: "confirm",
      proposalId: proposal._id,
      actionType: "batch",
      destructive: anyDestructive,
      summary: combined,
      preview,
      requiresConfirmation: true,
      message: `I'll do ${steps.length} thing(s):\n${combined}`,
    });
  } catch (error: any) {
    if (error instanceof CommandActionError) return NextResponse.json({ action: "unknown", message: error.message });
    throw error;
  }
}
