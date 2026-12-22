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
  readonly status: number = 422;
  readonly code: string = "FISCAL_YEAR_CLOSED";
  constructor(
    readonly fiscalYear: string,
    message = `Fiscal year ${fiscalYear} is closed. An administrator must reopen it before anything dated in it can be posted or changed.`,
  ) {
    super(message);
    this.name = "FiscalYearClosedError";
  }
  get body() {
    return { error: this.message, code: this.code, fiscalYear: this.fiscalYear };
  }
}

export class FiscalYearOutOfRangeError extends FiscalYearClosedError {
  override readonly status = 422;
  override readonly code = "DATE_OUT_OF_OPEN_YEARS";
  constructor(fiscalYear: string) {
    super(fiscalYear, `Date in fiscal year ${fiscalYear} is outside the allowed open accounting years.`);
    this.name = "FiscalYearOutOfRangeError";
  }
}

const fyStartYear = (d: Date) => (d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);

/** `origin` "year_end_close" (the close and its reversal) may date an old year, which must still be closable; a closed year refuses it too. */
export async function assertFiscalYearsOpen(
  tenantId: string,
  dates: Array<Date | string | null | undefined>,
  session: ClientSession | null = null,
  origin?: string,
) {
  const validDates = dates
    .filter((d): d is Date | string => Boolean(d))
    .map((d) => new Date(d))
    .filter((d) => !Number.isNaN(d.getTime()));
  if (!validDates.length) return;

  // shortcut: fixed [currentFY-3, now+365d] window until tenant open-FY configuration exists.
  const now = new Date();
  const minFyStart = fyStartYear(now) - 3;
  const maxFutureMs = now.getTime() + 365 * 24 * 60 * 60 * 1000;
  for (const d of origin === "year_end_close" ? [] : validDates) {
    if (fyStartYear(d) < minFyStart || d.getTime() > maxFutureMs) {
      throw new FiscalYearOutOfRangeError(fiscalYearLabel(d));
    }
  }

  const years = [...new Set(validDates.map((d) => fiscalYearLabel(d)))];
  const closed = await FiscalYearClose.findOne({ tenantId, fiscalYear: { $in: years }, status: "closed" }, "fiscalYear", { session })
    .lean<{ fiscalYear: string }>();
  if (closed) throw new FiscalYearClosedError(closed.fiscalYear);
}
