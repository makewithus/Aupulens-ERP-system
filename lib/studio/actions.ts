/**
 * Real action runners for Aupulens Studio + the runWorkflow entry point.
 *
 * Each runner performs a genuine effect (create a Notification, POST a webhook,
 * call the LLM) and returns a short result string for the run log. They are
 * plain async functions so the pure engine (engine.ts) can be tested with fakes.
 */

import mongoose from "mongoose";
import { type IWorkflow } from "@/models/studio/Workflow";
import { executeUnifiedWorkflow } from "@/lib/workflows/engine";

/**
 * PLT-09 (CM03 pp. 10, 34): Legacy Studio executor retired in favor of the unified
 * workflow engine (`lib/workflows/engine.ts`). `runWorkflow` stays exported with its
 * original signature so Studio callers and existing screens run on the unified engine.
 */
export async function runWorkflow(
  workflow: IWorkflow,
  payload: Record<string, unknown>,
  opts: { trigger: string; userId?: string },
): Promise<{ status: string; stepResults: unknown[]; runId: mongoose.Types.ObjectId }> {
  const res = await executeUnifiedWorkflow(workflow, {
    payload,
    trigger: opts.trigger,
    userId: opts.userId,
    executionMode: "live",
  });
  return {
    status: res.status,
    stepResults: res.stepResults,
    runId: res.runId,
  };
}
