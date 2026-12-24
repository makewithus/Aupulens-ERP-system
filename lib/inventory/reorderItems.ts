import InventoryItem from "@/models/inventory/InventoryItem";
import Product from "@/models/inventory/Product";
import { kernelOnHand } from "@/lib/inventory/locations";
import { productObjectIds } from "@/lib/inventory/stockQuantity";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { STOCK_LEVEL_STATUS } from "@/lib/constants/statuses";

/**
 * F60: reorder items (`InventoryItem`) with their live quantity. The kernel stock engine never writes
 * `InventoryItem.quantity`, so for those companies it is read from the kernel stock of the product with the same code
 * (the product form stores the code, or the product id when there is none). Other companies get the stored rows as they are.
 */
export async function reorderItems(tenantId: string): Promise<any[]> {
  const items = await InventoryItem.find({ tenantId }).lean<any[]>();
  return (await isKernelModuleEnabled(tenantId, "inventory")) ? withKernelQuantity(tenantId, items) : items;
}

async function withKernelQuantity(tenantId: string, items: any[]) {
  const products = await Product.find({ tenantId }).select("tab_general_information.default_code").lean<any[]>();
  const idOf = new Map<string, string>();
  for (const p of products) {
    idOf.set(String(p._id), String(p._id));
    if (p.tab_general_information?.default_code) idOf.set(String(p.tab_general_information.default_code), String(p._id));
  }
  const onHand = await kernelOnHand(tenantId, productObjectIds(products.map((p) => p._id)));
  return items.map((item) => {
    const id = idOf.get(String(item.itemCode));
    if (!id) return item; // not a catalogue product, so the kernel holds no stock of it
    const quantity = onHand.get(id) ?? 0;
    const status = quantity <= 0 ? STOCK_LEVEL_STATUS.OUT_OF_STOCK : quantity <= (item.reorderLevel || 0) ? STOCK_LEVEL_STATUS.LOW_STOCK : STOCK_LEVEL_STATUS.IN_STOCK;
    return { ...item, quantity, status, totalValue: quantity * (item.unitCost || 0) };
  });
}

export const isCritical = (i: any) => i.quantity > 0 && i.quantity <= i.reorderLevel * 0.5;
const BANDS: Record<string, (i: any) => boolean> = {
  out_of_stock: (i) => i.quantity <= 0,
  critical: isCritical,
  low_stock: (i) => i.quantity > i.reorderLevel * 0.5,
};

/** Kernel companies' items at or below their reorder level, lowest first; null when the company is on the old engine. */
export async function kernelReorderAlerts(tenantId: string, filter: { status?: string | null; warehouse?: string | null; search?: RegExp } = {}) {
  if (!(await isKernelModuleEnabled(tenantId, "inventory"))) return null;
  const all = (await reorderItems(tenantId)).filter((i) => i.quantity <= i.reorderLevel).sort((a, b) => a.quantity - b.quantity);
  const band = filter.status ? BANDS[filter.status] : undefined;
  const alerts = all.filter((i) =>
    (!band || band(i)) &&
    (!filter.warehouse || filter.warehouse === "all" || i.warehouse === filter.warehouse) &&
    (!filter.search || [i.name, i.itemCode, i.category].some((v) => filter.search!.test(String(v ?? "")))));
  return { all, alerts };
}
