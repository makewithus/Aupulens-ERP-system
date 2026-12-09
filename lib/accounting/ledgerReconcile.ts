import connectDB from "@/lib/db";
import { checkLedgerInvariants, type InvariantReport } from "@/lib/accounting/invariants";
import { emitPlatformAlert } from "@/lib/platform/alerts/emit";
import { hasUnresolvedAlert, resolveAlertsForKey } from "@/lib/platform/alerts/conditions";
import { PLATFORM_ALERT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";

export type LedgerReconcileResult = {
  tenantId: string;
  ok: boolean;
  /** D13: INV-3 is enforced only once the tenant is cut over (`settings.ledger.v2.reports`). */
  ledgerStoreActive: boolean;
  alertAction: "raised" | "deduped" | "resolved" | "none";
  mismatchReasons: string[];
  report: InvariantReport;
};

/**
 * ACC-11: Reconcile posted `JournalEntry` rows, `journal_lines`, and `ledger_balances`
 * for one tenant in integer paise. Raises (or dedupes) a CRITICAL PlatformAlert on
 * discrepancy and auto-resolves the alert once the tenant reconciles cleanly.
 */
export async function reconcileTenantLedger(
  tenantId: string,
  options: { emitAlerts?: boolean } = {},
): Promise<LedgerReconcileResult> {
  await connectDB();
  const report = await checkLedgerInvariants(tenantId);
  // F16/D13: before cut-over the ledger store lacks pre-ACC-10 history by design, so INV-3 would always fail.
  const ledgerStoreActive = await isLedgerV2Reports(tenantId);

  const mismatchReasons: string[] = [];
  if (!report.inv1.ok) {
    mismatchReasons.push(
      `INV-1 unbalanced posted entries (${report.inv1.unbalancedEntries.length} entries, diff=${report.inv1.tenantDiffMinor} paise)`,
    );
  }
  if (ledgerStoreActive && !report.inv3.ok) {
    if (report.inv3.journalVsLinesDiffs.length > 0 || report.inv3.entryDebitMinor !== report.inv3.lineDebitMinor || report.inv3.entryCreditMinor !== report.inv3.lineCreditMinor || report.inv3.entryLineCount !== report.inv3.lineCount) {
      mismatchReasons.push(
        `INV-3 JournalEntry!=journal_lines (${report.inv3.journalVsLinesDiffs.length} bucket diffs)`,
      );
    }
    if (report.inv3.linesVsBalancesDiffs.length > 0 || report.inv3.lineDebitMinor !== report.inv3.balanceDebitMinor || report.inv3.lineCreditMinor !== report.inv3.balanceCreditMinor || report.inv3.lineCount !== report.inv3.balanceLineCount) {
      mismatchReasons.push(
        `INV-3 journal_lines!=ledger_balances (${report.inv3.linesVsBalancesDiffs.length} bucket diffs)`,
      );
    }
  }
  if (!report.inv2.ok && report.inv2.unclassifiedAccounts.length === 0) {
    mismatchReasons.push(
      `INV-2 accounting equation mismatch (A=${report.inv2.assetsMinor}, L+E+P=${report.inv2.liabilitiesMinor + report.inv2.equityMinor + report.inv2.profitMinor})`,
    );
  }

  const ok = mismatchReasons.length === 0;
  let alertAction: LedgerReconcileResult["alertAction"] = "none";

  if (options.emitAlerts !== false) {
    const dedupeKey = `ledger-reconcile:${tenantId}`;
    if (!ok) {
      const alreadyOpen = await hasUnresolvedAlert(
        PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
        dedupeKey,
      );
      if (alreadyOpen) {
        alertAction = "deduped";
      } else {
        await emitPlatformAlert({
          tenantId,
          alertType: PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
          severity: PLATFORM_SEVERITY.CRITICAL,
          message: `Ledger reconciliation mismatch for tenant "${tenantId}": ${mismatchReasons.join("; ")}`,
          metadata: {
            dedupeKey,
            tenantId,
            mismatchReasons,
            unbalancedEntryCount: report.inv1.unbalancedEntries.length,
            tenantDiffMinor: report.inv1.tenantDiffMinor,
            entryDebitMinor: report.inv3.entryDebitMinor,
            entryCreditMinor: report.inv3.entryCreditMinor,
            lineDebitMinor: report.inv3.lineDebitMinor,
            lineCreditMinor: report.inv3.lineCreditMinor,
            balanceDebitMinor: report.inv3.balanceDebitMinor,
            balanceCreditMinor: report.inv3.balanceCreditMinor,
            journalVsLinesDiffCount: report.inv3.journalVsLinesDiffs.length,
            linesVsBalancesDiffCount: report.inv3.linesVsBalancesDiffs.length,
          },
        });
        alertAction = "raised";
      }
    } else {
      const hadOpen = await hasUnresolvedAlert(
        PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
        dedupeKey,
      );
      if (hadOpen) {
        await resolveAlertsForKey(
          PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
          dedupeKey,
        );
        alertAction = "resolved";
      }
    }
  }

  return { tenantId, ok, ledgerStoreActive, alertAction, mismatchReasons, report };
}

