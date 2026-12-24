import { payrollEngineOf, type DocumentEngine } from "@/lib/platform/documentEngine";

/**
 * Which steps a run follows. A run started on the old engine finishes there after the company switches to kernel HR:
 * the kernel has no next step for `attendance_locked`, `reviewed` or `disbursed`. Only an unstamped draft can still move over.
 */
export const runsOnKernel = (run: { status: string; engine?: DocumentEngine; kernelMode?: boolean }, kernelHrEnabled: boolean) =>
  payrollEngineOf(run, kernelHrEnabled) === "kernel";
