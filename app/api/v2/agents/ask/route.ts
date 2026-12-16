import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { answerFinanceStatementQuestion } from "@/lib/agents/statementQa";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";
import type { StatementType } from "@/lib/accounting/statements/engine";
import { hasCommandPermission } from "@/lib/commands/registry";
import { trackEvent } from "@/lib/platform/telemetry";

const STATEMENT_TYPES = new Set<StatementType>(["pl", "bs", "cf", "tb"]);

/**
 * AGT-06 / G7 / EXP-AT-004 (`POST /api/v2/agents/ask`):
 * Answers Finance & Schedule III statement questions strictly from live ledger/statement APIs
 * with cell-level clickable citations, falling back safely to grounded ERP Brain lookup.
 */
export const POST = withApiRoute({}, async (req, ctx) => {
  try {
    if (!hasCommandPermission(ctx, "finance.read")) {
      return NextResponse.json({ error: "Forbidden for your role", code: "PERMISSION_FORBIDDEN" }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    const question = String(body?.question ?? body?.query ?? body?.message ?? "").trim();
    if (!question) {
      return NextResponse.json({ error: "question is required.", code: "BAD_REQUEST" }, { status: 400 });
    }

    const rawType = typeof body?.statementType === "string" ? body.statementType.toLowerCase() : "";
    const statementType = STATEMENT_TYPES.has(rawType as StatementType) ? (rawType as StatementType) : undefined;

    const statementQa = await answerFinanceStatementQuestion(ctx.tenantId, question, {
      statementType,
      from: typeof body?.from === "string" ? body.from : undefined,
      to: typeof body?.to === "string" ? body.to : undefined,
    });

    if (statementQa.matched) {
      await trackEvent("agents.ask.statement_cited", {
        tenantId: ctx.tenantId,
        statement: statementQa.statement ?? "unknown",
        citationCount: String(statementQa.citations.length),
      }).catch(() => undefined);

      return NextResponse.json({
        success: true,
        mode: "statement_cited",
        answer: statementQa.answer,
        statement: statementQa.statement,
        period: statementQa.period,
        source: statementQa.source,
        ledgerRevision: statementQa.ledgerRevision,
        citations: statementQa.citations,
        ...(statementQa.drivers ? { drivers: statementQa.drivers } : {}),
        validations: statementQa.validations,
      });
    }

    const erp = await tryErpAssistant({
      text: question,
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      role: ctx.role || "finance",
      module: "finance",
      brainOnly: true,
    });

    if (erp) {
      return NextResponse.json({
        success: true,
        mode: "brain_grounded",
        answer: erp.message,
        citations: [],
        actions: erp.actions ?? [],
      });
    }

    return NextResponse.json({
      success: true,
      mode: "unmatched",
      answer:
        "I can answer questions grounded on your Balance Sheet, Profit & Loss, Cash Flow, or Trial Balance with live ledger citations. Try asking: 'What are our total assets?' or 'What is our net profit?'",
      citations: [],
    });
  } catch (err) {
    console.error("[POST /api/v2/agents/ask]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to answer question" },
      { status: 500 },
    );
  }
});

