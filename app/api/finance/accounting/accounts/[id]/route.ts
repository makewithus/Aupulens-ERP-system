import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import {
  AccountRuleError,
  accountErrorResponse,
  accountHasLines,
  assertCodeInRange,
  assertCodeUniqueAcrossFields,
  assertIdentityChangeAllowed,
  assertParentValid,
  postedBalance,
  requestedClass,
} from "@/lib/accounting/accountLifecycle";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { accountSnapshot, appendAudit, userActor } from "@/lib/audit/chain";
import { hasPermission } from "@/lib/platform/access/permissions";

const coaForbidden = () => NextResponse.json({ error: "finance.coa.edit permission required", code: "FORBIDDEN" }, { status: 403 });

const STATUSES = ["active", "inactive", "archived"];

// ACC-03 (§66.2/§67.2): PATCH takes only these fields. Anything else (tenantId, _id, createdBy, derived
// class fields, firstPostedAt...) is ignored; isLocked changes only through a platform migration.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    if (!hasPermission(session.user as { role?: string; permissions?: unknown }, "finance.coa.edit")) return coaForbidden(); // SEC-01
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const body = await request.json();

    const account = await Account.findOne({ _id: id, tenantId });
    if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const before = accountSnapshot(account.toObject());

    if (body.isLocked !== undefined && Boolean(body.isLocked) !== Boolean(account.isLocked)) {
      throw new AccountRuleError("ACCOUNT_LOCKED", 403, "Account locks change only through a platform migration");
    }

    // Class: an explicit class, or the class the newly picked account type names.
    const classChanged =
      (body.accountClass != null && body.accountClass !== "" && body.accountClass !== account.accountClass) ||
      (body.accountType != null && body.accountType !== "" && String(body.accountType) !== String(account.accountType ?? ""));
    if (classChanged) {
      const next = await requestedClass(tenantId, {
        accountClass: body.accountClass,
        accountType: body.accountType,
        name: body.accountName ?? account.accountName ?? account.name,
      });
      if (next.accountClass !== account.accountClass) {
        await assertIdentityChangeAllowed(tenantId, account, "class");
        account.accountClass = next.accountClass;
        account.classSource = next.classSource;
      }
      if (mongoose.isValidObjectId(body.accountType)) account.accountType = body.accountType;
    }

    const nextCodeRaw = body.accountCode ?? body.code;
    const currentCode = account.accountCode ?? account.code ?? "";
    if (nextCodeRaw && String(nextCodeRaw).trim() !== currentCode) {
      const code = String(nextCodeRaw).trim();
      await assertIdentityChangeAllowed(tenantId, account, "code");
      if (account.accountClass) assertCodeInRange(account.accountClass, code);
      await assertCodeUniqueAcrossFields(tenantId, code, account._id);
      account.accountCode = code;
      account.code = code;
    } else if (classChanged && account.accountClass && currentCode && /^\d{6}$/.test(currentCode)) {
      assertCodeInRange(account.accountClass, currentCode);
    }

    if (body.parentAccountId !== undefined && String(body.parentAccountId ?? "") !== String(account.parentAccountId ?? "")) {
      if (body.parentAccountId) {
        await assertParentValid({
          tenantFilter: tenantId,
          parentId: body.parentAccountId,
          element: account.accountClass ? getAccountClass(account.accountClass).element : account.element,
          selfId: account._id,
          status: 400,
        });
        account.parentAccountId = body.parentAccountId;
      } else {
        account.parentAccountId = undefined;
      }
    }

    const nextNameRaw = body.accountName ?? body.name;
    if (typeof nextNameRaw === "string" && nextNameRaw.trim()) {
      account.accountName = nextNameRaw.trim();
      account.name = nextNameRaw.trim();
    }
    if (body.description !== undefined) account.description = typeof body.description === "string" ? body.description : undefined;
    if (body.watchlist !== undefined) account.watchlist = body.watchlist === true;

    // Status: inactive takes no new lines (allowed any time, with a warning when the balance is not zero);
    // archived needs a zero balance.
    let status: string | undefined;
    if (typeof body.status === "string") {
      if (!STATUSES.includes(body.status)) return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      status = body.status;
    } else if (typeof body.isActive === "boolean") {
      status = body.isActive ? "active" : "inactive";
    }
    let warning: string | undefined;
    if (status && status !== account.status) {
      if (status !== "active") {
        const balance = await postedBalance(tenantId, account._id);
        if (balance !== 0 && status === "archived") {
          throw new AccountRuleError("ACCOUNT_HAS_BALANCE", 409, "Only an account with a zero balance can be archived");
        }
        if (balance !== 0) warning = `This account still has a balance of ${balance}`;
      }
      account.status = status;
      account.isActive = status === "active";
    }

    await account.save();
    await appendAudit({ tenantId, objectType: "account", objectId: account._id, action: "update", fromState: String(before?.status ?? "active"), toState: account.status ?? "active", actor: userActor(session.user), before, after: accountSnapshot(account) });
    return NextResponse.json({ account, ...(warning ? { warning } : {}) });
  } catch (error: any) {
    const rule = accountErrorResponse(error);
    if (rule) return NextResponse.json(rule.body, { status: rule.status });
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
    if (!hasPermission(session.user as { role?: string; permissions?: unknown }, "finance.coa.edit")) return coaForbidden(); // SEC-01
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const account = await Account.findOne({ _id: id, tenantId });
    if (!account) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (account.isLocked) return NextResponse.json({ error: "Cannot delete locked account" }, { status: 400 });
    // shortcut: checks journal lines only; documents that name the account (bills, products) are not
    // scanned yet, add that with the COA-07 account page.
    if (account.firstPostedAt || (await accountHasLines(tenantId, account._id))) {
      return NextResponse.json(
        { error: "This account has journal lines; archive it instead", code: "ACCOUNT_HAS_LINES" },
        { status: 409 },
      );
    }

    await Account.deleteOne({ _id: id, tenantId });
    await appendAudit({ tenantId, objectType: "account", objectId: account._id, action: "delete", toState: "deleted", actor: userActor(session.user), before: accountSnapshot(account) });
    return NextResponse.json({ success: true });
  } catch (error) {
    const rule = accountErrorResponse(error);
    if (rule) return NextResponse.json(rule.body, { status: rule.status });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
