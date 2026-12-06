import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { resolveMappedAccounts, type ResolvedAccountMapping } from "@/lib/aiRuntime/accountMapping/resolve";

/**
 * AI-11's first job (docs/ai/BRIEF-08a-BATCH-G.md, AI-11): "which accounts constitute inventory
 * for reporting, given no dedicated inventory account type and the `asset_current` bucket in
 * use?" **Chunk 8b (0.2)**: a hard-coded account code is a latent false-completion path for any
 * tenant whose Chart of Accounts doesn't use `"1300"` — `resolveMappedAccounts()` now checks
 * `models/ai/AiAccountMapping.ts` (role `"inventory"`) FIRST, so a human can override this
 * tenant-by-tenant; the heuristic below (the original Chunk 8a logic, unchanged) is only the
 * fallback when nothing is explicitly configured. This closes the question
 * `docs/ai/OPEN_QUESTIONS.md` #21 (AI-22's `inventory` reconciliation definition) and
 * #24 (AI-25's inventory-days gap) were both left waiting on.
 */

export interface InventoryAccountMapping {
  resolved: boolean;
  accounts: { id: string; code: string; name: string }[];
  basis: string;
}

export async function resolveInventoryAccountMapping(tenantId: string): Promise<InventoryAccountMapping> {
  return resolveMappedAccounts(tenantId, "inventory", () => resolveInventoryAccountHeuristic(tenantId));
}

// The heuristic is the inventory account role (ACC-08), the account lib/accounting/inventory.ts posts to; read-only.
const FALLBACK_TYPES = ["asset_current", "asset_non_current"];

async function resolveInventoryAccountHeuristic(tenantId: string): Promise<ResolvedAccountMapping> {
  await connectDB();
  const account = await findRoleAccount(tenantId, "inventory");
  if (account) {
    return { resolved: true, accounts: [{ id: String(account._id), code: account.code, name: account.name }], basis: `the "inventory" account role (code "${account.code}") — the same account lib/accounting/inventory.ts::postStockMoveAccounting() actually posts to` };
  }

  const accounts = await Account.find({ tenantId, account_type: { $in: FALLBACK_TYPES } }).select("_id code name account_type").lean();
  if (accounts.length > 0) {
    return {
      resolved: accounts.length === 1,
      accounts: accounts.map((a) => ({ id: String(a._id), code: a.code, name: a.name })),
      basis: accounts.length === 1
        ? `no inventory account role can be resolved; exactly one ${FALLBACK_TYPES.join("/")} account found, used unambiguously`
        : `no inventory account role can be resolved; ${accounts.length} ${FALLBACK_TYPES.join("/")} accounts exist, none can be picked unambiguously — this is exactly the AiCloseState/AI-22 "asset_current bucket" simplification (docs/ai/OPEN_QUESTIONS.md #21), now confirmed as the reason, not assumed`,
    };
  }

  return { resolved: false, accounts: [], basis: "no inventory account role and no account of the fallback account_type(s) exists for this tenant — cannot be determined without a product decision (set the inventory account role)" };
}
