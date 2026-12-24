"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";

const load = async () => (await getJson("/api/v2/manufacturing/routings")).routings as any[];
const COLUMNS: Column[] = [
  { label: "Code", cell: (r) => r.code },
  { label: "Name", cell: (r) => r.name },
  { label: "Version", cell: (r) => r.version, right: true },
  { label: "Steps", cell: (r) => [...(r.operations ?? [])].sort((a: any, b: any) => a.seq - b.seq).map((o: any) => o.name).join(", ") },
  { label: "In use", cell: (r) => (r.active ? "Yes" : "No") },
];

export default function RoutingsPage() {
  return (
    <ModuleShell sections={manufacturingSidebarConfig} module="Manufacturing" page="Routings">
      <ListPage title="Routings" subtitle="The steps each product goes through, in order." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No routings yet." }} />}
      </ListPage>
    </ModuleShell>
  );
}
