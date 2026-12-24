"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { dateLabel, stateLabel } from "@/lib/navigation/listText";

const load = async () => (await getJson("/api/v2/manufacturing/inspections")).items as any[];
const COLUMNS: Column[] = [
  { label: "Date", cell: (r) => dateLabel(r.inspectedAt) },
  { label: "Production order", cell: (r) => r.documentNumber },
  { label: "Item", cell: (r) => r.itemName },
  { label: "Checks", cell: (r) => r.checks, right: true },
  { label: "Failed", cell: (r) => r.failedChecks, right: true },
  { label: "Result", cell: (r) => stateLabel(r.result) },
];

export default function QualityPage() {
  return (
    <ModuleShell sections={manufacturingSidebarConfig} module="Manufacturing" page="Quality">
      <ListPage title="Quality" subtitle="Inspections recorded when production orders are completed." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No inspections yet. They appear when a production order is completed with a checklist.", link: { label: "Open production orders", href: "/manufacturing/manufacturing" } }} />}
      </ListPage>
    </ModuleShell>
  );
}
