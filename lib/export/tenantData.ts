/**
 * Tenant readers shared by every export package (§65.9, EXP-01/02, D30) and by the round-trip tests: trial balance,
 * open AR/AP documents, parties, items, stock positions, fixed assets and posted journal lines. All money is integer
 * paise; all reads are scoped by tenantId. Server only.
 */
import { inrMinor, invoiceDue } from "@/lib/accounting/fxRate";
import Account from "@/models/finance/Account";
import Asset from "@/models/finance/Asset";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { OPEN_SALES_INVOICE } from "@/lib/analytics/metrics/ageing";
import { kernelStockByWarehouse } from "@/lib/inventory/locations";
import { effectiveQuantity } from "@/lib/inventory/stockQuantity";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { DOCUMENT_STATUS, STOCK_MOVE_STATUS } from "@/lib/constants/statuses";

export const toMinor = (rupees: unknown) => Math.round((Number(rupees) || 0) * 100);
export const rupees2 = (minor: number) => {
  const sign = minor < 0 ? "-" : "";
  const a = Math.abs(minor);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
};
const day = (d: unknown) => (d instanceof Date && !Number.isNaN(d.getTime()) ? new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : null);
const sid = (v: unknown) => (v == null ? "" : String(v));

export interface TbRow { id: string; code: string; name: string; accountClass: string | null; isActive: boolean; closingMinor: number }

/** All-time trial balance, every account (inactive and zero included). Debit-positive paise. */
export async function trialBalance(tenantId: string): Promise<TbRow[]> {
  const r = await getAccountBalances(tenantId, { allTime: true, includeInactive: true });
  return r.accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, accountClass: a.accountClass, isActive: a.isActive, closingMinor: a.closingMinor })).sort((a, b) => a.code.localeCompare(b.code));
}

export interface PartyRow { kind: "customer" | "vendor"; key: string; name: string; gstin: string | null; pan: string | null; state: string | null; email: string | null; phone: string | null }

/** Customers and vendors. The Customer projections migration creates for vendor bills are not parties of their own. */
export async function parties(tenantId: string): Promise<PartyRow[]> {
  const [customers, vendors] = await Promise.all([
    Customer.find({ tenantId, "customFields.migrationPartnerType": { $ne: "vendor" } }).lean(),
    Vendor.find({ tenantId }).lean(),
  ]);
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return [
    ...customers.map((c) => {
      const x = c as unknown as Record<string, any>;
      return { kind: "customer" as const, key: sid(c._id), name: s(x.header?.displayName) ?? s(x.header?.name) ?? sid(c._id), gstin: s(x.gstin), pan: s(x.pan), state: s(x.address_tab?.state_name), email: s(x.contact_details?.email), phone: s(x.contact_details?.phone) };
    }),
    ...vendors.map((v) => {
      const x = v as unknown as Record<string, any>;
      return { kind: "vendor" as const, key: sid(v._id), name: s(x.name) ?? sid(v._id), gstin: s(x.gstin), pan: s(x.pan), state: s(x.state), email: s(x.email), phone: s(x.phone) };
    }),
  ];
}

export interface OpenItemRow { kind: "invoice" | "bill"; partyKey: string; partyName: string; number: string; date: string | null; dueDate: string | null; totalMinor: number; taxMinor: number; residualMinor: number }

/**
 * Open customer invoices (SalesInvoices and posted legacy `out_invoice`) and vendor bills (posted `in_invoice`) with
 * money still owed, as the ageing reads them (`ageOpenItems`). shortcut: open credit notes (`*_refund`, `isCreditNote`) are not
 * listed; their residual stays in the party's opening as "On account" in a round trip.
 */
export async function openItems(tenantId: string): Promise<OpenItemRow[]> {
  const [sales, legacy, partyList] = await Promise.all([
    SalesInvoice.find({ tenantId, ...OPEN_SALES_INVOICE, isCreditNote: { $ne: true } }).lean(),
    Invoice.find({ tenantId, state: DOCUMENT_STATUS.POSTED, moveType: { $in: ["out_invoice", "in_invoice"] }, amountResidual: { $ne: 0 } }).lean(),
    parties(tenantId),
  ]);
  const nameOf = new Map(partyList.map((p) => [`${p.kind}:${p.key}`, p.name]));
  // A vendor bill's partner is the vendor's Customer projection: its migration key names the vendor.
  const projections = await Customer.find({ tenantId, "customFields.migrationPartnerType": "vendor" }).select("header.name").lean();
  const vendorByName = new Map(partyList.filter((p) => p.kind === "vendor").map((p) => [p.name, p.key]));
  const projVendor = new Map(projections.map((c) => [sid(c._id), vendorByName.get((c as any).header?.name) ?? sid(c._id)]));
  const rows: OpenItemRow[] = [];
  for (const i of sales) {
    const x = i as unknown as Record<string, any>;
    const totalMinor = inrMinor(x, x.totalAmount);
    const residualMinor = inrMinor(x, invoiceDue(x));
    if (residualMinor <= 0) continue;
    const key = sid(x.customerId);
    rows.push({ kind: "invoice", partyKey: key, partyName: nameOf.get(`customer:${key}`) ?? key, number: sid(x.number), date: day(x.invoiceDate), dueDate: day(x.dueDate), totalMinor, taxMinor: Math.max(totalMinor - inrMinor(x, x.taxableAmount ?? x.totalAmount), 0), residualMinor });
  }
  for (const i of legacy) {
    const x = i as unknown as Record<string, any>;
    const bill = x.moveType === "in_invoice";
    const key = bill ? (x.vendorId ? sid(x.vendorId) : projVendor.get(sid(x.partnerId)) ?? sid(x.partnerId)) : sid(x.partnerId);
    rows.push({ kind: bill ? "bill" : "invoice", partyKey: key, partyName: nameOf.get(`${bill ? "vendor" : "customer"}:${key}`) ?? key, number: sid(x.migrationOriginalBillNumber || x.name), date: day(x.invoiceDate), dueDate: day(x.dueDate), totalMinor: inrMinor(x, x.amountTotal), taxMinor: inrMinor(x, x.amountTax), residualMinor: inrMinor(x, x.amountResidual) });
  }
  return rows.sort((a, b) => `${a.kind}${a.partyName}${a.number}`.localeCompare(`${b.kind}${b.partyName}${b.number}`));
}

export interface ItemRow { id: string; code: string; name: string; unit: string | null; hsn: string | null; gstRate: number | null }
export async function items(tenantId: string): Promise<ItemRow[]> {
  const list = await Product.find({ tenantId }).select("header.name tab_general_information").lean();
  return list.map((p) => {
    const g = ((p as any).tab_general_information ?? {}) as Record<string, any>;
    return { id: sid(p._id), code: sid(g.default_code) || sid(p._id), name: sid((p as any).header?.name) || sid(p._id), unit: g.uom || g.unit || null, hsn: g.hsnSacCode || null, gstRate: typeof g.gstRate === "number" ? g.gstRate : null };
  });
}

export interface StockRow { item: string; itemName: string; warehouse: string; qty: number; valueMinor: number }

/**
 * On-hand quantity per item and warehouse from the Stock ledger (C-07 sign rules, reservations excluded) and value
 * from the valued stock moves (`accounting_created`, as CH-09 `inv.stock_value`: receipts add at the destination,
 * deliveries remove at the source, finished goods remove the components they used). Line value = `totalValue`, else qty × unit cost. Non-zero rows only.
 * On the kernel stock engine both come from the kernel's quants and valuation layers (F60).
 */
export async function stockPositions(tenantId: string): Promise<StockRow[]> {
  const itemList = await items(tenantId);
  const byId = new Map(itemList.map((i) => [i.id, i]));
  const pos = new Map<string, StockRow>();
  const at = (productId: unknown, warehouse: unknown) => {
    const it = byId.get(sid(productId));
    const w = sid(warehouse) || "Unassigned";
    const k = `${it?.code ?? sid(productId)}@${w}`;
    let r = pos.get(k);
    if (!r) pos.set(k, (r = { item: it?.code ?? sid(productId), itemName: it?.name ?? sid(productId), warehouse: w, qty: 0, valueMinor: 0 }));
    return r;
  };
  const nonZero = () => [...pos.values()].filter((r) => r.qty || r.valueMinor).map((r) => ({ ...r, qty: Math.round(r.qty * 1e6) / 1e6 })).sort((a, b) => `${a.item}@${a.warehouse}`.localeCompare(`${b.item}@${b.warehouse}`));
  if (await isKernelModuleEnabled(tenantId, "inventory")) {
    for (const r of await kernelStockByWarehouse(tenantId)) {
      const row = at(r._id.product, r._id.warehouse);
      row.qty += r.quantity;
      row.valueMinor += r.valueMinor;
    }
    return nonZero();
  }
  for await (const s of Stock.find({ tenantId }).select("product warehouse quantity type isReserved").lean().cursor()) at(s.product, s.warehouse).qty += effectiveQuantity(s as never);
  for await (const m of StockMove.find({ tenantId, moveStatus: STOCK_MOVE_STATUS.ACCOUNTING_CREATED }).lean().cursor()) {
    const x = m as unknown as Record<string, any>;
    for (const l of (x.lines ?? []) as Array<Record<string, any>>) {
      const qty = Number(l.done) || Number(l.demand) || 0;
      const v = l.totalValue != null ? toMinor(l.totalValue) : Math.round(qty * (Number(l.unitCost) || 0) * 100);
      if (x.moveType === "incoming") at(l.productId, x.destinationLocation?.warehouseName).valueMinor += v;
      else if (x.moveType === "outgoing") at(l.productId, x.sourceLocation?.warehouseName).valueMinor -= v;
      else if (x.moveType === "internal") {
        at(l.productId, x.sourceLocation?.warehouseName).valueMinor -= v;
        at(l.productId, x.destinationLocation?.warehouseName).valueMinor += v;
      } else at(l.productId, x.destinationLocation?.warehouseName ?? x.sourceLocation?.warehouseName).valueMinor += qty >= 0 ? Math.abs(v) : -Math.abs(v);
    }
    for (const c of (x.consumed ?? []) as Array<Record<string, any>>) at(c.productId, x.destinationLocation?.warehouseName).valueMinor -= toMinor(c.totalValue);
  }
  return nonZero();
}

export interface AssetRow { code: string; name: string; costMinor: number; accDepMinor: number; putToUse: string | null; method: string; lifeYears: number; assetAccount: string; accDepAccount: string; status: string }

/**
 * Fixed asset register. Accumulated depreciation = the opening figure + posted `depreciation` journals referring to
 * the asset by name (the compute route sets `header.ref` to the asset name). shortcut: depreciation journals carry no
 * asset id; link them by id when assets get one.
 */
export async function fixedAssets(tenantId: string): Promise<AssetRow[]> {
  const [assets, accounts] = await Promise.all([Asset.find({ tenantId }).lean(), Account.find({ tenantId }).select("code").lean()]);
  const code = new Map(accounts.map((a) => [sid(a._id), sid((a as any).code)]));
  const dep = await JournalEntry.aggregate<{ _id: string; minor: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, origin: "depreciation", isReversed: { $ne: true }, reversedEntryId: null } },
    { $project: { ref: { $ifNull: ["$source.docId", "$header.ref"] }, d: { $sum: "$lineIds.debit" } } },
    { $group: { _id: "$ref", minor: { $sum: { $round: [{ $multiply: ["$d", 100] }, 0] } } } },
  ]);
  const depBy = new Map(dep.map((d) => [d._id, d.minor]));
  return assets.map((a) => {
    const x = a as unknown as Record<string, any>;
    return {
      code: sid(x.migrationSourceKey).split(":").pop() || sid(a._id), name: sid(x.name), costMinor: toMinor(x.originalValue),
      accDepMinor: toMinor(x.openingAccumulatedDepreciation) + (depBy.get(sid(a._id)) ?? 0) + (depBy.get(x.name) ?? 0), putToUse: day(x.purchaseDate), method: x.method ?? "linear", lifeYears: Number(x.durationYears) || 0,
      assetAccount: code.get(sid(x.accounts?.assetAccountId)) ?? "", accDepAccount: code.get(sid(x.accounts?.accumulatedDepreciationAccountId ?? x.accounts?.depreciationAccountId)) ?? "", status: sid(x.status),
    };
  });
}

export interface JournalLineRow { journalId: string; number: string; date: string | null; origin: string; ref: string; narration: string; line: number; accountId: string; accountCode: string; accountName: string; label: string; debitMinor: number; creditMinor: number }

/** Posted journals' lines, by date then journal, streamed (GL detail, journal and exit-pack vouchers). */
export async function* journalLines(tenantId: string): AsyncGenerator<{ journal: { id: string; number: string; date: string | null; origin: string; ref: string }; lines: JournalLineRow[] }> {
  const accounts = await Account.find({ tenantId }).select("code name").lean();
  const acc = new Map(accounts.map((a) => [sid(a._id), { code: sid((a as any).code), name: sid((a as any).name) }]));
  const cursor = JournalEntry.find({ tenantId, status: DOCUMENT_STATUS.POSTED }).sort({ "header.date": 1, _id: 1 }).lean().cursor();
  for await (const j of cursor) {
    const x = j as unknown as Record<string, any>;
    const journal = { id: sid(j._id), number: sid(x.header?.name) || sid(j._id), date: day(x.header?.date ?? x.createdAt), origin: sid(x.origin), ref: sid(x.header?.ref) };
    const lines = ((x.lineIds ?? []) as Array<Record<string, any>>)
      .filter((l) => l.accountId)
      .map((l, i) => ({ journalId: journal.id, number: journal.number, date: journal.date, origin: journal.origin, ref: journal.ref, narration: sid(x.header?.narration), line: i + 1, accountId: sid(l.accountId), accountCode: acc.get(sid(l.accountId))?.code ?? "", accountName: acc.get(sid(l.accountId))?.name ?? "", label: sid(l.label), debitMinor: toMinor(l.debit), creditMinor: toMinor(l.credit) }));
    yield { journal, lines };
  }
}
