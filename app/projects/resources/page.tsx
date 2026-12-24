"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { projectsSidebarConfig } from "@/config/sidebar/projects";

const load = async () => (await getJson("/api/v2/projects/resources")).items as any[];
const COLUMNS: Column[] = [
  { label: "Person", cell: (r) => r.name },
  { label: "Projects", cell: (r) => r.projects, right: true },
  { label: "Hours", cell: (r) => r.hours, right: true },
  { label: "Billable hours", cell: (r) => r.billableHours, right: true },
];

export default function ResourcesPage() {
  return (
    <ModuleShell sections={projectsSidebarConfig} module="Projects" page="Resources">
      <ListPage title="Resources" subtitle="Hours logged per person in the last four weeks." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No hours logged in the last four weeks.", link: { label: "Open timesheets", href: "/projects/timesheets" } }} />}
      </ListPage>
    </ModuleShell>
  );
}
