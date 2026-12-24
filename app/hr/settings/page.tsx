"use client";

import { getJson, ListPage, RecordTable, type Column } from "@/components/navigation/RecordList";
import { dateLabel } from "@/lib/navigation/listText";

const NAMES: Record<string, string> = {
  PF: "Provident fund", EPS: "Pension (EPS)", EDLI: "Insurance (EDLI)", PF_ADMIN: "Provident fund admin charge", ESI: "Employee state insurance",
  PT: "Professional tax", LWF: "Labour welfare fund", TDS_392: "Income tax on salary", GRATUITY: "Gratuity",
};
const load = async () => (await getJson("/api/v2/hr/statutory-schemes")).schemes as any[];
const COLUMNS: Column[] = [
  { label: "Scheme", cell: (r) => NAMES[r.code] ?? r.code },
  { label: "State", cell: (r) => r.stateCode ?? "All India" },
  { label: "From", cell: (r) => dateLabel(r.effectiveFrom) },
  { label: "To", cell: (r) => dateLabel(r.effectiveTo) ?? "Current" },
  { label: "Checked", cell: (r) => (r.verificationStatus === "VERIFIED" ? "Yes" : "Needs review") },
];

export default function HrSettingsPage() {
  return (
    <ListPage title="HR Settings" subtitle="Statutory schemes payroll uses, with the dates each rate applies." load={load}>
      {(rows) => <RecordTable rows={rows} columns={COLUMNS} empty={{ text: "No statutory schemes are set up." }} />}
    </ListPage>
  );
}
