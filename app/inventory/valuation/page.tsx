"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { cardSurfaceClass, money } from "@/components/finance/statements/shared";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";

const load = () => getJson("/api/v2/inventory/valuation");
const COLUMNS: Column[] = [
  { label: "Item", cell: (r) => r.itemName },
  { label: "Warehouse", cell: (r) => r.warehouseName },
  { label: "Quantity", cell: (r) => r.qty, right: true },
  { label: "Value (₹)", cell: (r) => money(r.valueMinor), right: true },
];

export default function ValuationPage() {
  return (
    <ModuleShell sections={inventorySidebarConfig} module="Inventory" page="Valuation">
      <ListPage title="Valuation" subtitle="Stock value today, compared with the inventory accounts in the ledger." load={load}>
        {(v) => (
          <>
            <dl className={`${cardSurfaceClass} grid gap-4 p-4 sm:grid-cols-3`}>
              {([["Stock value (₹)", v.valuationTotalMinor], ["Ledger balance (₹)", v.glTotalMinor], ["Difference (₹)", v.diffMinor]] as const).map(([label, minor]) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="font-mono text-lg tabular-nums">{money(minor)}</dd>
                </div>
              ))}
            </dl>
            <RecordTable rows={v.rows} columns={COLUMNS} empty={{ text: "No valued stock yet. Receive goods to see their value here.", link: { label: "Open receipts", href: "/inventory/operations/receipts" } }} />
          </>
        )}
      </ListPage>
    </ModuleShell>
  );
}
