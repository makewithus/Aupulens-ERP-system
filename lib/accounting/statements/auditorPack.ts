import ExcelJS from "exceljs";
import AuditorNote from "@/models/finance/AuditorNote";
import { getStatementRun } from "./statementRuns";
import { loadOpenItems } from "./openItems";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { verifyAuditChain } from "@/lib/audit/chain";

/**
 * §62.1.11 (PRD §62 pp. 7-8, FIN-E12): Auditor-ready statutory pack builder & Excel workbook.
 * Bundles the statutory BS/PL/CF/SOCE run, notes, validations, maturity/regrouping disclosures,
 * AR/AP open-item ageing snapshot, tamper-evident audit chain status, and auditor notes.
 */

export interface AuditorStatutoryPack {
  packVersion: "62.1.11";
  generatedAt: string;
  tenantId: string;
  run: {
    id: string;
    layoutId: string;
    accountingStandard: string;
    period: { from: string; to: string };
    unit: string;
    status: "DRAFT" | "FAILED" | "FINAL";
    mappingVersion: number;
    ledgerRevision: string;
    valuesHash: string;
    finalizedBy?: string | null;
    finalizedAt?: string | null;
  };
  statements: Awaited<ReturnType<typeof getStatementRun>>["statements"];
  notes: Awaited<ReturnType<typeof getStatementRun>>["notes"];
  validations: Awaited<ReturnType<typeof getStatementRun>>["validations"];
  maturityAndRegroupingFacts: Awaited<ReturnType<typeof getStatementRun>>["facts"];
  openControlItemsCount: number;
  auditorNotes: Array<{
    id: string;
    kind: string;
    lineId?: string;
    comment: string;
    status: string;
    proposedAdjustment?: unknown;
    createdBy: string;
    createdByRole: string;
    createdAt: string;
  }>;
  invariants: {
    ok: boolean;
    inv1Ok: boolean;
    inv2Ok: boolean;
    inv3Ok: boolean;
  };
  auditChain: {
    ok: boolean;
    headSeq: number;
    checked: number;
    checkedMode: "tail" | "full";
  };
}

export async function buildAuditorStatutoryPack(tenantId: string, runId: string): Promise<AuditorStatutoryPack> {
  const run = await getStatementRun(tenantId, runId);
  const controlAccountIds = Array.from(
    new Set(
      run.statements.flatMap((s) =>
        s.lines.flatMap((l) => (l.accounts ?? []).filter((a) => /receivable|payable/.test(String(a.classId ?? ""))).map((a) => a.accountId)),
      ),
    ),
  );

  const [auditorNotes, openItems, invariants, auditChain] = await Promise.all([
    AuditorNote.find({ tenantId, runId: run._id }).sort({ createdAt: -1 }).lean<Array<Record<string, any>>>(),
    controlAccountIds.length > 0 ? loadOpenItems(tenantId, controlAccountIds, run.period.to) : Promise.resolve([]),
    checkLedgerInvariants(tenantId),
    // Verify the recent tail in O(1) on download; daily audit-chain-verify job runs full verification.
    verifyAuditChain(tenantId, { tail: 200 }),
  ]);

  return {
    packVersion: "62.1.11",
    generatedAt: new Date().toISOString(),
    tenantId,
    run: {
      id: String(run._id),
      layoutId: run.layoutId,
      accountingStandard: run.accountingStandard,
      period: run.period,
      unit: run.unit,
      status: run.status,
      mappingVersion: run.mappingVersion,
      ledgerRevision: run.ledgerRevision,
      valuesHash: run.valuesHash,
      finalizedBy: run.finalizedBy ?? null,
      finalizedAt: run.finalizedAt ? new Date(run.finalizedAt).toISOString() : null,
    },
    statements: run.statements,
    notes: run.notes,
    validations: run.validations,
    maturityAndRegroupingFacts: run.facts ?? {},
    openControlItemsCount: openItems.length,
    auditorNotes: auditorNotes.map((n) => ({
      id: String(n._id),
      kind: n.kind,
      lineId: n.lineId,
      comment: n.comment,
      status: n.status,
      proposedAdjustment: n.proposedAdjustment,
      createdBy: n.createdBy,
      createdByRole: n.createdByRole,
      createdAt: new Date(n.createdAt).toISOString(),
    })),
    invariants: {
      ok: invariants.ok,
      inv1Ok: invariants.inv1.ok,
      inv2Ok: invariants.inv2.ok,
      inv3Ok: invariants.inv3.ok,
    },
    auditChain: {
      ok: auditChain.ok,
      headSeq: auditChain.headSeq,
      checked: auditChain.checked,
      checkedMode: "tail",
    },
  };
}

export async function renderAuditorPackXlsx(pack: AuditorStatutoryPack): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Aupulens ERP Statutory Pack";
  wb.created = new Date();

  const cover = wb.addWorksheet("Audit Stamp & Controls");
  cover.columns = [
    { header: "Field", key: "k", width: 28 },
    { header: "Value", key: "v", width: 54 },
  ];
  cover.addRows([
    { k: "Pack Version", v: pack.packVersion },
    { k: "Run ID", v: pack.run.id },
    { k: "Accounting Standard", v: pack.run.accountingStandard },
    { k: "Layout", v: pack.run.layoutId },
    { k: "Period", v: `${pack.run.period.from} to ${pack.run.period.to}` },
    { k: "Status", v: pack.run.status },
    { k: "Mapping Version", v: pack.run.mappingVersion },
    { k: "Ledger Revision", v: pack.run.ledgerRevision },
    { k: "Values Hash", v: pack.run.valuesHash },
    { k: "Finalized By", v: pack.run.finalizedBy ?? "Pending" },
    { k: "Ledger Invariants", v: pack.invariants.ok ? "PASS (INV-1..3)" : "FAIL" },
    { k: "Audit Hash Chain", v: pack.auditChain.ok ? `VALID (tail ${pack.auditChain.checked}, head seq ${pack.auditChain.headSeq})` : "BROKEN" },
    { k: "Open Party Items", v: pack.openControlItemsCount },
  ]);

  for (const stmt of pack.statements) {
    const ws = wb.addWorksheet(stmt.statement);
    ws.columns = [
      { header: "Line ID", key: "lineId", width: 28 },
      { header: "Particulars", key: "label", width: 44 },
      { header: "Kind", key: "kind", width: 12 },
      { header: `Current (${pack.run.unit})`, key: "presented", width: 18 },
      { header: "Current (Paise)", key: "minor", width: 18 },
      { header: `Comparative (${pack.run.unit})`, key: "prevPresented", width: 18 },
    ];
    for (const l of stmt.lines) {
      ws.addRow({
        lineId: l.lineId,
        label: `${"  ".repeat(Math.max(0, l.level))}${l.label}`,
        kind: l.kind,
        presented: l.presented ?? 0,
        minor: l.amountMinor ?? 0,
        prevPresented: l.previous?.presented ?? 0,
      });
    }
  }

  const notesWs = wb.addWorksheet("Notes & Validations");
  notesWs.columns = [
    { header: "Type", key: "type", width: 14 },
    { header: "ID", key: "id", width: 18 },
    { header: "Title / Message", key: "msg", width: 56 },
    { header: "Status", key: "status", width: 18 },
  ];
  for (const v of pack.validations) {
    notesWs.addRow({ type: "Validation", id: v.id, msg: v.message, status: v.status });
  }
  for (const n of pack.notes.filter((x) => x.applicable)) {
    notesWs.addRow({
      type: "Note",
      id: n.noteId,
      msg: n.title,
      status: n.approvedBy ? `Approved (${n.approvedBy})` : "Pending approval",
    });
  }
  for (const c of pack.auditorNotes) {
    notesWs.addRow({ type: c.kind, id: c.id, msg: c.comment, status: c.status });
  }

  const raw = await wb.xlsx.writeBuffer();
  return Buffer.from(raw);
}

