"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { dayLabel, money } from "@/components/finance/statements/shared";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { stateLabel } from "@/lib/navigation/listText";

const load = async () => (await getJson("/api/v2/projects/timesheets")).items as any[];
const COLUMNS: Column[] = [
  { label: "Number", cell: (r) => r.timesheetNumber },
  { label: "Person", cell: (r) => r.employeeName },
  { label: "Project", cell: (r) => r.projectName },
  { label: "Week from", cell: (r) => dayLabel(r.weekStart) },
  { label: "Hours", cell: (r) => r.totalHours, right: true },
  { label: "Billable", cell: (r) => r.billableHours, right: true },
  { label: "Cost (₹)", cell: (r) => money(r.totalCostMinor), right: true },
  { label: "Status", cell: (r) => stateLabel(r.state) },
];

export default function TimesheetsPage() {
  return (
    <ModuleShell sections={projectsSidebarConfig} module="Projects" page="Timesheets">
      <ListPage title="Timesheets" subtitle="The latest 100 weekly timesheets." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No timesheets yet." }} />}
      </ListPage>
    </ModuleShell>
  );
}
