import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { TransactionLockError } from "@/lib/accounting/transactionLock";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { PostingRuleError } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { BankMatchError, matchBankLine } from "@/lib/accounting/bankReconcile";

/** AIN-01: match a bank statement line with a journal line, in one transaction (lib/accounting/bankReconcile.ts). */
export async function PATCH(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { statementId, lineId, journalEntryId, journalLineId, difference } = await req.json();

    await dbConnect();
    const result = await matchBankLine({ tenantId, userId: session.user.id, statementId, lineId, journalEntryId, journalLineId, difference });
    return NextResponse.json(result);
  } catch (error: any) {
    if (error instanceof BankMatchError) return NextResponse.json({ error: error.message, code: error.code, ...error.details }, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
