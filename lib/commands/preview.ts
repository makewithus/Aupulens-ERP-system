import mongoose from "mongoose";
import { preview as previewPostingEvent, type Actor } from "@/lib/accounting/postEvent";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { CommandError } from "./errors";
import { getCommand } from "./registry";
import { ensureLaunchCommandsRegistered } from "./commands";
import { buildCodeReadback, canonicalPreviewHash } from "./readback";
import type {
  CommandCheck,
  DraftPreviewLine,
  DraftResult,
  MasterSnapshot,
  Resolution,
  ResolvedCommand,
} from "./types";

export { buildCodeReadback, canonicalPreviewHash };

/**
 * PRD §70 / FTG §70 DAA-05: Deterministic code-generated preview hash, readback sentence,
 * and postEvent dry-run validation. Never calls an LLM to describe numbers or accounts.
 */

export interface BuiltCommandPreview {
  draftResult: DraftResult;
  lines: DraftPreviewLine[];
  checks: CommandCheck[];
  hash: string;
  readback: string;
  blockingError?: { code: string; message: string; status: number };
}

export async function buildCommandPreview(input: {
  commandId: string;
  tenantId: string;
  resolutions: Record<string, Resolution>;
  snap: MasterSnapshot;
  runDocId: string;
  confidence: number;
  screenContext?: Record<string, unknown>;
  edits?: Record<string, unknown>;
}): Promise<BuiltCommandPreview> {
  ensureLaunchCommandsRegistered();
  const def = getCommand(input.commandId);
  if (!def) {
    throw new CommandError("COMMAND_UNKNOWN", 404, `Unknown command "${input.commandId}".`);
  }

  // Apply explicit pre-approval edits onto a copy of resolved slots when provided
  const resolutions = { ...input.resolutions };
  if (input.edits) {
    for (const [k, v] of Object.entries(input.edits)) {
      if (v !== undefined && resolutions[k]) {
        resolutions[k] = {
          ...resolutions[k],
          value: v,
          ...(typeof v === "string" && mongoose.isValidObjectId(v) ? { targetId: v } : {}),
        };
      }
    }
  }

  const resolvedCmd: ResolvedCommand = {
    commandId: def.id,
    tenantId: input.tenantId,
    resolutions,
    slots: resolutions,
    screenContext: input.screenContext,
    confidence: input.confidence,
  };

  const draftResult = await def.build(resolvedCmd, input.snap);
  const checks: CommandCheck[] = [...(draftResult.checks ?? [])];
  const lines: DraftPreviewLine[] = [...(draftResult.lines ?? [])];
  let blockingError: BuiltCommandPreview["blockingError"] | undefined;

  if (draftResult.event) {
    await ensureDefaultPostingRules();
    const previewActor: Actor = {
      kind: "user",
      id: input.snap.actor.id,
      name: input.snap.actor.name,
      role: input.snap.actor.role,
      permissions: input.snap.actor.permissions,
    };

    const acctNameMap = new Map(
      input.snap.accounts.map((a) => [String(a._id), { name: String(a.accountName || a.name || a.code || "Account"), code: a.code as string | undefined }]),
    );

    const postRes = await previewPostingEvent(
      { tenantId: input.tenantId, actor: previewActor },
      {
        type: draftResult.event.type,
        version: draftResult.event.version ?? 1,
        docId: input.runDocId,
        docNumber: draftResult.event.docNumber,
        occurredAt: draftResult.event.occurredAt,
        module: draftResult.event.module ?? "finance",
        payload: draftResult.event.payload,
        // Placeholder second actor only during dryRun preview so SoD check runs properly at real execute time
        actors: {
          requestedBy: { kind: "user", id: input.snap.actor.id },
          approvedBy: { kind: "system", id: "__preview_gate__" },
        },
      },
    );

    if ("entryId" in postRes && postRes.ok) {
      if (lines.length === 0 && Array.isArray(postRes.lines)) {
        for (const pl of postRes.lines) {
          const info = acctNameMap.get(String(pl.accountId));
          lines.push({
            accountId: String(pl.accountId),
            accountCode: info?.code,
            accountName: info?.name ?? String(pl.accountId),
            debitMinor: Math.round(Number(pl.debit ?? 0) * 100),
            creditMinor: Math.round(Number(pl.credit ?? 0) * 100),
            ...(pl.partnerId ? { partnerId: String(pl.partnerId) } : {}),
            ...(pl.label ? { narration: String(pl.label) } : {}),
          });
        }
      }
      for (const w of postRes.warnings ?? []) {
        checks.push({ code: "POSTING_WARNING", severity: "warn", message: w });
      }
    } else if ("code" in postRes) {
      checks.push({ code: postRes.code, severity: "block", message: postRes.detail });
      const status =
        postRes.code === "PERIOD_LOCKED" || postRes.code === "PERIOD_SOFT_CLOSED"
          ? 409
          : postRes.code === "SOD_VIOLATION"
            ? 403
            : 422;
      blockingError = { code: postRes.code, message: postRes.detail, status };
    }
  }

  const hash = canonicalPreviewHash({
    commandId: def.id,
    draft: draftResult.draft,
    event: draftResult.event as unknown as Record<string, unknown> | undefined,
    lines,
  });

  const readback = buildCodeReadback({
    commandId: def.id,
    draftResult,
    lines,
    checks,
  });

  return {
    draftResult,
    lines,
    checks,
    hash,
    readback,
    blockingError,
  };
}
