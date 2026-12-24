/**
 * I-31 (PLT-27): a posting document finishes, cancel and reverse included, on the engine it started on.
 * Turning a module's kernel flag on or off changes only documents created afterwards. Safe to import from screens.
 */
export const DOCUMENT_ENGINES = ["legacy", "kernel"] as const;
export type DocumentEngine = (typeof DOCUMENT_ENGINES)[number];

export const ENGINE_MISMATCH = "ENGINE_MISMATCH";

export const engineMismatchMessage = (startedOn: DocumentEngine) =>
  startedOn === "kernel"
    ? "This document was started on the new engine, so it has to be finished there."
    : "This document was started on the old engine, so it has to be finished there.";

/** Runs saved before the stamp: only a draft can still move over; the kernel has no next step for the old in-between statuses. */
export const payrollEngineOf = (
  run: { status: string; engine?: DocumentEngine; kernelMode?: boolean },
  kernelHrEnabled: boolean,
): DocumentEngine => run.engine ?? (run.kernelMode || (kernelHrEnabled && run.status === "draft") ? "kernel" : "legacy");
