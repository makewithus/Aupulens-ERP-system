/**
 * D13 (owner, 2026-12-09; Finance tech guide "Migration plan" M2/M3 and "Feature flags"):
 * per-tenant cut-over to the ACC-10 ledger store. Reports (COA-06) and the ACC-11 INV-3 alert read
 * `journal_lines` / `ledger_balances` only once `Organization.settings.ledger.v2.reports` is true.
 * New workspaces are created flagged; existing ones are flagged by `scripts/accounting/rebuild-ledger.ts`
 * after a batched rebuild passes INV-3.
 */
import Organization from "@/models/admin/Organization";
import { checkLedgerInvariants, type InvariantReport } from "@/lib/accounting/invariants";
import { rebuildLedgerStore, type RebuildLedgerResult } from "@/lib/accounting/ledgerStore";

export const LEDGER_V2_REPORTS = "settings.ledger.v2.reports";

/** True once the tenant's reports read the ledger store. Unflagged (and unknown) tenants read posted journals. */
export async function isLedgerV2Reports(tenantId: string): Promise<boolean> {
  return Boolean(await Organization.exists({ subdomain: tenantId, [LEDGER_V2_REPORTS]: true }));
}

type Inv3Summary = {
  ok: boolean;
  entryLineCount: number;
  lineCount: number;
  balanceLineCount: number;
  journalVsLinesDiffs: number;
  linesVsBalancesDiffs: number;
};

export type LedgerCutoverReport = {
  tenantId: string;
  dryRun: boolean;
  organizationFound: boolean;
  flagBefore: boolean;
  flagAfter: boolean;
  inv3Before: Inv3Summary;
  rebuild: RebuildLedgerResult | null;
  inv3After: Inv3Summary | null;
  /** Reported, not blocking: legacy entries may be out by a paisa (F1/F15); the rebuild never changes them. */
  inv1After: InvariantReport["inv1"] | null;
};

const summarize = (r: InvariantReport): Inv3Summary => ({
  ok: r.inv3.ok,
  entryLineCount: r.inv3.entryLineCount,
  lineCount: r.inv3.lineCount,
  balanceLineCount: r.inv3.balanceLineCount,
  journalVsLinesDiffs: r.inv3.journalVsLinesDiffs.length,
  linesVsBalancesDiffs: r.inv3.linesVsBalancesDiffs.length,
});

/**
 * Dry run (default): reports drift between posted journals and the ledger store; writes nothing.
 * Apply: batched rebuild (no whole-tenant transaction), INV-3 must pass, then the flag is set.
 * Throws, leaving the flag unchanged, when the tenant has no organisation or INV-3 fails after the rebuild.
 */
export async function cutOverTenantLedger(
  tenantId: string,
  opts: { apply?: boolean; batchSize?: number } = {},
): Promise<LedgerCutoverReport> {
  const org = await Organization.findOne({ subdomain: tenantId }, LEDGER_V2_REPORTS).lean<{
    settings?: { ledger?: { v2?: { reports?: boolean } } };
  }>();
  const flagBefore = org?.settings?.ledger?.v2?.reports === true;
  const inv3Before = summarize(await checkLedgerInvariants(tenantId));
  const report: LedgerCutoverReport = {
    tenantId,
    dryRun: !opts.apply,
    organizationFound: Boolean(org),
    flagBefore,
    flagAfter: flagBefore,
    inv3Before,
    rebuild: null,
    inv3After: null,
    inv1After: null,
  };
  if (!opts.apply) return report;
  if (!org) throw new Error(`No organisation with subdomain "${tenantId}": cannot set ${LEDGER_V2_REPORTS}.`);

  report.rebuild = await rebuildLedgerStore(tenantId, { transactional: false, batchSize: opts.batchSize });
  const after = await checkLedgerInvariants(tenantId);
  report.inv3After = summarize(after);
  report.inv1After = after.inv1;
  if (!after.inv3.ok) {
    throw new Error(
      `INV-3 failed after rebuild on tenant "${tenantId}" (${report.inv3After.journalVsLinesDiffs} journal/lines and ` +
        `${report.inv3After.linesVsBalancesDiffs} lines/balances bucket diffs; a posting may have landed mid-rebuild). ` +
        `${LEDGER_V2_REPORTS} left unchanged; rerun.`,
    );
  }
  await Organization.updateOne({ subdomain: tenantId }, { $set: { [LEDGER_V2_REPORTS]: true } });
  report.flagAfter = true;
  return report;
}
