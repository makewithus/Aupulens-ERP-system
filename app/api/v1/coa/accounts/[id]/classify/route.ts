import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import { classifyAccountName, deriveTaxonomy } from "@/lib/accounting/classes/classificationRules";
import { isAccountClassId } from "@/lib/accounting/classes/registry";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/**
 * §62.5.2 / AC-COA-AD-02 coa.classify_account: taxonomy, statement lines per layout, confidence and reasons for one
 * account from its name (and optional `context` text), by the pack's classificationRules; no model call, writes
 * nothing (a class change goes through the account PATCH). `current` is the account's stored taxonomy, if any.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Account not found.", code: "ACCOUNT_NOT_FOUND" }, { status: 404 });
    const body = (await req.json().catch(() => ({}))) as { context?: unknown } | null;
    const context = body?.context ?? "";
    if (typeof context !== "string" || context.length > 500) return NextResponse.json({ error: "context must be text of at most 500 characters.", code: "INVALID_CONTEXT" }, { status: 400 });
    await connectDB();
    const account = await Account.findOne({ _id: id, tenantId: user.tenantId }, "name accountName accountClass subtype").lean<{ name?: string; accountName?: string; accountClass?: string; subtype?: string }>();
    if (!account) return NextResponse.json({ error: "Account not found.", code: "ACCOUNT_NOT_FOUND" }, { status: 404 });
    const proposal = classifyAccountName(account.accountName || account.name || "", context);
    const current = isAccountClassId(account.accountClass) && account.accountClass !== "group" ? deriveTaxonomy(account.accountClass, account.subtype ?? null) : null;
    return NextResponse.json({
      success: true,
      data: { accountId: id, proposal, current, ...(proposal ? {} : { reasons: ["No classification rule fits this name; a person chooses the class."] }) },
    });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/coa/accounts/[id]/classify");
  }
}
