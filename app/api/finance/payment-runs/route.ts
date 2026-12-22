import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import PaymentRun from "@/models/finance/PaymentRun";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { lockResponse } from "@/lib/accounting/lockResponse";
import { PaymentValidationError } from "@/lib/accounting/fxRate";
import {
  approvePaymentRun,
  createPaymentRun,
  PaymentRunError,
  settlePaymentRunFeedback,
} from "@/lib/accounting/paymentRuns";

const FINANCE_ROLES = ["admin", "master-admin", "finance", "accountant"] as const;

export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "finance", "accountant", "auditor", "owner"] },
  async (_req, ctx) => {
    await connectDB();
    const runs = await PaymentRun.find({ tenantId: ctx.tenantId })
      .select("-items.beneficiaryAccountEncrypted")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return NextResponse.json({ runs });
  },
);

export const POST = withApiRoute({ roles: FINANCE_ROLES }, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "create");
  try {
    if (action === "approve") {
      const run = await approvePaymentRun(ctx.tenantId, String(body?.runId ?? ""), ctx.userId, {
        confirmBankOverrides: body?.confirmBankOverrides === true,
      });
      return NextResponse.json({ run });
    }
    if (action === "feedback") {
      const run = await settlePaymentRunFeedback(
        ctx.tenantId,
        String(body?.runId ?? ""),
        Array.isArray(body?.feedback) ? body.feedback : [],
        ctx.userId,
        body?.date ? new Date(body.date) : undefined,
      );
      return NextResponse.json({ run });
    }
    const run = await createPaymentRun(ctx.tenantId, {
      billIds: Array.isArray(body?.billIds) ? body.billIds : [],
      bankAccountId: String(body?.bankAccountId ?? ""),
      createdBy: ctx.userId,
      fxRates: body?.fxRates && typeof body.fxRates === "object" ? body.fxRates : undefined,
      bankDetailsByParty: Array.isArray(body?.bankDetailsByParty) ? body.bankDetailsByParty : undefined,
    });
    return NextResponse.json({ run }, { status: 201 });
  } catch (err) {
    if (err instanceof PaymentRunError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    const refused = lockResponse(err);
    if (refused) return refused;
    if (err instanceof PaymentValidationError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
});

