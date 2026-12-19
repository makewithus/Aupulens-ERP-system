import mongoose from "mongoose";
import CommandRun, { type CommandChannel, type ICommandRun } from "@/models/ai/CommandRun";
import { CommandError } from "./errors";
import { ensureLaunchCommandsRegistered, loadMasterSnapshot } from "./commands";
import { buildCommandPreview, previewFields } from "./preview";
import { approveAndExecuteCommandRun } from "./execute";
import {
  ASKING_TTL_MS,
  PROPOSED_TTL_MS,
  applyCommandAnswers,
  buildClarifyingQuestions,
  type AnswerSlotInput,
} from "./questions";
import { assertCanUseRun, commandsForActor, getCommand } from "./registry";
import { withEnabledModules } from "./tenantModules";
import { commandPlainLabel, extractFallbackSlotsForCommand, rankCommandsForText, scoreCommand, understandCommand } from "./understand";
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
  const initiator = {
    kind: "user" as const,
    ...(mongoose.isValidObjectId(input.actor.id) ? { userId: new mongoose.Types.ObjectId(input.actor.id) } : {}),
    role: input.actor.role,
  };

  if (!first) {
    if (understood.contractBreaches > 0) {
      throw new CommandError(
        "COMMAND_UNSUPPORTED",
        403,
        understood.frame.unsupported ?? "Could not match a permitted command for this request.",
        { contractBreaches: understood.contractBreaches },
      );
    }
    // F39 #14 + client UX: rank with synonyms, show plain-English labels (no raw dotted ids), and keep only matching options when any match.
    const ranked = rankCommandsForText(understood.textMasked, commandsForActor(input.actor));
    const matched = ranked.filter((r) => r.score > 0);
    const choices = (matched.length > 0 ? matched : ranked).slice(0, 4).map(({ def: c, score }) => ({
      id: c.id,
      label: c.examples[0] ? `${commandPlainLabel(c)} — e.g. "${c.examples[0]}"` : commandPlainLabel(c),
      score,
    }));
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
      resolutions: [],
      questions: [
        {
          id: "q:__command",
          slot: "__command",
          kind: "pick",
          prompt: understood.frame.unsupported ?? "Which action would you like to perform for this request?",
          options: choices,
        },
      ],
      confidence: 0,
      state: "asking",
      expiresAt: new Date(Date.now() + ASKING_TTL_MS),
    });
    return { run, outcome: "asking" };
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
    confidence,
    ...previewFields(built, runId),
  });

  return { run, outcome: run.state as "asking" | "proposed" };
}

export async function answerCommandRunAndPreview(input: {
  runId: string;
  tenantId: string;
  answers: Record<string, AnswerSlotInput>;
  actor: CommandActorInput;
  /** Recorded on the run when the answers are an approver's edits. */
  decision?: ICommandRun["decision"];
}): Promise<{ run: ICommandRun; outcome: "asking" | "proposed" | "executed"; readOnlyAnswer?: unknown }> {
  ensureLaunchCommandsRegistered();
  if (!mongoose.isValidObjectId(input.runId)) {
    throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  }
  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");

  // If the initial understanding needed the user to pick an action (`__command`), materialize it before slot answering.
  if (!run.frame?.commands?.length && input.answers.__command) {
    const chosenId = String(input.answers.__command.targetId ?? input.answers.__command.text ?? "").trim();
    const permittedDef = commandsForActor(input.actor).find((c) => c.id === chosenId);
    if (!permittedDef) {
      throw new CommandError("COMMAND_UNKNOWN", 422, `Unsupported command selection "${chosenId}".`);
    }
    const extracted = extractFallbackSlotsForCommand(run.input?.textMasked ?? "", permittedDef.id);
    const initialRes = await resolveCommandSlots({
      tenantId: input.tenantId,
      slotSpecs: permittedDef.slots,
      extractedSlots: extracted,
      screenContext: run.input?.screenContext,
    });
    run.frame = { commands: [{ commandId: permittedDef.id, slots: extracted, stepRefs: [] }], unsupported: null };
    run.resolutions = Object.values(initialRes) as unknown as Array<Record<string, unknown>>;
    const restAnswers = { ...input.answers };
    delete restAnswers.__command;
    if (Object.keys(restAnswers).length === 0) {
      const q = buildClarifyingQuestions(permittedDef.id, initialRes);
      if (q.questions.length > 0) {
        const saved = await CommandRun.findOneAndUpdate(
          { _id: run._id, tenantId: input.tenantId, state: run.state },
          { $set: { frame: run.frame, resolutions: run.resolutions, state: "asking", questions: q.questions } },
          { new: true },
        );
        if (!saved) throw new CommandError("ALREADY_CLAIMED", 409, "Command run was changed. Reload it.");
        return { run: saved, outcome: "asking" };
      }
    }
    await CommandRun.updateOne({ _id: run._id, tenantId: input.tenantId }, { $set: { frame: run.frame, resolutions: run.resolutions } });
    input = { ...input, answers: restAnswers };
  }

  const def = assertCanUseRun(await withEnabledModules(input.tenantId, input.actor), run);

  const answered = await applyCommandAnswers({ run, answers: input.answers, actorId: input.actor.id });
  if (answered.blockingErrors.length > 0) {
    const primary = answered.blockingErrors[0];
    throw new CommandError(primary.code, 422, primary.message, { blockingErrors: answered.blockingErrors });
  }

  const cmdId = def.id;
  const confidence = scoreCommand({
    frameSource: run.frameSource,
    contractBreaches: run.contractBreaches ?? 0,
    resolutions: answered.resolutions as Record<string, Resolution>,
    commandId: cmdId,
  });

  // Only the state these answers were read against may change, so an approval that already started wins.
  const save = async (fields: Record<string, unknown>) => {
    const saved = await CommandRun.findOneAndUpdate(
      { _id: run._id, tenantId: input.tenantId, state: run.state, "preview.hash": run.preview?.hash ?? null },
      {
        $set: {
          resolutions: Object.values(answered.resolutions),
          confidence,
          ...(mongoose.isValidObjectId(input.actor.id) ? { preparedBy: new mongoose.Types.ObjectId(input.actor.id) } : {}),
          ...(input.decision ? { decision: input.decision } : {}),
          ...fields,
        },
      },
      { new: true },
    );
    if (!saved) throw new CommandError("ALREADY_CLAIMED", 409, "Command run was changed or decided by someone else. Reload it.");
    return saved;
  };

  if (!answered.allRequiredResolved) {
    return { run: await save({ state: "asking", questions: answered.questions }), outcome: "asking" };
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

  if (def.kind === "read") {
    const saved = await save({ ...previewFields(built, run._id), state: "executed" });
    return { run: saved, outcome: "executed", readOnlyAnswer: built.draftResult.readOnlyAnswer };
  }

  const saved = await save(previewFields(built, run._id));
  return { run: saved, outcome: saved.state as "asking" | "proposed" };
}

/** An approver's edit in answer form: a record id picks a record, a number is paise, text is resolved again. */
function editsToAnswers(commandId: string, edits: Record<string, unknown>): Record<string, AnswerSlotInput> {
  const slots = new Map((getCommand(commandId)?.slots ?? []).map((s) => [s.name, s]));
  const out: Record<string, AnswerSlotInput> = {};
  for (const [name, value] of Object.entries(edits)) {
    const spec = slots.get(name);
    if (!spec) throw new CommandError("INVALID_EDIT", 422, `"${name}" cannot be edited on this command.`);
    if (value && typeof value === "object") out[name] = value as AnswerSlotInput;
    else if (typeof value === "number" && spec.type === "money") out[name] = { text: (value / 100).toFixed(2) };
    else if (typeof value === "string" && ["party", "account", "bank_account"].includes(spec.type) && mongoose.isValidObjectId(value)) out[name] = { targetId: value };
    else if (typeof value === "string" || typeof value === "number") out[name] = { text: String(value) };
    else throw new CommandError("INVALID_EDIT", 422, `The value for "${name}" is not valid.`);
  }
  return out;
}

export async function executeApprovedCommandRun(input: {
  runId: string;
  tenantId: string;
  approver: CommandActorInput;
  comment?: string;
  edits?: Record<string, unknown>;
}) {
  const { edits, ...approval } = input;
  if (!edits || Object.keys(edits).length === 0) return approveAndExecuteCommandRun(approval);

  // F34: an edit never posts. It rebuilds the preview and waits for a fresh approval.
  ensureLaunchCommandsRegistered();
  if (!mongoose.isValidObjectId(input.runId)) throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");
  const def = assertCanUseRun(await withEnabledModules(input.tenantId, input.approver), run);
  if (run.state !== "proposed") {
    throw new CommandError("INVALID_STATE", 409, `Command run is in state "${run.state}" and cannot be edited.`);
  }
  const res = await answerCommandRunAndPreview({
    runId: input.runId,
    tenantId: input.tenantId,
    answers: editsToAnswers(def.id, edits),
    actor: input.approver,
    decision: {
      outcome: "edited",
      ...(mongoose.isValidObjectId(input.approver.id) ? { decidedBy: new mongoose.Types.ObjectId(input.approver.id) } : {}),
      decidedAt: new Date(),
      reason: input.comment,
      edits,
    },
  });
  return { ...res, entryIds: [] as string[] };
}

