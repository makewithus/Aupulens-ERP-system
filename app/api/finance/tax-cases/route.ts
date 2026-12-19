import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import TaxCase from "@/models/finance/TaxCase";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  assessTaxCase,
  createTaxCase,
  postTaxDemandPayment,
  resolveTaxCaseOutcome,
  TaxCaseError,
} from "@/lib/accounting/taxCases";

const FINANCE_ROLES = ["admin", "master-admin", "finance", "accountant"] as const;

export const GET = withApiRoute({ roles: [...FINANCE_ROLES, "auditor", "owner"] }, async (_req, ctx) => {
  await connectDB();
  const cases = await TaxCase.find({ tenantId: ctx.tenantId }).sort({ createdAt: -1 }).lean();
  return NextResponse.json({ cases });
});

export const POST = withApiRoute({ roles: FINANCE_ROLES }, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "create");
  try {
    if (action === "assess") {
      const updated = await assessTaxCase(ctx.tenantId, String(body?.caseId ?? ""), {
        probableTaxMinor: Number(body?.probableTaxMinor ?? 0),
        probablePenaltyMinor: body?.probablePenaltyMinor !== undefined ? Number(body.probablePenaltyMinor) : undefined,
        provisionExpenseAccountId: typeof body?.provisionExpenseAccountId === "string" ? body.provisionExpenseAccountId : undefined,
        provisionAccountId: typeof body?.provisionAccountId === "string" ? body.provisionAccountId : undefined,
        date: body?.date ? new Date(body.date) : undefined,
        userId: ctx.userId,
      });
      return NextResponse.json({ taxCase: updated });
    }
    if (action === "pay") {
      const out = await postTaxDemandPayment(ctx.tenantId, {
        taxCaseId: body?.taxCaseId,
        targetAccountId: String(body?.targetAccountId ?? ""),
        bankAccountId: String(body?.bankAccountId ?? ""),
        amountMinor: Number(body?.amountMinor ?? 0),
        kind: body?.kind === "drc03" ? "drc03" : "pre_deposit",
        date: body?.date ? new Date(body.date) : new Date(),
        userId: ctx.userId,
      });
      return NextResponse.json(out);
    }
    if (action === "resolve") {
      const out = await resolveTaxCaseOutcome(
        ctx.tenantId,
        String(body?.caseId ?? ""),
        body?.outcome === "won" ? "won" : "lost",
        {
          targetAccountId: String(body?.targetAccountId ?? ""),
          depositAccountId: String(body?.depositAccountId ?? ""),
          date: body?.date ? new Date(body.date) : new Date(),
          userId: ctx.userId,
        },
      );
      return NextResponse.json(out);
    }
    const created = await createTaxCase(ctx.tenantId, {
      caseNumber: String(body?.caseNumber ?? ""),
      authority: body?.authority === "INCOME_TAX" ? "INCOME_TAX" : "GST",
      periodLabel: String(body?.periodLabel ?? ""),
      noticeType: body?.noticeType ?? "scn",
      taxMinor: Number(body?.taxMinor ?? 0),
      interestMinor: Number(body?.interestMinor ?? 0),
      penaltyMinor: Number(body?.penaltyMinor ?? 0),
      replyDueDate: body?.replyDueDate ? new Date(body.replyDueDate) : undefined,
      notes: body?.notes,
      userId: ctx.userId,
    });
    return NextResponse.json({ taxCase: created }, { status: 201 });
  } catch (err) {
    if (err instanceof TaxCaseError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    throw err;
  }
});

