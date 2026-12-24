import mongoose from "mongoose";
import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { canSeeModule } from "@/lib/agents/proposals";
import { recordTransactionIntent, RecordBoxError } from "@/lib/agents/recordBox";
import { agentErrorResponse } from "@/lib/agents/http";
import CommandRun from "@/models/ai/CommandRun";
import { redactPii } from "@/lib/compliance/audit";
import { canonicalPreviewHash } from "@/lib/commands/preview";

/**
 * AGT-05 / EXP-AT-002 / X-03 / §70: parse a sentence into a balanced entry or checkpoint proposal,
 * protected by withApiRoute and linked cleanly to a CommandRun record.
 */
export const POST = withApiRoute({}, async (req, ctx) => {
  try {
    if (!canSeeModule(ctx.role, "finance")) {
      return NextResponse.json({ error: "Forbidden for your role", code: "FORBIDDEN" }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    if (typeof body.text !== "string" || !body.text.trim()) {
      return NextResponse.json({ error: "text is required", code: "BAD_REQUEST" }, { status: 400 });
    }
    const mode = body.mode === "submit" ? "submit" : "preview";
    const actor = { kind: "user" as const, id: ctx.userId, name: ctx.userName, role: ctx.role };
    const result = await recordTransactionIntent(ctx.tenantId, actor, {
      text: body.text,
      amountMinor: typeof body.amountMinor === "number" ? body.amountMinor : undefined,
      counterparty: typeof body.counterparty === "string" ? body.counterparty : undefined,
      category: typeof body.category === "string" ? body.category : undefined,
      expenseAccountId: typeof body.expenseAccountId === "string" ? body.expenseAccountId : undefined,
      payingAccountId: typeof body.payingAccountId === "string" ? body.payingAccountId : undefined,
      date: typeof body.date === "string" ? body.date : undefined,
      mode,
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    });

    const commandId = result.flow === "receipt" ? "fin.receipt.record" : "fin.payment.make";
    const hash = canonicalPreviewHash({
      commandId,
      draft: { flow: result.flow, category: result.category, amountMinor: result.amountMinor, date: result.date },
      lines: result.lines.map((l, idx) => ({
        accountId: l.accountCode ?? `line:${idx}`,
        accountCode: l.accountCode,
        accountName: l.accountName,
        debitMinor: l.debitMinor,
        creditMinor: l.creditMinor,
      })),
    });

    const cmdRun = await CommandRun.create({
      tenantId: ctx.tenantId,
      initiator: {
        kind: "user",
        ...(mongoose.isValidObjectId(ctx.userId) ? { userId: new mongoose.Types.ObjectId(ctx.userId) } : {}),
        role: ctx.role,
      },
      channel: "screen",
      input: { textMasked: redactPii(String(body.text).trim()), fileHashes: [] },
      frame: { commands: [{ commandId, slots: [], stepRefs: [] }], unsupported: null },
      frameSource: "grammar",
      contractBreaches: 0,
      resolutions: [],
      questions: [],
      draft: {
        flow: result.flow,
        category: result.category,
        amountMinor: result.amountMinor,
        date: result.date,
        proposalId: result.proposalId,
      },
      preview: { hash, lines: result.lines, checks: [], summary: { label: result.summary } },
      readback: result.summary,
      state: result.mode === "autonomous" ? "executed" : "proposed",
      result: result.journalId
        ? {
            docType: "finance.journal",
            docId: result.journalId,
            entryIds: mongoose.isValidObjectId(result.journalId) ? [new mongoose.Types.ObjectId(result.journalId)] : [],
          }
        : undefined,
      undo: { undoClass: "U1" },
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
    });

    return NextResponse.json({ success: true, ...result, commandRunId: String(cmdRun._id) });
  } catch (err) {
    if (err instanceof RecordBoxError) {
      return NextResponse.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, { status: err.status });
    }
    return agentErrorResponse(err);
  }
});
