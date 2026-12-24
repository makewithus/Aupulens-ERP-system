import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { AccountRoleError } from "@/lib/accounting/accountRoles";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { PaymentValidationError } from "@/lib/accounting/fxRate";
import { lockResponse } from "@/lib/accounting/lockResponse";
import { MoneyEntryError, parseMoneyInput, postMoneyEntry, previewMoneyEntry } from "@/lib/accounting/moneyEntry";
import { PostingRuleError } from "@/lib/accounting/posting";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * JRN-05: POST /api/finance/money-entries. `mode: "preview"` returns the entry, the open bills it settles and the balances
 * after it, and writes nothing. `mode: "post"` needs an `Idempotency-Key` header and posts it in one transaction.
 */
export const POST = withApiRoute({ roles: ["finance", "accountant", "admin", "master-admin"] }, async (req, ctx) => {
  await connectDB();
  try {
    const body = await req.json().catch(() => null);
    if (body?.mode !== "preview" && body?.mode !== "post") return NextResponse.json({ error: "mode must be preview or post." }, { status: 400 });
    const input = parseMoneyInput(body);
    if (body.mode === "preview") return NextResponse.json(await previewMoneyEntry(ctx.tenantId, input));
    const posted = await postMoneyEntry(ctx.tenantId, ctx.userId, input, req.headers.get("idempotency-key") ?? "");
    return NextResponse.json(posted, { status: posted.replayed ? 200 : 201 });
  } catch (error: any) {
    const locked = lockResponse(error);
    if (locked) return locked;
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof MoneyEntryError || error instanceof AccountRoleError || error instanceof PaymentValidationError || error instanceof FinancialTransactionError) {
      return NextResponse.json({ error: error.message, code: (error as { code?: string }).code }, { status: error.status });
    }
    if (error?.code === 11000) return NextResponse.json({ error: "This entry was already recorded. Reload and check before trying again.", code: "DUPLICATE" }, { status: 409 });
    console.error("money entry failed", error);
    return NextResponse.json({ error: "The entry was not recorded. Try again." }, { status: 500 });
  }
});
