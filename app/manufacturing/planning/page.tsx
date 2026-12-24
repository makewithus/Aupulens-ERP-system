"use client";

import { getJson, ListPage, ModuleShell, RecordTable, type Column } from "@/components/navigation/RecordList";
import { SECTION_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { dateLabel } from "@/lib/navigation/listText";

const load = async () => (await getJson("/api/v2/manufacturing/mrp?horizonDays=30")).mrp;
const item: Column = { label: "Item", cell: (r) => r.itemCode };
const MAKE: Column[] = [item, { label: "Quantity to make", cell: (r) => r.qtyNeeded, right: true }, { label: "Needed by", cell: (r) => dateLabel(r.earliestDueDate) }];
const BUY: Column[] = [
  item,
  { label: "Needed", cell: (r) => r.grossDemandQty, right: true },
  { label: "In stock", cell: (r) => r.availableQty, right: true },
  { label: "On order", cell: (r) => r.onOrderQty, right: true },
  { label: "Short by", cell: (r) => r.qtyShortfall, right: true },
];
const LOAD: Column[] = [
  { label: "Work centre", cell: (r) => r.name },
  { label: "Hours needed", cell: (r) => r.hoursRequired, right: true },
  { label: "Hours available", cell: (r) => r.capacityHours, right: true },
  { label: "Used", cell: (r) => `${r.utilizationPct}%`, right: true },
];

export default function PlanningPage() {
  return (
    <ModuleShell sections={manufacturingSidebarConfig} module="Manufacturing" page="Planning">
      <ListPage title="Planning" subtitle="What to make and buy for confirmed sales orders due in the next 30 days." load={load}>
        {(plan) => (
          <>
            <h2 className={SECTION_TITLE_CLASS}>To make</h2>
            <RecordTable rows={plan.suggestedProductionOrders} columns={MAKE} empty={{ text: "Nothing to make for the orders due in this period.", link: { label: "Open production orders", href: "/manufacturing/manufacturing" } }} />
            <h2 className={SECTION_TITLE_CLASS}>To buy</h2>
            <RecordTable rows={plan.suggestedPurchaseRequisitions} columns={BUY} empty={{ text: "No material shortages found." }} />
            <h2 className={SECTION_TITLE_CLASS}>Work centre load</h2>
            <RecordTable rows={plan.workCentreLoads} columns={LOAD} empty={{ text: "No work centres yet." }} />
          </>
        )}
      </ListPage>
    </ModuleShell>
  );
}
