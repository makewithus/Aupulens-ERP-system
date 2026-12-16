import type { ICommandRun } from "@/models/ai/CommandRun";
import { CommandError } from "./errors";
import { getCommand } from "./registry";
import type { Question, Resolution, SlotSpec } from "./types";
import { confirmResolverAlias, resolveCommandSlots } from "@/lib/resolvers/entityResolvers";

/**
 * PRD §70 DAA-04: Bounded question loop (max 3 questions per turn; >=4 switches to open_form),
 * GT-DA-02 ambiguity prompts ("Which Sharma?"), expiry enforcement (30 min asking / 7d proposed),
 * and user alias confirmation persistence.
 */

export const MAX_CLARIFYING_QUESTIONS = 3;
export const ASKING_TTL_MS = 30 * 60_000;
export const PROPOSED_TTL_MS = 7 * 24 * 60 * 60_000;

export function assertRunNotExpired(run: Pick<ICommandRun, "state" | "expiresAt">): void {
  if (run.state === "expired" || (run.expiresAt && new Date(run.expiresAt).getTime() <= Date.now())) {
    throw new CommandError("COMMAND_EXPIRED", 410, "This command draft has expired. Please start again.");
  }
}

export function buildClarifyingQuestions(
  commandId: string,
  resolutions: Record<string, Resolution>,
): { questions: Question[]; blockingErrors: Array<{ slot: string; code: string; message: string }> } {
  const def = getCommand(commandId);
  if (!def) {
    throw new CommandError("COMMAND_UNKNOWN", 404, `Unknown command "${commandId}".`);
  }

  const slotSpecMap = new Map<string, SlotSpec>(def.slots.map((s) => [s.name, s]));
  const blockingErrors: Array<{ slot: string; code: string; message: string }> = [];
  const rawQuestions: Question[] = [];

  for (const spec of def.slots) {
    const res = resolutions[spec.name];
    if (!res) {
      if (spec.required) {
        rawQuestions.push({
          id: `q_${spec.name}`,
          slot: spec.name,
          kind: "input",
          prompt: `Please provide ${spec.description ?? spec.name}.`,
        });
      }
      continue;
    }

    if (res.status === "invalid") {
      blockingErrors.push({
        slot: spec.name,
        code: res.errorCode ?? "INVALID_SLOT",
        message: res.errorDetail ?? `Invalid value for ${spec.name}.`,
      });
      continue;
    }

    if (res.status === "ambiguous") {
      rawQuestions.push({
        id: `q_${spec.name}`,
        slot: spec.name,
        kind: "pick",
        prompt: `Which ${spec.type.replace("_", " ")} did you mean for "${res.rawText ?? spec.name}"?`,
        options: res.candidates ?? [],
      });
      continue;
    }

    if (res.status === "missing" && spec.required) {
      rawQuestions.push({
        id: `q_${spec.name}`,
        slot: spec.name,
        kind: "input",
        prompt: `Please specify ${slotSpecMap.get(spec.name)?.description ?? spec.name}.`,
      });
    }
  }

  if (rawQuestions.length > MAX_CLARIFYING_QUESTIONS) {
    const truncated = rawQuestions.slice(0, MAX_CLARIFYING_QUESTIONS - 1);
    truncated.push({
      id: "q_open_form",
      slot: "_form",
      kind: "open_form",
      prompt: `Several details are still missing (${rawQuestions.length}). Open the full form to complete this entry.`,
      targetHref: def.formHref,
    });
    return { questions: truncated, blockingErrors };
  }

  return { questions: rawQuestions, blockingErrors };
}

export interface AnswerSlotInput {
  targetId?: string;
  text?: string;
  label?: string;
  rememberAlias?: boolean;
}

export async function applyCommandAnswers(input: {
  run: ICommandRun;
  answers: Record<string, AnswerSlotInput>;
  actorId: string;
}): Promise<{
  resolutions: Record<string, Resolution>;
  questions: Question[];
  blockingErrors: Array<{ slot: string; code: string; message: string }>;
  allRequiredResolved: boolean;
}> {
  assertRunNotExpired(input.run);

  if (input.run.state !== "asking" && input.run.state !== "proposed") {
    throw new CommandError("INVALID_STATE", 409, `Cannot answer a command run in state "${input.run.state}".`);
  }

  const firstCmd = input.run.frame?.commands?.[0];
  if (!firstCmd) {
    throw new CommandError("COMMAND_EMPTY", 422, "Command run has no parsed command.");
  }

  const def = getCommand(firstCmd.commandId);
  if (!def) {
    throw new CommandError("COMMAND_UNKNOWN", 404, `Unknown command "${firstCmd.commandId}".`);
  }

  const currentMap: Record<string, Resolution> = {};
  for (const item of input.run.resolutions as unknown as Resolution[]) {
    if (item?.slot) currentMap[item.slot] = item;
  }

  const reResolveSlots: Array<{ name: string; text: string | null; targetId?: string }> = [];
  const slotSpecMap = new Map(def.slots.map((s) => [s.name, s]));

  // A settlement choice was made for one amount and party; a new amount or party needs a new choice.
  if ((input.answers.amount || input.answers.party) && !input.answers.settlement) delete currentMap.settlement;

  for (const [slotName, ans] of Object.entries(input.answers)) {
    const spec = slotSpecMap.get(slotName);
    if (!spec || !ans || typeof ans !== "object") continue;

    if (ans.targetId) {
      const targetId = String(ans.targetId);
      if (spec.type === "party" || spec.type === "account" || spec.type === "bank_account") {
        reResolveSlots.push({ name: slotName, text: currentMap[slotName]?.rawText ?? null, targetId });
        continue;
      }
      // Other slots may only take an option that was offered for this run.
      const asked = (input.run.questions as unknown as Question[]).find((q) => q.slot === slotName);
      const option = asked?.options?.find((o) => o.id === targetId);
      currentMap[slotName] = option
        ? { slot: slotName, type: spec.type, status: "resolved", rawText: option.label, value: option.id, label: option.label, score: 1, rung: "exact" }
        : { slot: slotName, type: spec.type, status: "invalid", errorCode: "INVALID_CHOICE", errorDetail: `That choice was not offered for "${slotName}".` };
    } else if (ans.text !== undefined) {
      reResolveSlots.push({ name: slotName, text: String(ans.text) });
    }
  }

  if (reResolveSlots.length > 0) {
    const specsToResolve = reResolveSlots
      .map((s) => slotSpecMap.get(s.name))
      .filter((s): s is SlotSpec => Boolean(s));
    const refreshed = await resolveCommandSlots({
      tenantId: input.run.tenantId,
      slotSpecs: specsToResolve,
      extractedSlots: reResolveSlots,
      screenContext: input.run.input?.screenContext,
    });
    for (const [k, v] of Object.entries(refreshed)) {
      const alias = currentMap[k]?.rawText;
      currentMap[k] = v;
      if (input.answers[k]?.targetId && input.answers[k]?.rememberAlias && alias && v.status === "resolved" && v.targetId) {
        await confirmResolverAlias({
          tenantId: input.run.tenantId,
          slotType: v.type,
          alias,
          targetId: v.targetId,
          targetLabel: v.label,
          confirmedBy: input.actorId,
        });
      }
    }
  }

  const { questions, blockingErrors } = buildClarifyingQuestions(def.id, currentMap);
  const allRequiredResolved =
    blockingErrors.length === 0 &&
    questions.length === 0 &&
    def.slots.filter((s) => s.required).every((s) => currentMap[s.name]?.status === "resolved");

  return {
    resolutions: currentMap,
    questions,
    blockingErrors,
    allRequiredResolved,
  };
}

