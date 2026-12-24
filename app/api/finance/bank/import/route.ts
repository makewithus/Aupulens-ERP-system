import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import BankStatement from "@/models/finance/BankStatement";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";
import { checkBalance, StatementError } from "@/lib/connect/connectors/bank_statement/normalize";
import { parseMoney } from "@/lib/parse/money";
import { applyBankRules } from "@/lib/accounting/bankRules";

/** Rupees as the screen sends them → exact paise; anything unreadable or past 2 decimals throws. */
const paise = (v: unknown, what: string) => {
  try {
    return Number(parseMoney(v ?? 0)?.minor ?? 0);
  } catch {
    throw new StatementError(`${what}: "${String(v)}" is not an amount in rupees and paise.`);
  }
};
const day = (v: unknown, what: string) => {
  const d = new Date(String(v ?? ""));
  if (Number.isNaN(d.getTime())) throw new StatementError(`${what}: "${String(v ?? "")}" is not a date.`);
  return d.toISOString().slice(0, 10);
};

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const body = await req.json(); // UI sends normalized JSON from CSV/Excel

    // MIG-13: the INT-10 statement rule (opening + lines = closing, in paise) before anything is written.
    try {
      const h = body?.header ?? {};
      const lines = Array.isArray(body?.lineIds) ? body.lineIds : [];
      checkBalance({
        format: "manual", currency: "INR", openingMinor: paise(h.balance_start, "Opening balance"), closingMinor: paise(h.balance_end_real, "Closing balance"),
        lines: lines.map((l: { date?: unknown; amount?: unknown }, i: number) => ({ date: day(l?.date, `Line ${i + 1}`), amountMinor: paise(l?.amount, `Line ${i + 1}`), balanceMinor: null, narration: "", ref: "" })),
      });
    } catch (e) {
      if (e instanceof StatementError) return NextResponse.json({ error: e.message, code: "STATEMENT_UNBALANCED" }, { status: 422 });
      throw e;
    }

    await dbConnect();

    // Create a new bank statement
    const statement = new BankStatement({
      ...body,
      // Only a match reconciles a line, never the upload.
      lineIds: (body.lineIds ?? []).map((l: Record<string, unknown>) => ({ ...l, isReconciled: false, journalEntryId: undefined })),
      tenantId,
    });

    await statement.save();

    // Additive (docs/ai/BRIEF-02-BATCH-A.md B.2) — never throws back into this route.
    await safeEmitEvent(tenantId, "bank.transaction.imported", {
      bankStatementId: String(statement._id),
      actingUserId: (session.user as any).id,
    });

    // The statement stays imported whatever a rule does; a line that could not post says why and waits for a person.
    const bankRules = await applyBankRules(tenantId, statement._id, (session.user as any).id);
    const saved = bankRules.posted ? await BankStatement.findOne({ _id: statement._id, tenantId }) : statement;
    return NextResponse.json({ ...(saved ?? statement).toObject(), bankRules });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
