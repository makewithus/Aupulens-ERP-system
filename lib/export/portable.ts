/**
 * The portable layer of a full tenant export (§65.9, EXP-01, D30): the tenant's position as v2 template records
 * (`account`, `party`, `open_item`, `item`, `stock`, `asset`, fields exactly as `normalizeRow` produces them), written
 * as `portable/opening.jsonl`. The §65 v2 `aupulens_export` adapter stages these lines unchanged, so importing a full
 * export into an empty tenant runs the ordinary opening loader (AC-EXP-01a): TB, open items and stock come back equal.
 *
 * - Accounts carry their all-time closing balance as the opening, with their 6-digit code and class.
 * - Receivables and payables are carried by party (Σ of each party's open items); the control account of each side
 *   keeps only what is not on a party (normally 0). shortcut: one control account per side round-trips per code; a
 *   second one would land on the target's first control account.
 */
import { MIGRATION_SUSPENSE_NAME } from "@/lib/migration/v2/opening";
import { fixedAssets, items, openItems, parties, stockPositions, trialBalance } from "./tenantData";

export interface PortableRecord { entityType: string; sourceKey: string; fields: Record<string, unknown> }

export async function portableRecords(tenantId: string, asOf: string): Promise<PortableRecord[]> {
  const [tb, partyList, open, itemList, stock, assets] = await Promise.all([trialBalance(tenantId), parties(tenantId), openItems(tenantId), items(tenantId), stockPositions(tenantId), fixedAssets(tenantId)]);
  const out: PortableRecord[] = [];
  const partyOpening = new Map<string, number>();
  for (const o of open) {
    const k = `${o.kind === "invoice" ? "customer" : "vendor"}:${o.partyKey}`;
    partyOpening.set(k, (partyOpening.get(k) ?? 0) + (o.kind === "invoice" ? o.residualMinor : -o.residualMinor));
  }
  const onParties = { trade_receivable: 0, trade_payable: 0 } as Record<string, number>;
  for (const [k, v] of partyOpening) onParties[k.startsWith("customer:") ? "trade_receivable" : "trade_payable"] += v;
  const firstControl = new Set<string>();
  for (const cls of ["trade_receivable", "trade_payable"]) {
    const first = tb.find((a) => a.accountClass === cls);
    if (first) firstControl.add(first.id);
  }
  for (const a of tb) {
    // An empty Migration suspense is the source's own migration scaffolding; the import makes its own.
    if (a.accountClass === "suspense" && a.name === MIGRATION_SUSPENSE_NAME && !a.closingMinor) continue;
    const openingMinor = firstControl.has(a.id) ? a.closingMinor - onParties[a.accountClass!] : a.closingMinor;
    out.push({ entityType: "account", sourceKey: `account:${a.code}`, fields: { code: a.code, name: a.name, class: a.accountClass, openingMinor } });
  }
  for (const p of partyList) {
    const fields: Record<string, unknown> = { kind: p.kind, code: p.key, name: p.name, openingMinor: partyOpening.get(`${p.kind}:${p.key}`) ?? 0 };
    for (const k of ["gstin", "pan", "state", "email", "phone"] as const) if (p[k]) fields[k] = p[k];
    out.push({ entityType: "party", sourceKey: `party:${p.kind}:${p.key}`, fields });
  }
  for (const o of open) {
    out.push({ entityType: "open_item", sourceKey: `open_item:${o.kind}:${o.partyKey}:${o.number}`, fields: { kind: o.kind, number: o.number, party: o.partyKey, date: o.date ?? asOf, dueDate: o.dueDate, taxMinor: o.taxMinor, totalMinor: o.totalMinor, residualMinor: o.residualMinor } });
  }
  for (const i of itemList) out.push({ entityType: "item", sourceKey: `item:${i.code}`, fields: { code: i.code, name: i.name, unit: i.unit, hsn: i.hsn, gstRate: i.gstRate } });
  for (const s of stock) out.push({ entityType: "stock", sourceKey: `stock:${s.item}@${s.warehouse}`, fields: { item: s.item, warehouse: s.warehouse, qty: s.qty, valueMinor: s.valueMinor } });
  for (const a of assets) out.push({ entityType: "asset", sourceKey: `asset:${a.code}`, fields: { code: a.code, name: a.name, costMinor: a.costMinor, accDepMinor: a.accDepMinor, putToUse: a.putToUse ?? asOf, method: a.method, lifeYears: a.lifeYears, assetAccount: a.assetAccount, accDepAccount: a.accDepAccount } });
  return out;
}
