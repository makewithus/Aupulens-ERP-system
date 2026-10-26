/** Grace after the paid-through date for a renewal that has not (yet) succeeded. */
export const RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Paid access for a period that has not renewed ends this long after the period end. */
export function graceEndFor(periodEnd: Date): Date {
  return new Date(new Date(periodEnd).getTime() + RENEWAL_GRACE_MS);
}
