/**
 * For mocked route tests (no database): replaces lib/accounting/accountRoles.ts with a fixed role → account
 * table. Use inside a vi.mock factory:
 *   vi.mock("@/lib/accounting/accountRoles", async () =>
 *     (await import("../setup/mockAccountRoles")).mockAccountRoles({ ar_control: { _id: "acc_ar", name: "AR" } }));
 * A role missing from the table is refused like the real module (ROLE_NOT_SET).
 */
export function mockAccountRoles(table: Record<string, Record<string, unknown>>) {
  class AccountRoleError extends Error {
    readonly status = 422;
    constructor(readonly code: string, readonly role: string, message: string) {
      super(message);
    }
  }
  const find = (role: string) => table[role] ?? null;
  const get = (role: string) => {
    const account = find(role);
    if (!account) throw new AccountRoleError("ROLE_NOT_SET", role, `no account for role "${role}"`);
    return account;
  };
  return {
    AccountRoleError,
    getRoleAccount: async (_tenantId: string, role: string) => get(role),
    getRoleAccounts: async (_tenantId: string, roles: string[]) => Object.fromEntries(roles.map((r) => [r, get(r)])),
    findRoleAccount: async (_tenantId: string, role: string) => find(role),
    resolveRoleAccounts: async (_tenantId: string, roles: string[]) => new Map(roles.map((r) => [r, find(r)])),
  };
}
