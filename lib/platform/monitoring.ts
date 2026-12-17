import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import AiEvent from "@/models/ai/AiEvent";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { reconcileTenantLedger } from "@/lib/accounting/ledgerReconcile";
import { checkExtendedInvariants, checkInv5 } from "@/lib/accounting/invariants";
import { verifyAuditChain } from "@/lib/audit/chain";
import { AI_EVENT_STATUS } from "@/lib/constants/statuses";
import { raiseBooksHealthAlert, resolveBooksHealthAlert, type HealthCheck } from "@/lib/platform/booksHealthAlerts";
import { trackEvent, trackException, trackMetric } from "@/lib/platform/telemetry";

/**
 * QA-06 / AGT-07 (FTG p. 7, CM03 p. 32 REL-06, D43, D51): hourly books-health monitor per tenant.
 * Checks INV-1..3 (ledger reconcile), INV-4 (AR/AP control tie), INV-5 (module events),
 * INV-6 (no group/inactive/archived account postings), INV-7 (tax control GL tie),
 * INV-8 (stock valuation — informational until Stage 7), INV-9 (outbox SLA >10m processing / >1h / DLQ),
 * INV-10 (bank GL vs statement closing balance), and the audit-chain tail.
 */

export const OUTBOX_SLA_MS = 60 * 60_000;
export const OUTBOX_PROCESSING_SLA_MS = 10 * 60_000;
/** INV-5 looks at documents changed in this window (older documents predate module emission). */
export const INV5_WINDOW_MS = 2 * 60 * 60_000;
export const CHAIN_TAIL_ROWS = 1_000;

export type TenantHealth = {
  tenantId: string;
  ok: boolean;
  failures: Partial<Record<HealthCheck, string>>;
  repairProposals?: Partial<Record<HealthCheck, string>>;
  info?: {
    inv8?: {
      ok: boolean;
      informational: boolean;
      stockAccountCount: number;
      stockGlMinor: number;
      valuationTotalMinor?: number;
      diffMinor?: number;
    };
  };
};

async function ensureRepairProposal(
  tenantId: string,
  check: HealthCheck,
  summary: string,
  reason: string,
): Promise<mongoose.Types.ObjectId | undefined> {
  const dedupeSubjectId = `books_health:${check}`;
  const existing = await AiActionProposal.findOne({
    tenantId,
    agentId: "books-health",
    "subject.type": "books_health",
    "subject.id": dedupeSubjectId,
    status: "proposed",
  })
    .select("_id")
    .lean<{ _id: mongoose.Types.ObjectId } | null>();
  if (existing) return existing._id;

  const created = await AiActionProposal.create({
    tenantId,
    module: "finance",
    agentId: "books-health",
    actionType: "schedule",
    params: { job: "books-health-repair", check, at: new Date().toISOString() },
    preview: {
      summary,
      reason,
      evidence: [{ label: `Books health check ${check}`, ref: dedupeSubjectId }],
    },
    subject: { type: "books_health", id: dedupeSubjectId, label: summary },
    status: "proposed",
    expiresAt: new Date(Date.now() + 14 * 86_400_000),
  });
  return created._id as mongoose.Types.ObjectId;
}

export async function checkTenantBooksHealth(tenantId: string, now = new Date()): Promise<TenantHealth> {
  const failures: TenantHealth["failures"] = {};
  const repairProposals: Partial<Record<HealthCheck, string>> = {};

  const ledger = await reconcileTenantLedger(tenantId, { emitAlerts: false });
  if (!ledger.ok) failures.invariants = ledger.mismatchReasons.join("; ");

  const inv5 = await checkInv5(tenantId, { since: new Date(now.getTime() - INV5_WINDOW_MS) });
  if (!inv5.ok) {
    failures.inv5 = Object.entries(inv5.modules).filter(([, m]) => m.missing.length)
      .map(([mod, m]) => `${mod}: ${m.missing.length} document(s) without their event`).join("; ");
  }

  const ext = await checkExtendedInvariants(tenantId);
  if (!ext.inv4.ok) {
    failures.inv4 = `AR diff ${ext.inv4.arDiffMinor}p, AP diff ${ext.inv4.apDiffMinor}p`;
  }
  if (!ext.inv6.ok) {
    failures.inv6 = `${ext.inv6.badEntryIds.length} posted journal(s) reference group/inactive/archived accounts`;
  }
  if (!ext.inv7.ok) {
    failures.inv7 = `Tax GL diff ${ext.inv7.diffMinor}p vs posted invoices`;
  }
  if (!ext.inv8.informational && !ext.inv8.ok) {
    failures.inv8 = `Inventory GL (${ext.inv8.stockGlMinor}p) vs valuation layers (${ext.inv8.valuationTotalMinor ?? 0}p), diff ${ext.inv8.diffMinor ?? 0}p`;
  }
  if (!ext.inv10.ok) {
    failures.inv10 = ext.inv10.mismatches.map((m) => `Account ${m.accountId}: GL ${m.glMinor}p vs stmt ${m.statementMinor}p`).join("; ");
  }

  const [stuck, dead, stuckProcessing] = await Promise.all([
    AiEvent.countDocuments({
      tenantId, stream: "business", createdAt: { $lt: new Date(now.getTime() - OUTBOX_SLA_MS) },
      status: { $in: [AI_EVENT_STATUS.PENDING, AI_EVENT_STATUS.PROCESSING, AI_EVENT_STATUS.FAILED] },
    }),
    AiEvent.countDocuments({ tenantId, stream: "business", status: AI_EVENT_STATUS.DEAD_LETTER }),
    AiEvent.countDocuments({
      tenantId,
      stream: "business",
      status: AI_EVENT_STATUS.PROCESSING,
      $or: [
        { updatedAt: { $lt: new Date(now.getTime() - OUTBOX_PROCESSING_SLA_MS) } },
        { leaseUntil: { $lt: new Date(now.getTime() - OUTBOX_PROCESSING_SLA_MS) } },
      ],
    }),
  ]);
  if (stuck || dead) {
    failures.outbox = `${stuck} business event(s) undelivered after 1 hour, ${dead} dead-lettered`;
  } else if (stuckProcessing > 0) {
    failures.outbox = `${stuckProcessing} business event(s) stuck in processing > 10 minutes`;
  }

  const chain = await verifyAuditChain(tenantId, { tail: CHAIN_TAIL_ROWS });
  if (!chain.ok) failures.audit_chain = `row ${chain.brokenAt}: ${chain.reason}`;

  // Attach deterministic repair proposals (AGT-07) without creating extra inbox items beyond the check alert.
  if (failures.inv6) {
    const pid = await ensureRepairProposal(tenantId, "inv6", "Review non-posting account entries", failures.inv6);
    if (pid) repairProposals.inv6 = String(pid);
  }
  if (failures.inv8) {
    const pid = await ensureRepairProposal(tenantId, "inv8", "Reconcile Inventory GL vs valuation layers", failures.inv8);
    if (pid) repairProposals.inv8 = String(pid);
  }
  if (dead > 0 && failures.outbox) {
    const pid = await ensureRepairProposal(tenantId, "outbox", `Requeue ${dead} dead-lettered business event(s)`, failures.outbox);
    if (pid) repairProposals.outbox = String(pid);
  }

  await Promise.all([
    trackMetric("books_health.outbox_stuck", stuck, { tenantId }),
    trackMetric("books_health.outbox_dead_letter", dead, { tenantId }),
    trackMetric("books_health.outbox_processing_10m", stuckProcessing, { tenantId }),
    trackEvent("BooksHealthCheck", { tenantId, ok: Object.keys(failures).length === 0, ...failures }),
  ]);
  return {
    tenantId,
    ok: Object.keys(failures).length === 0,
    failures,
    ...(Object.keys(repairProposals).length > 0 ? { repairProposals } : {}),
    info: { inv8: ext.inv8 },
  };
}

const TITLES: Record<HealthCheck, string> = {
  invariants: "Books invariants failed (INV-1..3)",
  inv5: "Module events missing (INV-5)",
  inv4: "AR/AP subledger control mismatch (INV-4)",
  inv6: "Posted entries on non-posting or archived accounts (INV-6)",
  inv7: "Tax control GL mismatch (INV-7)",
  inv8: "Inventory valuation vs GL mismatch (INV-GL)",
  inv10: "Bank GL vs statement closing mismatch (INV-10)",
  outbox: "Business events are stuck or dead-lettered",
  audit_chain: "Audit log chain is broken",
};

export async function runBooksHealthMonitor(options: { tenantIds?: string[]; now?: Date; budgetMs?: number } = {}) {
  await connectDB();
  const started = Date.now();
  const tenants = options.tenantIds?.length
    ? options.tenantIds
    : (await Organization.find({ isActive: true }, "subdomain").lean<Array<{ subdomain?: string }>>()).map((o) => o.subdomain).filter((s): s is string => Boolean(s));
  const summary = { tenantsChecked: 0, unhealthy: [] as string[], alertsOpen: 0, errors: [] as string[] };
  for (const tenantId of tenants) {
    if (Date.now() - started > (options.budgetMs ?? 50_000)) break;
    try {
      const h = await checkTenantBooksHealth(tenantId, options.now);
      summary.tenantsChecked += 1;
      if (!h.ok) summary.unhealthy.push(tenantId);
      for (const check of Object.keys(TITLES) as HealthCheck[]) {
        const why = h.failures[check];
        const propId = h.repairProposals?.[check] ? new mongoose.Types.ObjectId(h.repairProposals[check]) : undefined;
        if (why) { await raiseBooksHealthAlert(tenantId, check, TITLES[check], why, propId); summary.alertsOpen += 1; }
        else await resolveBooksHealthAlert(tenantId, check);
      }
    } catch (err) {
      summary.errors.push(`${tenantId}: ${err instanceof Error ? err.message : String(err)}`);
      await trackException(err, { tenantId, job: "books-health-monitor" });
    }
  }
  return summary;
}
