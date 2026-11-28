import { ERP_MODULE_PALETTE } from "@/lib/constants/brandColors";

export interface InventoryCategorySlice {
  name: string;
  value: number;
  count?: number;
  color: string;
}

export interface InventoryCategoryDonuts {
  quantitySlices: InventoryCategorySlice[];
  valuationSlices: InventoryCategorySlice[];
}

/**
 * Builds consistent category distribution slices for both Quantity and Valuation
 * donuts from canonical Product + Stock items, assigning each category a single
 * deterministic color across both charts and excluding non-positive net totals.
 */
export function buildInventoryCategoryDonuts(
  stockItems: ReadonlyArray<{
    category?: unknown;
    quantity?: unknown;
    totalValue?: unknown;
    unitCost?: unknown;
  }>,
): InventoryCategoryDonuts {
  const byCategory = new Map<string, { qty: number; val: number; count: number }>();

  for (const item of stockItems || []) {
    const category =
      typeof item?.category === "string" && item.category.trim()
        ? item.category.trim()
        : "General";
    const qty = Number(item?.quantity) || 0;
    const rawVal =
      item?.totalValue !== undefined && item?.totalValue !== null
        ? Number(item.totalValue) || 0
        : qty * (Number(item?.unitCost) || 0);

    const prev = byCategory.get(category) ?? { qty: 0, val: 0, count: 0 };
    byCategory.set(category, {
      qty: prev.qty + qty,
      val: prev.val + rawVal,
      count: prev.count + (qty > 0 ? 1 : 0),
    });
  }

  // Deterministic category-to-color assignment sorted alphabetically so a given
  // category always shares the exact same color across Quantity & Value donuts.
  const colorByCategory = new Map<string, string>();
  const sortedNames = Array.from(byCategory.keys()).sort((a, b) => a.localeCompare(b));
  sortedNames.forEach((name, index) => {
    colorByCategory.set(name, ERP_MODULE_PALETTE[index % ERP_MODULE_PALETTE.length]);
  });

  const quantitySlices: InventoryCategorySlice[] = [];
  const valuationSlices: InventoryCategorySlice[] = [];

  for (const [name, totals] of byCategory.entries()) {
    const color = colorByCategory.get(name) ?? ERP_MODULE_PALETTE[0];
    if (totals.qty > 0) {
      quantitySlices.push({ name, value: totals.qty, count: totals.count, color });
    }
    const roundedVal = Math.round(totals.val);
    if (roundedVal > 0) {
      valuationSlices.push({ name, value: roundedVal, color });
    }
  }

  return { quantitySlices, valuationSlices };
}

