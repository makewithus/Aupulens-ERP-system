/**
 * ACC-15 (AT-29): a closed fiscal year takes no postings. Checked inside lib/accounting/posting.ts, in the posting
 * session, for every origin. The year-end service needs no exception: it posts the closing journal before the
 * year is marked closed, and marks it reopened before posting the reversal.
 */
import type { ClientSession } from "mongoose";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { TransactionLockError } from "@/lib/accounting/transactionLock";

/** A TransactionLockError, so the routes that already map period locks to a refusal handle it too. */
export class FiscalYearClosedError extends TransactionLockError {
  readonly status = 422;
  readonly code = "FISCAL_YEAR_CLOSED";
  constructor(readonly fiscalYear: string) {
    super(`Fiscal year ${fiscalYear} is closed. An administrator must reopen it before anything dated in it can be posted or changed.`);
    this.name = "FiscalYearClosedError";
  }
  get body() {
    return { error: this.message, code: this.code, fiscalYear: this.fiscalYear };
  }
}

export async function assertFiscalYearsOpen(tenantId: string, dates: Array<Date | string | null | undefined>, session: ClientSession | null = null) {
  const years = [...new Set(dates.filter(Boolean).map((d) => fiscalYearLabel(d as Date)))];
  if (!years.length) return;
  const closed = await FiscalYearClose.findOne({ tenantId, fiscalYear: { $in: years }, status: "closed" }, "fiscalYear", { session })
    .lean<{ fiscalYear: string }>();
  if (closed) throw new FiscalYearClosedError(closed.fiscalYear);
}
