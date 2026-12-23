import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

/**
 * §61.14 #19: with kernel inventory on, the Receipts, Deliveries and Returns screens still read the old StockTransfer
 * shape. This maps a kernel `inventory_transfers` record to it (the kernel fields stay on the result too).
 */
const TYPE_OPERATIONS: Record<string, string[]> = {
  incoming: ["receipt", "return_in"],
  outgoing: ["delivery", "return_out"],
  internal: ["internal", "mfg_issue", "mfg_output", "adjustment"],
};
const STATE_STATUS: Record<string, string> = {
  draft: DOCUMENT_STATUS.DRAFT,
  qc: DOCUMENT_STATUS.PENDING_APPROVAL,
  ready: DOCUMENT_STATUS.APPROVED,
  done: DOCUMENT_STATUS.CLOSED,
  cancelled: DOCUMENT_STATUS.CANCELLED,
};

export const legacyStatusOf = (state: string) => STATE_STATUS[state];

export async function toLegacyTransfers(tenantId: string, docs: any[]): Promise<Record<string, any>[]> {
  const rows = docs.map((d) => (typeof d?.toObject === "function" ? d.toObject() : d));
  const partyIds = rows.map((d) => d.partyId).filter(Boolean);
  const names = new Map<string, string>();
  if (partyIds.length) {
    const filter = { tenantId, _id: { $in: partyIds } };
    const [customers, vendors, parties] = await Promise.all([
      Customer.find(filter).select("header.name").lean<any[]>(),
      Vendor.find(filter).select("name").lean<any[]>(),
      Party.find(filter).select("displayName").lean<any[]>(),
    ]);
    for (const p of [...customers, ...vendors, ...parties]) names.set(String(p._id), p.header?.name ?? p.name ?? p.displayName);
  }
  return rows.map((d) => ({
    ...d,
    header: {
      name: d.number,
      operationType: Object.keys(TYPE_OPERATIONS).find((t) => TYPE_OPERATIONS[t].includes(d.operation)) ?? "internal",
      scheduledDate: d.scheduledAt,
      sourceDocument: d.source?.number,
      ...(d.partyId ? { partnerId: { _id: d.partyId, header: { name: names.get(String(d.partyId)) ?? "" } } } : {}),
    },
    operations_tab: (d.lines ?? []).map((l: any) => ({
      _id: l._id,
      productId: { _id: l.itemId, header: { name: l.itemName ?? "" }, tab_general_information: { default_code: l.itemCode } },
      demand: l.qtyDemand,
      done: l.qtyDone,
    })),
    status: legacyStatusOf(d.state),
    // The kernel keeps no separate QC result: goods in QC are pending until the transfer is validated.
    ...(d.state === "qc" ? { qcStatus: "pending" } : {}),
    chatter: [],
  }));
}

/** The kernel transfers that match the old list's filters: the newest `take`, in the old shape, and how many match. */
export async function listKernelTransfers(tenantId: string, params: URLSearchParams, take?: number) {
  const and: Record<string, unknown>[] = [{ tenantId }];
  const type = params.get("type");
  if (type) and.push({ operation: { $in: TYPE_OPERATIONS[type] ?? [] } });
  const status = params.get("status");
  if (status && status !== "all") and.push({ state: { $in: Object.keys(STATE_STATUS).filter((s) => STATE_STATUS[s] === status) } });
  const partnerId = params.get("customerId");
  if (partnerId) and.push({ partyId: partnerId });
  const search = params.get("search")?.trim();
  if (search) {
    const re = { $regex: search.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*"), $options: "i" };
    const found = await Promise.all([
      Customer.find({ tenantId, "header.name": re }).select("_id").lean<any[]>(),
      Vendor.find({ tenantId, name: re }).select("_id").lean<any[]>(),
      Party.find({ tenantId, displayName: re }).select("_id").lean<any[]>(),
    ]);
    and.push({ $or: [{ number: re }, { partyId: { $in: found.flat().map((p) => p._id) } }] });
  }
  const from = params.get("dateFrom");
  const to = params.get("dateTo");
  if (from && !Number.isNaN(Date.parse(from))) and.push({ scheduledAt: { $gte: new Date(from) } });
  if (to && !Number.isNaN(Date.parse(to))) {
    const end = new Date(to);
    end.setHours(23, 59, 59, 999);
    and.push({ scheduledAt: { $lte: end } });
  }
  const query = InventoryTransfer.find({ $and: and } as any).sort({ createdAt: -1 });
  if (take) query.limit(take);
  const [docs, total] = await Promise.all([query.lean<any[]>(), InventoryTransfer.countDocuments({ $and: and } as any)]);
  return { transfers: await toLegacyTransfers(tenantId, docs), total };
}
