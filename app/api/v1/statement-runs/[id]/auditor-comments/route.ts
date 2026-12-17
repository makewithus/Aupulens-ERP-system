import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import AuditorNote, { AUDITOR_NOTE_KINDS, AUDITOR_NOTE_STATUSES } from "@/models/finance/AuditorNote";
import { getStatementRun } from "@/lib/accounting/statements/statementRuns";
import { schedule3ErrorResponse, SCHEDULE3_ROLES } from "@/lib/accounting/statements/v1Http";

/**
 * §62.1.11 / FIN-E12: Read/write auditor comments, PBC requests, and proposed adjusting entries.
 * Auditors may create read-only notes & proposed adjustments; only finance/admin can accept/resolve them.
 */
export const GET = withApiRoute<{ id: string }>(
  { roles: ["admin", "master-admin", "finance", "accountant", "auditor"] },
  async (_req: NextRequest, ctx, { params }) => {
    try {
      const { id } = await params;
      await getStatementRun(ctx.tenantId, id);
      const notes = await AuditorNote.find({ tenantId: ctx.tenantId, runId: id }).sort({ createdAt: -1 }).lean();
      return NextResponse.json({ success: true, notes });
    } catch (error) {
      return schedule3ErrorResponse(error, "GET /api/v1/statement-runs/[id]/auditor-comments");
    }
  },
);

export const POST = withApiRoute<{ id: string }>(
  { roles: ["admin", "master-admin", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx, { params }) => {
    try {
      const { id } = await params;
      await getStatementRun(ctx.tenantId, id);
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const comment = String(body.comment ?? "").trim();
      if (!comment) return NextResponse.json({ error: "comment is required." }, { status: 400 });
      const kind = AUDITOR_NOTE_KINDS.includes(body.kind) ? body.kind : "comment";

      let proposedAdjustment = body.proposedAdjustment;
      if (kind === "proposed_adjustment") {
        if (!proposedAdjustment || !Array.isArray(proposedAdjustment.lines) || proposedAdjustment.lines.length < 2) {
          return NextResponse.json({ error: "proposedAdjustment requires description and at least 2 balanced lines." }, { status: 422 });
        }
        const dr = proposedAdjustment.lines.reduce((s: number, l: any) => s + Math.round(Number(l.debitMinor ?? 0)), 0);
        const cr = proposedAdjustment.lines.reduce((s: number, l: any) => s + Math.round(Number(l.creditMinor ?? 0)), 0);
        if (dr <= 0 || dr !== cr) {
          return NextResponse.json({ error: "Proposed adjusting entry debits must equal credits (> 0)." }, { status: 422 });
        }
      } else {
        proposedAdjustment = undefined;
      }

      const created = await AuditorNote.create({
        tenantId: ctx.tenantId,
        runId: new mongoose.Types.ObjectId(id),
        lineId: typeof body.lineId === "string" ? body.lineId : undefined,
        kind,
        comment,
        proposedAdjustment,
        status: "open",
        createdBy: ctx.userId,
        createdByRole: ctx.role,
      });
      return NextResponse.json({ success: true, note: created }, { status: 201 });
    } catch (error) {
      return schedule3ErrorResponse(error, "POST /api/v1/statement-runs/[id]/auditor-comments");
    }
  },
);

export const PATCH = withApiRoute<{ id: string }>(
  { roles: ["admin", "master-admin", "finance"] },
  async (req: NextRequest, ctx, { params }) => {
    try {
      const { id } = await params;
      if (!SCHEDULE3_ROLES.has(ctx.role)) {
        return NextResponse.json({ error: "Forbidden: finance or admin role required." }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const noteId = String(body.noteId ?? "");
      const status = String(body.status ?? "");
      if (!mongoose.isValidObjectId(noteId) || !AUDITOR_NOTE_STATUSES.includes(status as any)) {
        return NextResponse.json({ error: "Valid noteId and status required." }, { status: 400 });
      }
      const updated = await AuditorNote.findOneAndUpdate(
        { _id: noteId, tenantId: ctx.tenantId, runId: id },
        {
          $set: {
            status,
            resolvedBy: ctx.userId,
            resolvedAt: new Date(),
            ...(typeof body.resolutionNote === "string" ? { resolutionNote: body.resolutionNote } : {}),
          },
        },
        { new: true },
      ).lean();
      if (!updated) return NextResponse.json({ error: "Auditor note not found." }, { status: 404 });
      return NextResponse.json({ success: true, note: updated });
    } catch (error) {
      return schedule3ErrorResponse(error, "PATCH /api/v1/statement-runs/[id]/auditor-comments");
    }
  },
);

