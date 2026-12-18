import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import CommandRun from "@/models/ai/CommandRun";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { commandsForActor } from "@/lib/commands/registry";
import { ensureLaunchCommandsRegistered } from "@/lib/commands/commands";
import { createCommandRun } from "@/lib/commands/service";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";
import { commandErrorResponse } from "@/lib/commands/http";

/**
 * PRD §70 / FTG §70 DAA-05:
 * - GET /api/v2/commands — recent tenant command runs + actor-permitted command catalogue.
 * - POST /api/v2/commands — parse, resolve slots, ask <=3 clarifying questions OR build verified preview.
 */

export const GET = withApiRoute({}, async (req, ctx) => {
  try {
    ensureLaunchCommandsRegistered();
    await connectDB();
    const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? 20)));
    const enabledModules = await resolveEnabledCommandModules(ctx.tenantId);
    const commands = commandsForActor({ id: ctx.userId, role: ctx.role, permissions: ctx.permissions, enabledModules });
    const runs = await CommandRun.find({
      tenantId: ctx.tenantId,
      $or: [
        { "frame.commands.0.commandId": { $in: commands.map((c) => c.id) } },
        { "frame.commands": { $size: 0 }, ...(ctx.userId ? { "initiator.userId": ctx.userId } : {}) },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    const catalog = commands.map((c) => ({
      id: c.id,
      module: c.module,
      kind: c.kind,
      sensitivity: c.sensitivity,
      undoClass: c.undoClass,
      formHref: c.formHref,
      examples: c.examples,
    }));
    return NextResponse.json({ success: true, runs, catalog });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

export const POST = withApiRoute({}, async (req, ctx) => {
  try {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const enabledModules = await resolveEnabledCommandModules(ctx.tenantId);
    const res = await createCommandRun({
      tenantId: ctx.tenantId,
      text: String(body?.text ?? ""),
      channel: body?.channel,
      screenContext: body?.screenContext,
      forceModel: Boolean(body?.forceModel),
      actor: {
        id: ctx.userId,
        name: ctx.userName,
        role: ctx.role,
        permissions: Array.isArray(ctx.permissions) ? ctx.permissions.map(String) : [],
        enabledModules,
      },
    });
    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

