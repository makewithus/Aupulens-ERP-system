import { NextResponse } from "next/server";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { TransactionLockError } from "@/lib/accounting/transactionLock";

/** 422 with the error's body for a closed year or a date outside the open years; null for any other error. */
export function closedYearResponse(error: unknown): NextResponse | null {
  if (!(error instanceof FiscalYearClosedError)) return null;
  return NextResponse.json({ ...error.body, success: false, message: error.message }, { status: error.status });
}

/** closedYearResponse, or 403 for a locked period. A closed year is also a TransactionLockError, so it is checked first. */
export function lockResponse(error: unknown): NextResponse | null {
  if (error instanceof TransactionLockError) return closedYearResponse(error) ?? NextResponse.json({ error: error.message }, { status: 403 });
  return null;
}
