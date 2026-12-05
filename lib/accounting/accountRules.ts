/**
 * Account lifecycle rules (PRD §66.2 / §67, tickets ACC-02 and ACC-03). Pure: the accounts API loads
 * the facts (existing account, its lines and balance, the parent) and asks these functions.
 */
import { ACCOUNT_CLASSES, isAccountClassId, type AccountClassId } from "@/lib/accounting/classes/registry";

/** Fields a client may set on create. Everything else (tenantId, lock, seeding, audit) stays server-side (AT-18). */
export const ACCOUNT_CREATE_FIELDS = ["accountName", "accountCode", "accountType", "accountClass", "parentAccountId", "description", "watchlist", "isGroup", "overdraftLimit"] as const;
/** Fields a client may change. */
export const ACCOUNT_UPDATE_FIELDS = [...ACCOUNT_CREATE_FIELDS, "isActive"] as const;
/** Seeded/locked system accounts: name and notes stay editable, everything else is fixed (§67.2). */
export const LOCKED_ACCOUNT_UPDATE_FIELDS = ["accountName", "description", "watchlist"] as const;

export type AccountRuleCode =
  | "ACCOUNT_CLASS_REQUIRED"
  | "INVALID_ACCOUNT_CLASS"
  | "PARENT_MISMATCH"
  | "CLASS_LOCKED"
  | "ACCOUNT_LOCKED"
  | "ACCOUNT_HAS_BALANCE"
  | "ACCOUNT_HAS_LINES";

export class AccountRuleError extends Error {
  constructor(public code: AccountRuleCode, message: string, public status = 400) {
    super(message);
  }
}

export function pick<T extends string>(body: Record<string, unknown>, fields: readonly T[]): Partial<Record<T, unknown>> {
  const out: Partial<Record<T, unknown>> = {};
  for (const f of fields) if (body && Object.hasOwn(body, f)) out[f] = body[f];
  return out;
}

/**
 * Resolves the class of an account being saved: an explicit `accountClass`, else the class implied by the
 * (legacy) account type the current form still sends. Throws when neither gives one (AT-11).
 */
export function resolveAccountClass(explicit: unknown, inferred: AccountClassId | null): AccountClassId {
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    if (!isAccountClassId(explicit)) throw new AccountRuleError("INVALID_ACCOUNT_CLASS", `"${String(explicit)}" is not an account class.`);
    return explicit;
  }
  if (inferred) return inferred;
  throw new AccountRuleError("ACCOUNT_CLASS_REQUIRED", "Choose what kind of account this is (its class) before saving.");
}

/** A child sits under a parent of the same element (an expense under an expense group). Parents without a class are not checked. */
export function assertParentFits(child: AccountClassId, parent: AccountClassId | null) {
  if (parent && ACCOUNT_CLASSES[parent].element !== ACCOUNT_CLASSES[child].element) {
    throw new AccountRuleError("PARENT_MISMATCH", `A ${ACCOUNT_CLASSES[child].label.toLowerCase()} account cannot sit under a ${ACCOUNT_CLASSES[parent].element.toLowerCase()} group.`);
  }
}

/**
 * Checks an update against the account's current state (AT-15, AT-17, deactivate at zero balance).
 * Returns the allowed `$set`.
 */
export function checkAccountUpdate(
  update: Record<string, unknown>,
  current: { isLocked?: boolean; accountClass: AccountClassId | null; hasLines: boolean; balanceMinor: number },
  nextClass: AccountClassId | null,
): Record<string, unknown> {
  if (current.isLocked) {
    const blocked = Object.keys(update).filter((k) => !(LOCKED_ACCOUNT_UPDATE_FIELDS as readonly string[]).includes(k));
    if (blocked.length) throw new AccountRuleError("ACCOUNT_LOCKED", `This is a locked system account; only its name and notes can change (not ${blocked.join(", ")}).`, 403);
  }
  if (current.hasLines && nextClass !== current.accountClass) {
    throw new AccountRuleError("CLASS_LOCKED", "This account already has entries, so its class cannot change. Post a reclassification journal to a new account instead.", 409);
  }
  if (update.isActive === false && current.balanceMinor !== 0) {
    throw new AccountRuleError("ACCOUNT_HAS_BALANCE", `This account has a balance of ${(current.balanceMinor / 100).toFixed(2)}. Move the balance to another account before deactivating it.`, 409);
  }
  return update;
}

export function assertDeletable(account: { isLocked?: boolean }, lineCount: number) {
  if (account.isLocked) throw new AccountRuleError("ACCOUNT_LOCKED", "Cannot delete a locked system account.", 403);
  if (lineCount > 0) {
    throw new AccountRuleError("ACCOUNT_HAS_LINES", `This account is used on ${lineCount} journal ${lineCount === 1 ? "entry" : "entries"} and cannot be deleted. Deactivate it once its balance is zero.`, 409);
  }
}
