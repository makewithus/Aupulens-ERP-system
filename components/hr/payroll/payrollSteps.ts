import { PAYROLL_STATUS } from "@/lib/constants/statuses";

/**
 * Which steps a run follows. A run started on the old engine finishes there after the company switches to kernel HR:
 * the kernel has no next step for `attendance_locked`, `reviewed` or `disbursed`. Only a draft can still move over.
 */
export const runsOnKernel = (run: { status: string; kernelMode?: boolean }, kernelHrEnabled: boolean) =>
  Boolean(run.kernelMode || (kernelHrEnabled && run.status === PAYROLL_STATUS.DRAFT));
