import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { inferLegacyAccountClass, isAccountClassId, type AccountClassId } from "@/lib/accounting/classes/registry";
import {
  ACCOUNT_UPDATE_FIELDS,
  AccountRuleError,
  assertDeletable,
  assertParentFits,
  checkAccountUpdate,
  pick,
  resolveAccountClass,
} from "@/lib/accounting/accountRules";
import { accountActivity } from "@/lib/accounting/postingGuardRunner";

const ruleError = (error: unknown) =>
  error instanceof AccountRuleError ? NextResponse.json({ error: error.message, code: error.code }, { status: error.status }) : null;

/** Stored class, or the one its legacy type implies (until ACC-07 has classified every account). */
async function classOf(account: any, tenantId: string): Promise<AccountClassId | null> {
  if (isAccountClassId(account.accountClass)) return account.accountClass;
  const type: any = account.accountType ? await AccountType.findOne({ _id: account.accountType, tenantId }).lean() : null;
  return inferLegacyAccountClass({ account_type: account.account_type, segment: type?.segment, name: account.accountName || account.name });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

    // ACC-03: allow-list. tenantId, _id, createdBy and isLocked are never client-writable (AT-17, AT-18).
    const update = pick(await request.json(), ACCOUNT_UPDATE_FIELDS) as Record<string, any>;
    if (update.accountCode === "" || update.accountCode === null) delete update.accountCode;

    const existing: any = await Account.findOne({ _id: id, tenantId }).lean();
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const currentClass = await classOf(existing, tenantId);
    let nextClass = currentClass;
    if ("accountClass" in update || "accountType" in update) {
      let type: any = null;
      if (update.accountType) {
        type = mongoose.isValidObjectId(update.accountType) ? await AccountType.findOne({ _id: update.accountType, tenantId }).lean() : null;
        if (!type) return NextResponse.json({ error: "Account type not found", code: "INVALID_ACCOUNT_TYPE" }, { status: 400 });
      }
      const typeChanged = type && String(type._id) !== String(existing.accountType);
      nextClass = resolveAccountClass(
        update.accountClass ?? (typeChanged ? undefined : currentClass),
        typeChanged ? inferLegacyAccountClass({ segment: type.segment, name: `${type.name} ${update.accountName ?? existing.accountName ?? ""}` }) : currentClass,
      );
      update.accountClass = nextClass;
    }

    if (update.parentAccountId) {
      const parent: any = mongoose.isValidObjectId(update.parentAccountId) && String(update.parentAccountId) !== id
        ? await Account.findOne({ _id: update.parentAccountId, tenantId }).lean()
        : null;
      if (!parent) return NextResponse.json({ error: "Parent account not found", code: "PARENT_MISMATCH" }, { status: 400 });
      if (nextClass) assertParentFits(nextClass, await classOf(parent, tenantId));
    }

    // The edit form resends every field; unchanged ones are not edits (a rename of a locked account must pass).
    for (const k of Object.keys(update)) {
      if (k !== "accountClass" && String(update[k] ?? "") === String(existing[k] ?? "")) delete update[k];
    }
    if (update.accountClass === currentClass && existing.accountClass === currentClass) delete update.accountClass;

    const needsActivity = nextClass !== currentClass || update.isActive === false;
    const activity = needsActivity ? await accountActivity(tenantId, id) : { lineCount: 0, balanceMinor: 0 };
    checkAccountUpdate(update, { isLocked: existing.isLocked, accountClass: currentClass, hasLines: activity.lineCount > 0, balanceMinor: activity.balanceMinor }, nextClass);
    if ("isActive" in update) update.status = update.isActive === false ? "inactive" : "active";

    const account = await Account.findOneAndUpdate({ _id: id, tenantId }, { $set: update }, { new: true });
    if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });

    return NextResponse.json({ account });
  } catch (error: any) {
    const rule = ruleError(error);
    if (rule) return rule;
    if (error.code === 11000) {
      return NextResponse.json({ error: "Account with this name or code already exists" }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const account = await Account.findOne({ _id: id, tenantId });
    if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });
    // AT-16: an account with journal lines (any status) is never deleted; deleting one orphaned its lines and unbalanced the TB.
    assertDeletable(account, (await accountActivity(tenantId, id)).lineCount);
    if (await Account.exists({ tenantId, parentAccountId: id })) {
      return NextResponse.json({ error: "This account has child accounts. Move or delete them first.", code: "ACCOUNT_HAS_CHILDREN" }, { status: 409 });
    }

    await Account.deleteOne({ _id: id, tenantId });
    return NextResponse.json({ success: true });
  } catch (error) {
    const rule = ruleError(error);
    if (rule) return rule;
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
