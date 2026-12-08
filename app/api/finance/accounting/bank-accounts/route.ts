import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import BankAccount from "@/models/finance/BankAccount";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { BANK_ACCOUNT_TYPE } from "@/lib/constants/statuses";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";
import { accountErrorResponse, assertCodeInRange, assertCodeUniqueAcrossFields } from "@/lib/accounting/accountLifecycle";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId)
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  const accounts = await BankAccount.find({ tenantId: session.user.tenantId })
    .populate("glAccountId", "accountName name accountCode code")
    .populate("userIds", "name email")
    .sort({ isPrimary: -1, createdAt: -1 })
    .lean();

  return NextResponse.json({ success: true, data: accounts });
}

/**
 * Creates a manually-added bank/credit-card account and links it to a new
 * (or existing, by name) Chart of Accounts entry under the "Bank" or
 * "Credit Card" AccountType — mirroring how adding a bank account in Zoho
 * Books also creates the corresponding GL account.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId)
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  try {
    const body = await req.json();
    const tenantId = session.user.tenantId;

    if (!body.accountName || !body.currency) {
      return NextResponse.json({ success: false, message: "Account Name and Currency are required" }, { status: 400 });
    }

    const accountType = body.accountType === BANK_ACCOUNT_TYPE.CREDIT_CARD ? BANK_ACCOUNT_TYPE.CREDIT_CARD : BANK_ACCOUNT_TYPE.BANK;
    const glTypeName = accountType === BANK_ACCOUNT_TYPE.CREDIT_CARD ? "Credit Card" : "Bank";
    const accountClass = accountType === BANK_ACCOUNT_TYPE.CREDIT_CARD ? "borrowing" : "bank";
    const accountName = String(body.accountName).trim();
    const accountCode = body.accountCode ? String(body.accountCode).trim() : undefined;

    // ACC-02: optional legacy AccountType link if one exists; pack-seeded workspaces create Bank GL accounts by class directly.
    const glType = await AccountType.findOne({ tenantId, name: glTypeName });

    let glAccount = await Account.findOne({ tenantId, $or: [{ accountName }, { name: accountName }] });
    if (!glAccount) {
      if (accountCode) {
        assertCodeInRange(accountClass, accountCode);
        await assertCodeUniqueAcrossFields(tenantId, accountCode);
      }
      glAccount = await Account.create({
        tenantId,
        accountName,
        name: accountName,
        accountCode,
        code: accountCode,
        accountClass,
        classSource: "explicit",
        ...(glType ? { accountType: glType._id } : {}),
        description: body.description,
        createdBy: session.user.id,
        isActive: true,
      });
    }

    const doc = await BankAccount.create({
      tenantId,
      accountType,
      accountName,
      accountCode,
      currency: body.currency,
      accountNumber: body.accountNumber,
      bankName: body.bankName,
      ifsc: body.ifsc,
      userIds: body.userIds || [],
      description: body.description,
      isPrimary: !!body.isPrimary,
      glAccountId: glAccount._id,
      createdBy: session.user.id,
    });

    if (doc.isPrimary) {
      await BankAccount.updateMany({ tenantId, _id: { $ne: doc._id } }, { $set: { isPrimary: false } });
    }

    // Additive (docs/ai/BRIEF-08a-BATCH-G.md 0.5) — never throws back into this route.
    await safeEmitEvent(tenantId, "master_data.changed", { model: "BankAccount", id: String(doc._id), tenantId });

    return NextResponse.json({ success: true, data: doc }, { status: 201 });
  } catch (error: any) {
    const rule = accountErrorResponse(error);
    if (rule) return NextResponse.json({ success: false, message: rule.body.error, ...rule.body }, { status: rule.status });
    if (error.code === 11000) {
      return NextResponse.json({ success: false, message: "An account with this name or code already exists" }, { status: 409 });
    }
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
