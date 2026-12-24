"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { dateLabel } from "@/lib/navigation/listText";

const load = async () => (await getJson("/api/v2/inventory/counts")).items as any[];
const COLUMNS: Column[] = [
  { label: "Counted on", cell: (r) => dateLabel(r.countedAt) },
  { label: "Item", cell: (r) => r.itemName },
  { label: "Warehouse", cell: (r) => r.warehouse },
  { label: "Counted quantity", cell: (r) => r.countedQty, right: true },
  { label: "Note", cell: (r) => r.note ?? "" },
];

export default function CountsPage() {
  return (
    <ModuleShell sections={inventorySidebarConfig} module="Inventory" page="Counts">
      <ListPage title="Counts" subtitle="Physical stock counts, newest first." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No stock counts are recorded. To correct a quantity now, add a stock move.", link: { label: "Open stock moves", href: "/inventory/stock-moves" } }} />}
      </ListPage>
    </ModuleShell>
  );
}
