import { requireCommandAccess } from "@/lib/ai/commandAccess";
import { confirmQuoteDraft } from "@/lib/ai/quoteDraft";
import { safeErpError } from "@/lib/ai/erpAssistant";
import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { AI_ACTION_STATUS } from "@/lib/constants/statuses";
import { COMMAND_ACTIONS, CommandActionError, isCommandAction, executeCommandBatch } from "@/lib/ai/commandActions";
import { executeWorkflowProposal } from "@/lib/aiRuntime/nl/workflowChatHandler";
import { recordAiAction } from "@/lib/ai/brain/audit";

function redirectForCommandAction(actionType: string, resultRef?: string | null): string | undefined {
  const id = resultRef ? encodeURIComponent(resultRef) : "";
  switch (actionType) {
    case "create_invoice":
      return id ? `/sales/invoices/${id}` : "/sales/invoices";
    case "create_customer":
    case "update_customer":
      return id ? `/sales/customers/${id}` : "/sales/customers";
    case "create_lead":
    case "update_lead_status":
      return id ? `/crm/leads/${id}` : "/crm/leads";
    case "create_task":
      return "/crm/tasks";
    case "create_employee":
      return "/hr/employees";
    case "create_ledger":
    case "delete_ledger":
      return "/finance/accounting/chart-of-accounts";
    case "create_journal_entry":
      return "/finance/accounting/journal-entries";
    default:
      return undefined;
  }
}

function lastSuccessfulBatchRedirect(outcome: { results?: { actionType: string; ok: boolean; resultRef?: string }[] }) {
  const last = [...(outcome.results ?? [])].reverse().find((r) => r.ok);
  return last ? redirectForCommandAction(last.actionType, last.resultRef) : undefined;
}

/**
 * Step 2 of the generalized Command Center confirm gate: the user has
 * explicitly confirmed the previewed action, so now perform the mutation and
 * write the audit log. This is the ONLY route that mutates — a proposal by
 * itself is inert. Mirrors app/api/finance/accounting/ai-actions/[id]/confirm.
 */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  if (!mongoose.isValidObjectId(id)) return NextResponse.json({ success: false, message: "Invalid id" }, { status: 400 });

  await connectDB();
  try {
    const proposal = await AiCommandProposal.findOne({ _id: id, tenantId: session.user.tenantId, userId: session.user.id });
    if (!proposal) return NextResponse.json({ success: false, message: "Proposal not found" }, { status: 404 });

    if (proposal.actionType === "create_quote") {
      const quote = await confirmQuoteDraft({ tenantId: session.user.tenantId, userId: session.user.id, role: session.user.role, conversationId: String(proposal.params.conversationId) }, id);
      return NextResponse.json({ success: true, message: `Saved quote ${quote.quoteNumber}`, redirectUrl: `/sales/quotes/${quote._id}`, data: { id: quote._id, quoteNumber: quote.quoteNumber, status: quote.status } });
    }
    if (proposal.status !== AI_ACTION_STATUS.PROPOSED) {
      return NextResponse.json({ success: false, message: `This action is already ${proposal.status}` }, { status: 409 });
    }
    if (proposal.expiresAt.getTime() < Date.now()) {
      proposal.status = AI_ACTION_STATUS.EXPIRED;
      await proposal.save();
      return NextResponse.json({ success: false, message: "This proposal has expired. Please ask again." }, { status: 410 });
    }
    // Validate every native step before claiming the proposal. The runtime retains
    // its own workflow policy gates; native actions mirror their real module routes.
    const actionTypes = proposal.actionType === "batch" ? ((proposal.params as any)?.steps || []).map((step: any) => step.actionType) : [proposal.actionType];
    for (const actionType of actionTypes) {
      if (isCommandAction(actionType)) await requireCommandAccess(COMMAND_ACTIONS[actionType].module, session.user.role, session.user.tenantId);
      else if (proposal.module !== "ai-workflow") return NextResponse.json({ success: false, message: "Unknown action type" }, { status: 400 });
    }
    const claimed = await AiCommandProposal.findOneAndUpdate({ _id: id, tenantId: session.user.tenantId, userId: session.user.id, status: AI_ACTION_STATUS.PROPOSED, expiresAt: { $gt: new Date() } }, { $set: { status: AI_ACTION_STATUS.CONFIRMED } });
    if (!claimed) return NextResponse.json({ success: false, message: "This confirmation is already being processed or is no longer available." }, { status: 409 });
    // On an operational error leave the claim confirmed: an uncertain mutation
    // must be reviewed, never automatically replayed as a fresh action.
    proposal.status = AI_ACTION_STATUS.CONFIRMED;
    const auditScope = { tenantId: session.user.tenantId, userId: session.user.id, role: session.user.role };
    // ── Batch: run each confirmed step in order (partial progress reported) ──
    if (proposal.actionType === "batch") {
      const steps = ((proposal.params as any)?.steps || []) as { actionType: string; params: any }[];
      const outcome = await executeCommandBatch(steps, session.user.tenantId, session.user.id);
      for (const [i, step] of outcome.results.entries()) {
        if (step.ok) await recordAiAction({ scope: auditScope, tool: step.actionType, args: steps[i]?.params ?? {}, resultRef: step.resultRef, planId: String(proposal._id) });
      }
      proposal.status = AI_ACTION_STATUS.EXECUTED;
      proposal.executedAt = new Date();
      await proposal.save();
      if (outcome.failedIndex !== null) {
        const failed = outcome.results[outcome.failedIndex];
        return NextResponse.json(
          {
            success: false,
            message: `Completed ${outcome.completed} of ${outcome.total} step(s). Step ${outcome.failedIndex + 1} (${failed.actionType}) failed: ${failed.error}`,
            redirectUrl: lastSuccessfulBatchRedirect(outcome),
            data: { outcome },
          },
          { status: 400 },
        );
      }
      return NextResponse.json({
        success: true,
        message: `Completed ${outcome.total} step(s).`,
        redirectUrl: lastSuccessfulBatchRedirect(outcome),
        data: { proposal, outcome },
      });
    }

    // AI-NL (docs/ai/BRIEF-08b-FINAL.md Part B): a workflow proposal's actionType is the literal
    // workflow id (e.g. "AI-07"), never a COMMAND_ACTIONS key — routed separately, same confirm
    // gate (this route), same execution path chat used for its immediate OBSERVE runs.
    if (proposal.module === "ai-workflow") {
      const { resultRef, result } = await executeWorkflowProposal(session.user.tenantId, session.user.id, proposal.params as { workflowId: string; eventKey: string; parameters: Record<string, unknown> });
      await recordAiAction({ scope: auditScope, tool: "run_workflow", args: { name: (proposal.params as { workflowId?: string })?.workflowId }, resultRef, planId: String(proposal._id) });
      proposal.status = AI_ACTION_STATUS.EXECUTED;
      proposal.resultRef = resultRef;
      proposal.executedAt = new Date();
      await proposal.save();
      return NextResponse.json({ success: true, message: result.message, data: { proposal, result } });
    }

    if (!isCommandAction(proposal.actionType)) {
      return NextResponse.json({ success: false, message: "Unknown action type" }, { status: 400 });
    }

    const def = COMMAND_ACTIONS[proposal.actionType];
    const { resultRef, result } = await def.execute(proposal.params, session.user.tenantId, session.user.id);
    await recordAiAction({ scope: auditScope, tool: proposal.actionType, args: (proposal.params ?? {}) as Record<string, unknown>, summary: proposal.summary, resultRef, planId: String(proposal._id) });

    proposal.status = AI_ACTION_STATUS.EXECUTED;
    proposal.resultRef = resultRef;
    proposal.executedAt = new Date();
    await proposal.save();

    return NextResponse.json({
      success: true,
      message: "Action completed.",
      redirectUrl: redirectForCommandAction(proposal.actionType, resultRef),
      data: { proposal, result },
    });
  } catch (error: any) {
    if (error instanceof CommandActionError) {
      return NextResponse.json({ success: false, message: error.message }, { status: 400 });
    }
    const failure = safeErpError(error, "quote-confirm");
    return NextResponse.json(failure.body, { status: failure.status });
  }
}
