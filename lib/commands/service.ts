import mongoose from "mongoose";
import CommandRun, { type CommandChannel, type ICommandRun } from "@/models/ai/CommandRun";
import { CommandError } from "./errors";
import { ensureLaunchCommandsRegistered, loadMasterSnapshot } from "./commands";
import { buildCommandPreview } from "./preview";
import { approveAndExecuteCommandRun } from "./execute";
import {
  ASKING_TTL_MS,
  PROPOSED_TTL_MS,
  applyCommandAnswers,
  buildClarifyingQuestions,
  type AnswerSlotInput,
} from "./questions";
import { getCommand } from "./registry";
import { scoreCommand, understandCommand } from "./understand";
import { resolveCommandSlots } from "@/lib/resolvers/entityResolvers";
import type { Resolution } from "./types";

/**
 * High-level §70 CommandRun orchestration tying `understand -> resolve -> ask/preview -> execute`.
 */

export interface CommandActorInput {
  id: string;
  name?: string;
  role: string;
  permissions?: string[];
  enabledModules?: string[];
}

export async function createCommandRun(input: {
  tenantId: string;
  text: string;
  actor: CommandActorInput;
  channel?: CommandChannel;
  screenContext?: Record<string, unknown>;
  forceModel?: boolean;
}): Promise<{
  run: ICommandRun;
  outcome: "asking" | "proposed" | "executed" | "unsupported";
  readOnlyAnswer?: unknown;
}> {
  ensureLaunchCommandsRegistered();
  const cleanText = input.text?.trim() ?? "";
  if (!cleanText) {
    throw new CommandError("EMPTY_COMMAND", 400, "Command text is required.");
  }

  const understood = await understandCommand({
    tenantId: input.tenantId,
    text: cleanText,
    actor: input.actor,
    forceModel: input.forceModel,
  });

  const first = understood.frame.commands[0];
  if (!first) {
    throw new CommandError(
      "COMMAND_UNSUPPORTED",
      understood.contractBreaches > 0 ? 403 : 422,
      understood.frame.unsupported ?? "Could not match a permitted command for this request.",
      { contractBreaches: understood.contractBreaches },
    );
  }

  const def = getCommand(first.commandId);
  if (!def) {
    throw new CommandError("COMMAND_UNKNOWN", 404, `Unknown command "${first.commandId}".`);
  }

  const resolutions = await resolveCommandSlots({
    tenantId: input.tenantId,
    slotSpecs: def.slots,
    extractedSlots: first.slots,
    screenContext: input.screenContext,
  });

  const { questions, blockingErrors } = buildClarifyingQuestions(def.id, resolutions);
  if (blockingErrors.length > 0) {
    const primary = blockingErrors[0];
    throw new CommandError(primary.code, 422, primary.message, { blockingErrors, resolutions });
  }

  const confidence = scoreCommand({
    frameSource: understood.frameSource,
    contractBreaches: understood.contractBreaches,
    resolutions,
    commandId: def.id,
  });

  const initiator = {
    kind: "user" as const,
    ...(mongoose.isValidObjectId(input.actor.id) ? { userId: new mongoose.Types.ObjectId(input.actor.id) } : {}),
    role: input.actor.role,
  };

  if (questions.length > 0) {
    const run = await CommandRun.create({
      tenantId: input.tenantId,
      initiator,
      channel: input.channel ?? "screen",
      input: {
        textMasked: understood.textMasked,
        fileHashes: [],
        screenContext: input.screenContext,
      },
      frame: understood.frame,
      frameSource: understood.frameSource,
      contractBreaches: understood.contractBreaches,
      agreement: understood.agreement,
      resolutions: Object.values(resolutions),
      questions,
      confidence,
      state: "asking",
      expiresAt: new Date(Date.now() + ASKING_TTL_MS),
    });
    return { run, outcome: "asking" };
  }

  // All required slots resolved -> generate preview, hash, code readback!
  const runId = new mongoose.Types.ObjectId();
  const snap = await loadMasterSnapshot(input.tenantId, input.actor);
  const built = await buildCommandPreview({
    commandId: def.id,
    tenantId: input.tenantId,
    resolutions,
    snap,
    runDocId: `command:${String(runId)}:1`,
    confidence,
    screenContext: input.screenContext,
  });

  // Read-only ask commands answer immediately without waiting for approval
  if (def.kind === "read") {
    const run = await CommandRun.create({
      _id: runId,
      tenantId: input.tenantId,
      initiator,
      channel: input.channel ?? "cmdk",
      input: { textMasked: understood.textMasked, fileHashes: [], screenContext: input.screenContext },
      frame: understood.frame,
      frameSource: understood.frameSource,
      contractBreaches: understood.contractBreaches,
      resolutions: Object.values(resolutions),
      questions: [],
      confidence,
      draft: built.draftResult.draft,
      preview: {
        hash: built.hash,
        lines: [],
        checks: built.checks as unknown as Array<Record<string, unknown>>,
        summary: built.draftResult.subject,
      },
      readback: built.readback,
      state: "executed",
      result: { docType: def.id, docId: String(runId) },
      undo: { undoClass: "U8" },
      expiresAt: new Date(Date.now() + PROPOSED_TTL_MS),
    });
    return { run, outcome: "executed", readOnlyAnswer: built.draftResult.readOnlyAnswer };
  }

  const run = await CommandRun.create({
    _id: runId,
    tenantId: input.tenantId,
    initiator,
    channel: input.channel ?? "screen",
    input: { textMasked: understood.textMasked, fileHashes: [], screenContext: input.screenContext },
    frame: understood.frame,
    frameSource: understood.frameSource,
    contractBreaches: understood.contractBreaches,
    agreement: understood.agreement,
    resolutions: Object.values(resolutions),
    questions: [],
    confidence,
    draft: built.draftResult.draft,
    event: built.draftResult.event
      ? {
          type: built.draftResult.event.type,
          version: built.draftResult.event.version ?? 1,
          docId: `command:${String(runId)}:1`,
          docNumber: built.draftResult.event.docNumber,
          occurredAt: built.draftResult.event.occurredAt,
          module: built.draftResult.event.module ?? "finance",
          payload: built.draftResult.event.payload,
        }
      : undefined,
    preview: {
      hash: built.hash,
      lines: built.lines as unknown as Array<Record<string, unknown>>,
      checks: built.checks as unknown as Array<Record<string, unknown>>,
      summary: {
        ...built.draftResult.subject,
        ...(built.blockingError ? { blockingCode: built.blockingError.code } : {}),
      },
    },
    readback: built.readback,
    state: "proposed",
    expiresAt: new Date(Date.now() + PROPOSED_TTL_MS),
  });

  return { run, outcome: "proposed" };
}

export async function answerCommandRunAndPreview(input: {
  runId: string;
  tenantId: string;
  answers: Record<string, AnswerSlotInput>;
  actor: CommandActorInput;
}): Promise<{ run: ICommandRun; outcome: "asking" | "proposed" | "executed"; readOnlyAnswer?: unknown }> {
  ensureLaunchCommandsRegistered();
  if (!mongoose.isValidObjectId(input.runId)) {
    throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  }
  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");

  const answered = await applyCommandAnswers({ run, answers: input.answers, actorId: input.actor.id });
  if (answered.blockingErrors.length > 0) {
    const primary = answered.blockingErrors[0];
    throw new CommandError(primary.code, 422, primary.message, { blockingErrors: answered.blockingErrors });
  }

  const cmdId = run.frame.commands[0].commandId;
  const def = getCommand(cmdId)!;
  const confidence = scoreCommand({
    frameSource: run.frameSource,
    contractBreaches: run.contractBreaches ?? 0,
    resolutions: answered.resolutions as Record<string, Resolution>,
    commandId: cmdId,
  });

  run.resolutions = Object.values(answered.resolutions) as unknown as Array<Record<string, unknown>>;
  run.questions = answered.questions as unknown as Array<Record<string, unknown>>;
  run.confidence = confidence;

  if (!answered.allRequiredResolved) {
    run.state = "asking";
    await run.save();
    return { run, outcome: "asking" };
  }

  const snap = await loadMasterSnapshot(input.tenantId, input.actor);
  const built = await buildCommandPreview({
    commandId: cmdId,
    tenantId: input.tenantId,
    resolutions: answered.resolutions as Record<string, Resolution>,
    snap,
    runDocId: `command:${String(run._id)}:1`,
    confidence,
    screenContext: run.input?.screenContext,
  });

  run.draft = built.draftResult.draft;
  run.event = built.draftResult.event
    ? {
        type: built.draftResult.event.type,
        version: built.draftResult.event.version ?? 1,
        docId: `command:${String(run._id)}:1`,
        docNumber: built.draftResult.event.docNumber,
        occurredAt: built.draftResult.event.occurredAt,
        module: built.draftResult.event.module ?? "finance",
        payload: built.draftResult.event.payload,
      }
    : undefined;
  run.preview = {
    hash: built.hash,
    lines: built.lines as unknown as Array<Record<string, unknown>>,
    checks: built.checks as unknown as Array<Record<string, unknown>>,
    summary: {
      ...built.draftResult.subject,
      ...(built.blockingError ? { blockingCode: built.blockingError.code } : {}),
    },
  };
  run.readback = built.readback;

  if (def.kind === "read") {
    run.state = "executed";
    await run.save();
    return { run, outcome: "executed", readOnlyAnswer: built.draftResult.readOnlyAnswer };
  }

  run.state = "proposed";
  run.expiresAt = new Date(Date.now() + PROPOSED_TTL_MS);
  await run.save();
  return { run, outcome: "proposed" };
}

export async function executeApprovedCommandRun(input: {
  runId: string;
  tenantId: string;
  approver: CommandActorInput;
  comment?: string;
  edits?: Record<string, unknown>;
}) {
  return approveAndExecuteCommandRun(input);
}

