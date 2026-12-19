import crypto from "node:crypto";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { LayoutVersion, StatementLayout, type ILayoutLine, type IStatementLayout } from "@/models/finance/StatementLayout";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { resolvePlLayer, type PlLayer } from "@/lib/accounting/classes/registry";

/**
 * §62.1.9: Adaptive management layout builder & NL editor (`layout-builder`).
 * Groups P&L posting accounts by economic layer/role, collapses immaterial lines (<1% of group)
 * into an expandable "Other" line, preserves `locked: true` user edits, ties exact net profit to
 * Statutory statements, and snapshots `layout_versions` for 1-click Undo.
 */

export class LayoutBuilderError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LayoutBuilderError";
  }
}

const LAYER_META: Record<PlLayer, { id: string; label: string; sign: 1 | -1 }> = {
  REVENUE: { id: "mgmt.revenue", label: "Revenue from operations", sign: -1 },
  COGS: { id: "mgmt.cogs", label: "Direct cost of goods & delivery", sign: 1 },
  OPEX: { id: "mgmt.opex", label: "Operating expenses", sign: 1 },
  D_AND_A: { id: "mgmt.da", label: "Depreciation & amortisation", sign: 1 },
  OTHER_INCOME: { id: "mgmt.other_income", label: "Other income", sign: -1 },
  FINANCE: { id: "mgmt.finance", label: "Finance costs", sign: 1 },
  EXCEPTIONAL: { id: "mgmt.exceptional", label: "Exceptional items", sign: 1 },
  TAX: { id: "mgmt.tax", label: "Tax expense", sign: 1 },
  OCI: { id: "mgmt.oci", label: "Other comprehensive income", sign: -1 },
};

export async function buildAdaptiveManagementLayout(
  tenantId: string,
  options: { from: string; to: string; userId?: string; entityId?: string; archetype?: string },
): Promise<IStatementLayout> {
  const { from, to, userId, entityId, archetype = "general" } = options;
  const [stat, ledgerStoreActive, existing] = await Promise.all([
    buildStatement({ tenantId, type: "pl", from, to, view: "statutory" }),
    isLedgerV2Reports(tenantId),
    StatementLayout.findOne({ tenantId, statementType: "pl", view: "management" }).lean<IStatementLayout | null>(),
  ]);

  const statProfitMinor =
    stat.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;

  const [accounts, balances] = await Promise.all([
    Account.find({ tenantId, accountClass: { $ne: "group" } })
      .select("_id code accountCode name accountName accountClass element plLayer subtype isActive")
      .lean<Array<Record<string, any>>>(),
    getAccountBalances(tenantId, {
      from,
      to,
      includeInactive: true,
      ledgerStoreActive,
      excludeOrigins: ["year_end_close"],
    }),
  ]);

  const netByAcct = new Map(balances.accounts.map((b) => [b.id, b.periodNetMinor]));
  const plAccounts = accounts.filter(
    (a) =>
      (a.element === "INCOME" || a.element === "EXPENSE") &&
      (a.isActive !== false || (netByAcct.get(String(a._id)) ?? 0) !== 0),
  );
  const acctById = new Map(plAccounts.map((a) => [String(a._id), a]));

  const resolveAccountLayer = (a: Record<string, any>): PlLayer =>
    (a.plLayer as PlLayer) ||
    (a.accountClass ? resolvePlLayer(a.accountClass, a.subtype) : null) ||
    (a.element === "INCOME" ? "REVENUE" : "OPEX");

  // Preserve locked user customizations & account ownership, recomputing live amounts from netByAcct.
  const lockedLines: ILayoutLine[] = (existing?.lines ?? [])
    .filter((l) => l.locked)
    .map((l) => {
      if (l.formula || !l.accountIds?.length) return { ...l };
      const refreshedMinor = l.accountIds.reduce((s, id) => {
        const a = acctById.get(id);
        const raw = netByAcct.get(id) ?? 0;
        const sign = a ? LAYER_META[resolveAccountLayer(a)].sign : 1;
        return s + (sign === -1 ? -raw : raw);
      }, 0);
      return { ...l, amountMinor: refreshedMinor };
    });
  const lockedAcctIds = new Set(lockedLines.flatMap((l) => l.accountIds ?? []));

  const byLayer = new Map<PlLayer, Array<{ id: string; label: string; minor: number }>>();
  for (const a of plAccounts) {
    const id = String(a._id);
    if (lockedAcctIds.has(id)) continue;
    const layer = resolveAccountLayer(a);
    const rawMinor = netByAcct.get(id) ?? 0;
    const meta = LAYER_META[layer];
    const signedMinor = meta.sign === -1 ? -rawMinor : rawMinor;
    const list = byLayer.get(layer) ?? [];
    list.push({ id, label: a.accountName || a.name || a.code || id, minor: signedMinor });
    byLayer.set(layer, list);
  }

  const lines: ILayoutLine[] = [...lockedLines];
  const layerOrder: PlLayer[] = [
    "REVENUE",
    "COGS",
    "OPEX",
    "D_AND_A",
    "OTHER_INCOME",
    "FINANCE",
    "EXCEPTIONAL",
    "TAX",
  ];

  for (const layer of layerOrder) {
    const meta = LAYER_META[layer];
    const items = byLayer.get(layer) ?? [];
    const totalAbs = items.reduce((s, i) => s + Math.abs(i.minor), 0);

    const major = items.filter((i) => totalAbs === 0 || Math.abs(i.minor) * 100 >= totalAbs);
    const minorBucket = items.filter((i) => totalAbs > 0 && Math.abs(i.minor) * 100 < totalAbs);

    for (const item of major) {
      const sharePct = totalAbs > 0 ? Math.round((Math.abs(item.minor) * 100) / totalAbs) : 0;
      lines.push({
        id: `${meta.id}.${item.id}`,
        label: item.label,
        group: meta.label,
        accountIds: [item.id],
        reason: totalAbs > 0 ? `Represents ${sharePct}% of ${meta.label.toLowerCase()}` : `Active ${meta.label.toLowerCase()} account`,
        amountMinor: item.minor,
      });
    }
    if (minorBucket.length > 0) {
      const otherMinor = minorBucket.reduce((s, i) => s + i.minor, 0);
      lines.push({
        id: `${meta.id}.other`,
        label: `Other ${meta.label.toLowerCase()}`,
        group: meta.label,
        accountIds: minorBucket.map((i) => i.id),
        collapsed: true,
        reason: `${minorBucket.length} line(s) under 1% of ${meta.label.toLowerCase()} grouped cleanly`,
        amountMinor: otherMinor,
      });
    }
  }

  // Sum signed account contribution (-periodNetMinor = income+, expense-) across all placed lines (locked + unlocked).
  const placedAcctIds = new Set(lines.filter((l) => !l.formula).flatMap((l) => l.accountIds ?? []));
  const mgmtProfitMinor = [...placedAcctIds].reduce((s, id) => s - (netByAcct.get(id) ?? 0), 0);

  if (mgmtProfitMinor !== statProfitMinor) {
    throw new LayoutBuilderError(
      422,
      "LAYOUT_TIE_MISMATCH",
      `Management layout profit (${mgmtProfitMinor}) differs from statutory net profit (${statProfitMinor}).`,
    );
  }

  const profileHash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ archetype, accounts: plAccounts.map((a) => String(a._id)).sort() }))
    .digest("hex")
    .slice(0, 16);

  const nextVersion = (existing?.version ?? 0) + 1;
  const saved = await StatementLayout.findOneAndUpdate(
    { tenantId, statementType: "pl", view: "management" },
    {
      $set: {
        source: lockedLines.length ? "user" : "ai",
        version: nextVersion,
        profileHash,
        ...(entityId ? { entityId } : {}),
        statProfitMinor,
        mgmtProfitMinor,
        lines,
        updatedBy: userId,
      },
    },
    { upsert: true, new: true },
  ).lean<IStatementLayout>();

  await LayoutVersion.create({
    tenantId,
    layoutId: saved._id,
    version: nextVersion,
    source: saved.source,
    summary: `Adaptive management layout generated (${lines.length} lines, archetype=${archetype})`,
    lines,
    createdBy: userId,
  });

  return saved;
}

export async function applyNaturalLayoutEdit(
  tenantId: string,
  instruction: string,
  userId?: string,
): Promise<IStatementLayout> {
  const existing = await StatementLayout.findOne({ tenantId, statementType: "pl", view: "management" }).lean<IStatementLayout | null>();
  if (!existing) {
    throw new LayoutBuilderError(404, "LAYOUT_NOT_FOUND", "Generate an adaptive management layout first.");
  }
  const text = instruction.trim();
  const nextLines = [...existing.lines];
  let summary = text;

  const renameMatch = text.match(/^rename\s+(.+?)\s+to\s+(.+)$/i);
  if (/ebitda\s*margin/i.test(text)) {
    const id = "mgmt.formula.ebitda_margin";
    if (!nextLines.some((l) => l.id === id)) {
      nextLines.push({
        id,
        label: "EBITDA margin (%)",
        group: "Key ratios",
        formula: "(pl.mgmt.ebitda / pl.mgmt.revenue) * 100",
        reason: "User-requested KPI formula row",
        locked: true,
      });
    }
    summary = "Added EBITDA margin formula row";
  } else if (renameMatch) {
    const [, fromLabel, toLabel] = renameMatch;
    const target = nextLines.find((l) => l.label.toLowerCase() === fromLabel.trim().toLowerCase());
    if (!target) {
      throw new LayoutBuilderError(404, "LINE_NOT_FOUND", `Could not find line "${fromLabel}" to rename.`);
    }
    target.label = toLabel.trim();
    target.locked = true;
    target.reason = "Renamed by user";
    summary = `Renamed "${fromLabel.trim()}" -> "${toLabel.trim()}"`;
  } else {
    throw new LayoutBuilderError(400, "UNSUPPORTED_LAYOUT_EDIT", "Try 'Add EBITDA margin' or 'Rename <line> to <new name>'.");
  }

  const nextVersion = existing.version + 1;
  const saved = await StatementLayout.findOneAndUpdate(
    { _id: existing._id, tenantId },
    { $set: { lines: nextLines, version: nextVersion, source: "user", updatedBy: userId } },
    { new: true },
  ).lean<IStatementLayout>();

  await LayoutVersion.create({
    tenantId,
    layoutId: saved._id,
    version: nextVersion,
    source: "user",
    summary,
    lines: nextLines,
    createdBy: userId,
  });
  return saved;
}

export async function undoLayoutVersion(tenantId: string, userId?: string): Promise<IStatementLayout> {
  const existing = await StatementLayout.findOne({ tenantId, statementType: "pl", view: "management" }).lean<IStatementLayout | null>();
  if (!existing) throw new LayoutBuilderError(404, "LAYOUT_NOT_FOUND", "No management layout found.");

  const prev = await LayoutVersion.findOne({ tenantId, layoutId: existing._id, version: { $lt: existing.version } })
    .sort({ version: -1 })
    .lean();
  if (!prev) throw new LayoutBuilderError(409, "NO_PRIOR_VERSION", "No earlier layout version exists to undo.");

  const nextVersion = existing.version + 1;
  const restored = await StatementLayout.findOneAndUpdate(
    { _id: existing._id, tenantId },
    { $set: { lines: prev.lines, source: prev.source, version: nextVersion, updatedBy: userId } },
    { new: true },
  ).lean<IStatementLayout>();

  await LayoutVersion.create({
    tenantId,
    layoutId: restored._id,
    version: nextVersion,
    source: prev.source,
    summary: `Undo -> restored v${prev.version}`,
    lines: prev.lines,
    createdBy: userId,
  });
  return restored;
}

