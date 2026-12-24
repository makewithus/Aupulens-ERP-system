"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { money } from "@/components/finance/statements/shared";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { dateLabel, stateLabel } from "@/lib/navigation/listText";

const load = async () => {
  const [milestones, projects] = await Promise.all([getJson("/api/v2/docs/projects.milestone?limit=200"), getJson("/api/projects")]);
  const name = new Map(projects.data.map((p: any) => [p._id, p.name]));
  return milestones.items.map((m: any) => ({ ...m, projectName: name.get(m.projectId) })) as any[];
};
const COLUMNS: Column[] = [
  { label: "Project", cell: (r) => r.projectName },
  { label: "Milestone", cell: (r) => r.title },
  { label: "Due", cell: (r) => dateLabel(r.dueDate) },
  { label: "Amount before tax (₹)", cell: (r) => money(r.amountMinor), right: true },
  { label: "Status", cell: (r) => stateLabel(r.state) },
];

export default function ProjectBillingPage() {
  return (
    <ModuleShell sections={projectsSidebarConfig} module="Projects" page="Billing">
      <ListPage title="Billing" subtitle="Project milestones and whether they are billed. Shows the latest 200." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No billing milestones yet." }} />}
      </ListPage>
    </ModuleShell>
  );
}
