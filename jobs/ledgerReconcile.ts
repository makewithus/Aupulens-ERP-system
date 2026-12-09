import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import { reconcileTenantLedger } from "@/lib/accounting/ledgerReconcile";

export type LedgerReconcileJobSummary = {
  tenantsChecked: number;
  okCount: number;
  mismatchedTenants: string[];
  /** D13: tenants not cut over yet (INV-3 not enforced; run scripts/accounting/rebuild-ledger.ts). */
  notCutOverTenants: string[];
  alertsRaised: number;
  alertsResolved: number;
  errors: string[];
};

/**
 * ACC-11 nightly ledger reconciliation job.
 * Verifies `ledger_balances === journal_lines === posted JournalEntry` across all active
 * tenants (and any specified subset) and raises CRITICAL PlatformAlerts on drift.
 */
export async function runLedgerReconcileJob(options: {
  tenantIds?: string[];
  emitAlerts?: boolean;
  budgetMs?: number;
} = {}): Promise<LedgerReconcileJobSummary> {
  const startTime = Date.now();
  const budgetMs = options.budgetMs ?? 200_000;
  await connectDB();

  let targetTenants: string[];
  if (options.tenantIds && options.tenantIds.length > 0) {
    targetTenants = [...new Set(options.tenantIds.filter(Boolean))];
  } else {
    const orgs = await Organization.find({}, "subdomain").lean<Array<{ subdomain?: string }>>();
    targetTenants = [...new Set(orgs.map((o) => o.subdomain).filter((s): s is string => Boolean(s)))];
  }

  const summary: LedgerReconcileJobSummary = {
    tenantsChecked: 0,
    okCount: 0,
    mismatchedTenants: [],
    notCutOverTenants: [],
    alertsRaised: 0,
    alertsResolved: 0,
    errors: [],
  };

  for (const tenantId of targetTenants) {
    if (Date.now() - startTime > budgetMs) break;
    try {
      const res = await reconcileTenantLedger(tenantId, { emitAlerts: options.emitAlerts });
      summary.tenantsChecked += 1;
      if (res.ok) summary.okCount += 1;
      else summary.mismatchedTenants.push(tenantId);
      if (!res.ledgerStoreActive) summary.notCutOverTenants.push(tenantId);
      if (res.alertAction === "raised") summary.alertsRaised += 1;
      if (res.alertAction === "resolved") summary.alertsResolved += 1;
    } catch (err) {
      summary.errors.push(
        `${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return summary;
}

