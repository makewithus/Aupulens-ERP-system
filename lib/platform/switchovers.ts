import type { KernelModuleName } from "@/lib/platform/featureFlags";

/**
 * PLT-27: where each module stands in its move to the kernel engine.
 * `shadow`: opt-in per company. `default_on`: every new company starts on it. `legacy_removed`: the old routes are gone.
 */
export type SwitchoverStatus = "shadow" | "default_on" | "legacy_removed";

export interface Switchover {
  flag: `settings.kernel.${KernelModuleName}.enabled`;
  status: SwitchoverStatus;
  owner: string;
  /** Last day (YYYY-MM-DD) the legacy routes may exist. */
  removeBy: string;
  /** Routes only the old engine needs. A route that serves both engines is not listed. */
  legacyRoutes: readonly string[];
  newRoutes: readonly string[];
  /** Screens still allowed to call a legacy route, and why. Remove the entry with the call. */
  screenExceptions?: Readonly<Record<string, string>>;
}

export const SWITCHOVERS: Record<KernelModuleName, Switchover> = {
  inventory: {
    flag: "settings.kernel.inventory.enabled",
    status: "default_on",
    owner: "Inventory",
    removeBy: "2027-06-30",
    legacyRoutes: ["/api/inventory/stock-moves", "/api/inventory/operations/returns"],
    newRoutes: ["/api/v2/docs/inventory.transfer", "/api/v2/inventory/moves", "/api/v2/inventory/quants", "/api/v2/inventory/valuation"],
    screenExceptions: {
      "app/inventory/stock-moves/page.tsx": "Lists and finishes old moves; creating one is refused on the kernel (KERNEL_USE_TRANSFERS).",
      "app/inventory/dashboard/page.tsx": "Reads old moves for the activity chart.",
      "app/inventory/reports/page.tsx": "Reads old moves for the movement report.",
      "app/inventory/operations/returns/page.tsx": "Returns have no kernel screen yet.",
      "app/finance/returns/page.tsx": "Returns have no kernel screen yet.",
    },
  },
  procurement: {
    flag: "settings.kernel.procurement.enabled",
    status: "default_on",
    owner: "Procurement",
    removeBy: "2027-06-30",
    legacyRoutes: ["/api/finance/purchase-orders"],
    newRoutes: ["/api/v2/docs/purchase.order", "/api/v2/docs/purchase.requisition", "/api/v2/docs/purchase.rfq", "/api/v2/purchase/vendors"],
    screenExceptions: {
      "app/finance/purchase-orders/page.tsx": "The route is a deprecated wrapper over the kernel purchase.order document.",
      "app/inventory/operations/popups/StockTransferPopup.tsx": "Reads the order list through the same wrapper.",
      "components/accounting/BillPopupContent.tsx": "Reads the order list through the same wrapper.",
    },
  },
  sales: {
    flag: "settings.kernel.sales.enabled",
    status: "default_on",
    owner: "Sales",
    removeBy: "2027-06-30",
    legacyRoutes: [],
    newRoutes: ["/api/v2/docs/sales.order", "/api/v2/docs/sales.quote", "/api/v2/docs/sales.invoice", "/api/v2/sales/orders"],
  },
  hr: {
    flag: "settings.kernel.hr.enabled",
    status: "default_on",
    owner: "HR",
    removeBy: "2027-06-30",
    legacyRoutes: ["/api/hr/payroll"],
    newRoutes: ["/api/v2/docs/hr.payroll_run", "/api/v2/hr/payroll-runs", "/api/v2/hr/bank-accounts"],
    screenExceptions: {
      "app/hr/payroll/page.tsx": "COR-20: companies not yet moved to kernel HR share this screen, and runs started on the old engine finish there.",
    },
  },
  manufacturing: {
    flag: "settings.kernel.manufacturing.enabled",
    status: "default_on",
    owner: "Manufacturing",
    removeBy: "2027-06-30",
    legacyRoutes: ["/api/manufacturing/bom"],
    newRoutes: ["/api/v2/docs/mfg.production_order", "/api/v2/manufacturing/boms", "/api/v2/manufacturing/orders", "/api/v2/manufacturing/routings"],
    screenExceptions: {
      "app/manufacturing/bom/page.tsx": "The old bill-of-materials screen; the kernel one has no edit form yet.",
      "app/inventory/operations/popups/BillOfMaterialPopup.tsx": "Edits an old bill of materials.",
    },
  },
  crm: {
    flag: "settings.kernel.crm.enabled",
    status: "default_on",
    owner: "CRM",
    removeBy: "2027-06-30",
    legacyRoutes: [],
    newRoutes: ["/api/v2/docs/crm.opportunity", "/api/v2/docs/crm.case", "/api/v2/docs/crm.contract", "/api/v2/crm/health"],
  },
  projects: {
    flag: "settings.kernel.projects.enabled",
    status: "shadow",
    owner: "Projects",
    removeBy: "2027-12-31",
    legacyRoutes: ["/api/projects"],
    newRoutes: ["/api/v2/docs/projects.project", "/api/v2/projects/timesheets", "/api/v2/projects/milestones", "/api/v2/projects/portfolio"],
  },
  logistics: {
    flag: "settings.kernel.logistics.enabled",
    status: "shadow",
    owner: "Logistics",
    removeBy: "2027-12-31",
    legacyRoutes: ["/api/manufacturing/shipments", "/api/manufacturing/customs-clearance"],
    newRoutes: ["/api/v2/docs/logistics.shipment", "/api/v2/logistics/shipments", "/api/v2/logistics/customs"],
  },
};

/** The kernel flags a new company starts with: every module whose switch-over is complete. All creation paths call this. */
export function defaultKernelSettings(): Partial<Record<KernelModuleName, { enabled: true }>> {
  return Object.fromEntries(
    Object.entries(SWITCHOVERS).filter(([, s]) => s.status !== "shadow").map(([name]) => [name, { enabled: true }]),
  );
}

/** Everything that must fail CI: an unregistered flag, an expired `removeBy`, or a screen on a switched module's legacy route. */
export function switchoverProblems(
  input: { flags: readonly string[]; today: string; screens: ReadonlyArray<{ path: string; source: string }> },
  register: Readonly<Record<string, Switchover>> = SWITCHOVERS,
): string[] {
  const problems: string[] = [];
  const registered = new Set<string>(Object.values(register).map((s) => s.flag));
  for (const flag of input.flags) if (!registered.has(flag)) problems.push(`${flag} is not in the switch-over register`);

  for (const [name, s] of Object.entries(register)) {
    if (s.status !== "legacy_removed" && s.removeBy < input.today) problems.push(`${name}: removeBy ${s.removeBy} has passed`);
    if (s.status === "shadow") continue;
    for (const route of s.legacyRoutes) {
      const call = new RegExp(`["'\`]${route.replace(/[.\\]/g, "\\$&")}(?![\\w-])`);
      for (const screen of input.screens) {
        if (call.test(screen.source) && !s.screenExceptions?.[screen.path]) problems.push(`${screen.path} calls ${route}, a legacy route of ${name}`);
      }
    }
  }
  return problems;
}
