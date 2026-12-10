/**
 * Account lifecycle rules (PRD §66.2 as superseded by §67.2, ticket ACC-03). The accounts API routes
 * and the accounts import call these; the model only derives fields (ACC-02).
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { getAccountClass, isAccountClassId, type AccountClassId } from "./classes/registry";
import { inferAccountClass } from "./classes/inferFromLegacy";
import { classifyAccountName } from "./classes/classificationRules";

export class AccountRuleError extends Error {
  constructor(readonly code: string, readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

const MAX_DEPTH = 6;

/** Maps a lifecycle or model validation error to an HTTP answer; null for anything else. */
export function accountErrorResponse(error: unknown): { status: number; body: { error: string; code: string } & Record<string, unknown> } | null {
  if (error instanceof AccountRuleError) return { status: error.status, body: { error: error.message, code: error.code, ...error.details } };
  if (error instanceof mongoose.Error.ValidationError) {
    const classError = error.errors.accountClass;
    if (classError?.message === "ACCOUNT_CLASS_REQUIRED") {
      return { status: 422, body: { error: "Choose an account class (or an account type that names one)", code: "ACCOUNT_CLASS_REQUIRED" } };
    }
    return { status: 422, body: { error: error.message, code: "VALIDATION_FAILED" } };
  }
  return null;
}

/** The class a request asks for: an explicit class, else one inferred from the AccountType it picks. */
export async function requestedClass(
  tenantId: string,
  input: { accountClass?: unknown; accountType?: unknown; name?: string },
): Promise<{ accountClass: AccountClassId; classSource: "explicit" | "inferred_type" | "inferred_name" }> {
  if (input.accountClass !== undefined && input.accountClass !== null && input.accountClass !== "") {
    if (!isAccountClassId(input.accountClass)) throw new AccountRuleError("ACCOUNT_CLASS_INVALID", 422, "Unknown account class");
    return { accountClass: input.accountClass, classSource: "explicit" };
  }
  const type = mongoose.isValidObjectId(input.accountType)
    ? await AccountType.findOne({ _id: input.accountType, tenantId }).select("name segment").lean<{ name?: string; segment?: string }>()
    : null;
  const inferred = type ? inferAccountClass({ typeName: type.name, typeSegment: type.segment, name: input.name }) : null;
  // AC-COA-AD-02: nothing saves without a class; the classificationRules proposal is shown for a person to confirm.
  if (!inferred) throw new AccountRuleError("ACCOUNT_CLASS_REQUIRED", 422, "Choose an account class (or an account type that names one)", { proposal: classifyAccountName(input.name ?? "") });
  return { accountClass: inferred.accountClass, classSource: inferred.source === "name" ? "inferred_name" : "inferred_type" };
}

/** A code, when given, is 6 digits inside one of the class's 2-digit blocks (§67.3). */
export function assertCodeInRange(accountClass: AccountClassId, code: unknown) {
  if (code === undefined || code === null || code === "") return;
  const value = String(code).trim();
  const blocks = getAccountClass(accountClass).codeBlocks;
  if (!/^\d{6}$/.test(value) || (blocks.length > 0 && !blocks.includes(value.slice(0, 2)))) {
    const where = blocks.length ? ` starting with ${blocks.join(" or ")}` : "";
    throw new AccountRuleError("CODE_OUT_OF_RANGE", 422, `Account code must be 6 digits${where}`);
  }
}

/** Gate 1 (C4/C6): no code may be reused across `code` and `accountCode` inside the same workspace. */
export async function assertCodeUniqueAcrossFields(
  tenantFilter: string | Record<string, unknown>,
  code: unknown,
  excludeId?: unknown,
) {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) return;
  const query: Record<string, unknown> = {
    tenantId: tenantFilter,
    $or: [{ code: trimmed }, { accountCode: trimmed }],
  };
  if (excludeId) query._id = { $ne: excludeId };
  if (await Account.exists(query)) {
    throw new AccountRuleError("DUPLICATE_CODE", 400, `Account code "${trimmed}" already exists in this workspace`);
  }
}

/**
 * The parent must be a group account of this workspace, of the same statement group, at most 6 levels
 * deep, and never the account itself or one of its descendants.
 * shortcut: a group's statement group is read from its existing posting children (groups carry no
 * element until COA-02 gives them one); an empty root group accepts any child.
 */
export async function assertParentValid(opts: {
  tenantFilter: unknown;
  parentId: unknown;
  element: string | null | undefined;
  selfId?: unknown;
  status: number;
}) {
  const invalid = (msg: string) => new AccountRuleError("PARENT_INVALID", opts.status, msg);
  if (!mongoose.isValidObjectId(opts.parentId)) throw invalid("Parent account not found");
  const parent = await Account.findOne({ _id: opts.parentId, tenantId: opts.tenantFilter }).select("accountClass parentId parentAccountId").lean();
  if (!parent) throw invalid("Parent account not found");
  if (parent.accountClass !== "group") throw invalid("The parent must be a group account");

  let cursor: { _id: unknown; parentId?: unknown; parentAccountId?: unknown } | null = parent;
  for (let depth = 1; cursor; depth++) {
    if (opts.selfId && String(cursor._id) === String(opts.selfId)) throw invalid("An account cannot sit under itself");
    if (depth >= MAX_DEPTH) throw invalid(`Groups nest at most ${MAX_DEPTH} levels`);
    const up = cursor.parentId || cursor.parentAccountId;
    cursor = up
      ? await Account.findOne({ _id: up, tenantId: opts.tenantFilter }).select("parentId parentAccountId").lean()
      : null;
  }

  if (opts.element) {
    const sibling = await Account.findOne({
      tenantId: opts.tenantFilter,
      $or: [{ parentId: parent._id }, { parentAccountId: parent._id }],
      element: { $nin: [null, opts.element] },
      ...(opts.selfId ? { _id: { $ne: opts.selfId } } : {}),
    }).select("_id").lean();
    if (sibling) throw invalid("The parent group holds accounts of another statement group");
  }
}

/** Any journal (draft or posted) that has a line on the account. */
export async function accountHasLines(tenantId: string, accountId: unknown, postedOnly = false) {
  return Boolean(await JournalEntry.exists({
    tenantId,
    "lineIds.accountId": accountId,
    ...(postedOnly ? { status: DOCUMENT_STATUS.POSTED } : {}),
  }));
}

/** Posted debit minus credit on the account. */
export async function postedBalance(tenantId: string, accountId: unknown): Promise<number> {
  const id = new mongoose.Types.ObjectId(String(accountId));
  const [row] = await JournalEntry.aggregate([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": id } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": id } },
    { $group: { _id: null, net: { $sum: { $subtract: [{ $ifNull: ["$lineIds.debit", 0] }, { $ifNull: ["$lineIds.credit", 0] }] } } } },
  ]);
  return Math.round((row?.net ?? 0) * 100) / 100;
}

/** Class and code are fixed once an account has posted lines, and always on locked system accounts. */
export async function assertIdentityChangeAllowed(
  tenantId: string,
  account: { _id: unknown; isLocked?: boolean; firstPostedAt?: Date | null },
  field: "class" | "code",
) {
  const code = field === "class" ? "CLASS_LOCKED" : "CODE_LOCKED";
  if (account.isLocked) throw new AccountRuleError(code, 409, `The ${field} of a locked system account cannot change`);
  if (account.firstPostedAt || (await accountHasLines(tenantId, account._id, true))) {
    throw new AccountRuleError(
      code,
      409,
      field === "class"
        ? "This account has postings, so its class is fixed. Create a new account and move the balance with a reclassification journal"
        : "This account has postings, so its code is fixed",
    );
  }
}
