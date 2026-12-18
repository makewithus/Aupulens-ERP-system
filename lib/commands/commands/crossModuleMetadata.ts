import { registerCommand } from "@/lib/commands/registry";
import type { CommandDefinition, DraftResult, ResolvedCommand } from "@/lib/commands/types";

function pureStubBuild(defId: string): CommandDefinition["build"] {
  return (resolved: ResolvedCommand): DraftResult => ({
    draft: { commandId: defId, resolved: Object.fromEntries(Object.entries(resolved.slots).map(([k, v]) => [k, v.label ?? v.value ?? null])) },
    checks: [],
    subject: { type: defId, id: "pending", label: defId },
  });
}

export type CommandMeta = Omit<CommandDefinition, "build">;

export const CROSS_MODULE_META_LIST: CommandMeta[] = [
  {
    id: "sales.quote.create",
    module: "sales",
    kind: "write",
    version: 1,
    permission: "sales.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.78,
    formHref: "/sales/quotations/new",
    examples: ["Create quote of ₹50,000 for Acme Traders for Cloud Implementation"],
    slots: [
      { name: "party", type: "party", required: true, description: "Customer name", filter: { partyRole: "customer" } },
      { name: "item", type: "text", required: true, description: "Quoted product or service description" },
      { name: "quantity", type: "quantity", required: false, defaultText: "1", description: "Quantity" },
      { name: "amount", type: "money", required: true, description: "Total quoted amount" },
      { name: "date", type: "date", required: false, description: "Quote date" },
    ],
  },
  {
    id: "proc.requisition.create",
    module: "procurement",
    kind: "write",
    version: 1,
    permission: "procurement.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.78,
    formHref: "/purchase/requisitions",
    examples: ["Request 20 Laptops for procurement"],
    slots: [
      { name: "item", type: "text", required: true, description: "Requested item description" },
      { name: "quantity", type: "quantity", required: true, description: "Requested quantity" },
      { name: "amount", type: "money", required: false, description: "Estimated unit or total cost" },
      { name: "date", type: "date", required: false, description: "Needed-by date" },
    ],
  },
  {
    id: "inv.stock.transfer",
    module: "inventory",
    kind: "write",
    version: 1,
    permission: "inventory.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.8,
    formHref: "/inventory/transfers",
    examples: ["Stock transfer 25 Steel Rods inside warehouse"],
    slots: [
      { name: "item", type: "text", required: true, description: "Item name or code" },
      { name: "quantity", type: "quantity", required: true, description: "Quantity to transfer" },
      { name: "memo", type: "text", required: false, description: "Transfer note" },
    ],
  },
  {
    id: "mfg.order.create",
    module: "manufacturing",
    kind: "write",
    version: 1,
    permission: "manufacturing.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.8,
    formHref: "/manufacturing/manufacturing",
    examples: ["Produce 50 Electric Motors"],
    slots: [
      { name: "item", type: "text", required: true, description: "Finished product name or code" },
      { name: "quantity", type: "quantity", required: true, description: "Quantity to manufacture" },
      { name: "date", type: "date", required: false, description: "Scheduled start date" },
    ],
  },
  {
    id: "hr.leave.decide",
    module: "hr",
    kind: "write",
    version: 1,
    permission: "hr.approve",
    sensitivity: "sensitive",
    undoClass: "U3",
    confidenceThreshold: 0.85,
    formHref: "/hr/leave",
    examples: ["Approve leave for Rohan Verma"],
    slots: [
      { name: "employee", type: "text", required: true, description: "Employee name or code" },
      { name: "decision", type: "selector", required: true, description: "approve or reject", filter: { selectorOptions: ["approve", "reject"] } },
      { name: "memo", type: "text", required: false, description: "Decision note" },
    ],
  },
  {
    id: "crm.case.create",
    module: "crm",
    kind: "write",
    version: 1,
    permission: "crm.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.78,
    formHref: "/crm/cases",
    examples: ["Open support case for Acme Traders: Shipment delayed by 2 days"],
    slots: [
      { name: "party", type: "party", required: true, description: "Customer party", filter: { partyRole: "customer" } },
      { name: "subject", type: "text", required: true, description: "Case title/subject" },
      { name: "severity", type: "selector", required: false, defaultText: "Medium", description: "Low, Medium, High, Critical" },
    ],
  },
  {
    id: "log.shipment.create",
    module: "logistics",
    kind: "write",
    version: 1,
    permission: "logistics.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.78,
    formHref: "/logistics",
    examples: ["Book shipment from Mumbai to Delhi via road for ₹1,50,000"],
    slots: [
      { name: "origin", type: "text", required: true, description: "Origin city/hub" },
      { name: "destination", type: "text", required: true, description: "Destination city/hub" },
      { name: "mode", type: "selector", required: false, defaultText: "road", description: "air, sea, road, rail, courier" },
      { name: "amount", type: "money", required: false, description: "Declared goods value" },
    ],
  },
  {
    id: "proj.timesheet.log",
    module: "projects",
    kind: "write",
    version: 1,
    permission: "projects.write",
    sensitivity: "routine",
    undoClass: "U2",
    confidenceThreshold: 0.78,
    formHref: "/projects/dashboard",
    examples: ["Log 8 hours for Arjun on Apollo ERP"],
    slots: [
      { name: "hours", type: "quantity", required: true, description: "Hours worked" },
      { name: "employee", type: "text", required: true, description: "Employee name" },
      { name: "project", type: "text", required: true, description: "Project name or code" },
      { name: "date", type: "date", required: false, description: "Work date" },
    ],
  },
];

export const CROSS_MODULE_META = Object.fromEntries(CROSS_MODULE_META_LIST.map((m) => [m.id, m])) as Record<string, CommandMeta>;

/** Registers pure metadata stubs so offline unit/eval gates run with zero DB or env requirements. */
export function registerCrossModuleMetadata(): void {
  for (const meta of CROSS_MODULE_META_LIST) {
    registerCommand({ ...meta, build: pureStubBuild(meta.id) });
  }
}

