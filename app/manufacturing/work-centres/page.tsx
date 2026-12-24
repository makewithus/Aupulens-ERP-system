"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { money } from "@/components/finance/statements/shared";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";

const load = async () => (await getJson("/api/v2/manufacturing/work-centres")).workCentres as any[];
const COLUMNS: Column[] = [
  { label: "Code", cell: (r) => r.code },
  { label: "Name", cell: (r) => r.name },
  { label: "Hours a day", cell: (r) => r.capacityHoursPerDay, right: true },
  { label: "Shifts a day", cell: (r) => r.shiftsPerDay, right: true },
  { label: "Labour per hour (₹)", cell: (r) => money(r.hourlyLabourRateMinor), right: true },
  { label: "Overhead per hour (₹)", cell: (r) => money(r.hourlyOverheadRateMinor), right: true },
  { label: "In use", cell: (r) => (r.active ? "Yes" : "No") },
];

export default function WorkCentresPage() {
  return (
    <ModuleShell sections={manufacturingSidebarConfig} module="Manufacturing" page="Work Centres">
      <ListPage title="Work Centres" subtitle="Machines and stations, with their daily capacity and hourly cost." load={load}>
        {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No work centres yet." }} />}
      </ListPage>
    </ModuleShell>
  );
}
