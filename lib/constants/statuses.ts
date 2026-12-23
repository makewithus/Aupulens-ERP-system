/**
 * ============================================================
 *  UNIVERSAL DOCUMENT STATUS WORKFLOW
 * ============================================================
 *
 *  DRAFT → PENDING_APPROVAL → APPROVED → POSTED → CLOSED
 *                  ↘ REJECTED
 *                  ↘ CANCELLED
 *
 *  This file is the SINGLE SOURCE OF TRUTH for all document /
 *  transaction statuses across every module.
 *
 *  ⚠  NEVER hard-code status strings elsewhere — always import
 *     from this file.
 * ============================================================
 */

// --------------- Universal Document Status -------------------

export const DOCUMENT_STATUS = {
  DRAFT: "draft",
  PENDING_APPROVAL: "pending_approval",
  APPROVED: "approved",
  POSTED: "posted",
  CLOSED: "closed",
  REJECTED: "rejected",
  CANCELLED: "cancelled",
} as const;

/** Ordered array – usable in Mongoose `enum` validators */
export const DOCUMENT_STATUS_VALUES = Object.values(DOCUMENT_STATUS);
// → ["draft","pending_approval","approved","posted","closed","rejected","cancelled"]

/** TypeScript union type for any document status field */
export type DocumentStatus =
  (typeof DOCUMENT_STATUS)[keyof typeof DOCUMENT_STATUS];

// ============================================================
//  PRODUCTS (Sales catalog) — a product's lifecycle is publish/unpublish,
//  not the approval-workflow lifecycle of an accounting document, so it
//  gets its own enum rather than (mis)reusing DOCUMENT_STATUS.
// ============================================================
export const PRODUCT_STATUS = {
  DRAFT: "draft",
  PUBLISHED: "published",
} as const;
export const PRODUCT_STATUS_VALUES = Object.values(PRODUCT_STATUS);
export type ProductStatus = (typeof PRODUCT_STATUS)[keyof typeof PRODUCT_STATUS];

// --------------- Valid Transitions ---------------------------

export const DOCUMENT_STATUS_TRANSITIONS: Record<
  DocumentStatus,
  DocumentStatus[]
> = {
  [DOCUMENT_STATUS.DRAFT]: [
    DOCUMENT_STATUS.PENDING_APPROVAL,
    DOCUMENT_STATUS.CANCELLED,
  ],
  [DOCUMENT_STATUS.PENDING_APPROVAL]: [
    DOCUMENT_STATUS.APPROVED,
    DOCUMENT_STATUS.REJECTED,
    DOCUMENT_STATUS.CANCELLED,
  ],
  [DOCUMENT_STATUS.APPROVED]: [
    DOCUMENT_STATUS.POSTED,
    DOCUMENT_STATUS.CANCELLED,
  ],
  [DOCUMENT_STATUS.POSTED]: [DOCUMENT_STATUS.CLOSED],
  [DOCUMENT_STATUS.CLOSED]: [],
  [DOCUMENT_STATUS.REJECTED]: [DOCUMENT_STATUS.DRAFT], // can re-draft after rejection
  [DOCUMENT_STATUS.CANCELLED]: [],
};

// --------------- Helpers -------------------------------------

/**
 * Check whether moving from `current` → `next` is allowed.
 */
export function isValidTransition(
  current: DocumentStatus,
  next: DocumentStatus,
): boolean {
  return (DOCUMENT_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

/**
 * Return the list of statuses the document can move to from `current`.
 */
export function getNextStatuses(current: DocumentStatus): DocumentStatus[] {
  return DOCUMENT_STATUS_TRANSITIONS[current] ?? [];
}

// --------------- UI Helpers ----------------------------------

/** Human-readable labels */
export const DOCUMENT_STATUS_LABELS: Record<DocumentStatus, string> = {
  [DOCUMENT_STATUS.DRAFT]: "Draft",
  [DOCUMENT_STATUS.PENDING_APPROVAL]: "Pending Approval",
  [DOCUMENT_STATUS.APPROVED]: "Approved",
  [DOCUMENT_STATUS.POSTED]: "Posted",
  [DOCUMENT_STATUS.CLOSED]: "Closed",
  [DOCUMENT_STATUS.REJECTED]: "Rejected",
  [DOCUMENT_STATUS.CANCELLED]: "Cancelled",
};

/** Tailwind-friendly badge colours (bg + text) */
export const DOCUMENT_STATUS_COLORS: Record<
  DocumentStatus,
  { bg: string; text: string }
> = {
  [DOCUMENT_STATUS.DRAFT]: {
    bg: "bg-muted/30 border-border/40",
    text: "text-muted-foreground",
  },
  [DOCUMENT_STATUS.PENDING_APPROVAL]: {
    bg: "bg-yellow-500/15 border-yellow-500/30",
    text: "text-yellow-800 dark:text-yellow-300",
  },
  [DOCUMENT_STATUS.APPROVED]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [DOCUMENT_STATUS.POSTED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [DOCUMENT_STATUS.CLOSED]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
  [DOCUMENT_STATUS.REJECTED]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-800 dark:text-red-300",
  },
  [DOCUMENT_STATUS.CANCELLED]: {
    bg: "bg-orange-500/15 border-orange-500/30",
    text: "text-orange-800 dark:text-orange-300",
  },
};

// ============================================================
//  DOMAIN-SPECIFIC STATUSES  (non-document entities)
//  Still centralised here so nothing is hard-coded elsewhere.
// ============================================================

// --- Entity / Resource Status (User, Warehouse, FreightProvider) ---
export const ENTITY_STATUS = {
  ACTIVE: "active",
  INACTIVE: "inactive",
  MAINTENANCE: "maintenance",
} as const;
export const ENTITY_STATUS_VALUES = Object.values(ENTITY_STATUS);
export type EntityStatus = (typeof ENTITY_STATUS)[keyof typeof ENTITY_STATUS];

// --- Inventory Stock Level ---
export const STOCK_LEVEL_STATUS = {
  IN_STOCK: "in-stock",
  LOW_STOCK: "low-stock",
  OUT_OF_STOCK: "out-of-stock",
  RESERVED: "reserved",
} as const;
export const STOCK_LEVEL_STATUS_VALUES = Object.values(STOCK_LEVEL_STATUS);
export type StockLevelStatus =
  (typeof STOCK_LEVEL_STATUS)[keyof typeof STOCK_LEVEL_STATUS];

// --- Batch Lifecycle ---
export const BATCH_STATUS = {
  ACTIVE: "active",
  EXPIRED: "expired",
  QUARANTINE: "quarantine",
  RELEASED: "released",
} as const;
export const BATCH_STATUS_VALUES = Object.values(BATCH_STATUS);
export type BatchStatus = (typeof BATCH_STATUS)[keyof typeof BATCH_STATUS];

// --- Batch Customs ---
export const BATCH_CUSTOMS_STATUS = {
  PENDING: "pending",
  CLEARED: "cleared",
  BONDED: "bonded",
} as const;
export const BATCH_CUSTOMS_STATUS_VALUES = Object.values(BATCH_CUSTOMS_STATUS);

// --- Bank Reconciliation ---
export const RECONCILIATION_STATUS = {
  MATCHED: "matched",
  UNMATCHED: "unmatched",
  IGNORED: "ignored",
} as const;
export const RECONCILIATION_STATUS_VALUES = Object.values(
  RECONCILIATION_STATUS,
);
export type ReconciliationStatus =
  (typeof RECONCILIATION_STATUS)[keyof typeof RECONCILIATION_STATUS];

// --- Task Lifecycle ---
export const TASK_STATUS = {
  TODO: "todo",
  IN_PROGRESS: "in_progress",
  REVIEW: "review",
  DONE: "done",
} as const;
export const TASK_STATUS_VALUES = Object.values(TASK_STATUS);
export type TaskStatus = (typeof TASK_STATUS)[keyof typeof TASK_STATUS];

// --- Project Lifecycle ---
export const PROJECT_STATUS = {
  PLANNING: "planning",
  ACTIVE: "active",
  ON_HOLD: "on_hold",
  COMPLETED: "completed",
  CANCELLED: "cancelled",
} as const;
export const PROJECT_STATUS_VALUES = Object.values(PROJECT_STATUS);
export type ProjectStatus =
  (typeof PROJECT_STATUS)[keyof typeof PROJECT_STATUS];

// --- Organization / Subscription ---
export const SUBSCRIPTION_STATUS = {
  TRIAL: "trial",
  ACTIVE: "active",
  SUSPENDED: "suspended",
  CANCELLED: "cancelled",
} as const;
export const SUBSCRIPTION_STATUS_VALUES = Object.values(SUBSCRIPTION_STATUS);
export type SubscriptionStatus =
  (typeof SUBSCRIPTION_STATUS)[keyof typeof SUBSCRIPTION_STATUS];

// --- Payment State (for Invoices / Bills) ---
export const PAYMENT_STATE = {
  NOT_PAID: "not_paid",
  IN_PAYMENT: "in_payment",
  PAID: "paid",
  PARTIAL: "partial",
  OVERDUE: "overdue",
} as const;
export const PAYMENT_STATE_VALUES = Object.values(PAYMENT_STATE);
export type PaymentState = (typeof PAYMENT_STATE)[keyof typeof PAYMENT_STATE];

// --- Logistics / Shipment Tracking ---
export const SHIPMENT_TRACKING_STATUS = {
  SCHEDULED: "scheduled",
  PENDING: "pending",
  IN_TRANSIT: "in-transit",
  CUSTOMS: "customs",
  LANDED: "landed",
  DELIVERED: "delivered",
  DELAYED: "delayed",
  CANCELLED: "cancelled",
} as const;
export const SHIPMENT_TRACKING_STATUS_VALUES = Object.values(
  SHIPMENT_TRACKING_STATUS,
);
export type ShipmentTrackingStatus =
  (typeof SHIPMENT_TRACKING_STATUS)[keyof typeof SHIPMENT_TRACKING_STATUS];

// --- Production / Manufacturing Flow ---
// Flow: Demand → Production Order → Reserve Materials → Issue Materials
//       → In Production → QC → (Pass → Finished | Fail → Rework → back to Production)
export const PRODUCTION_STATUS = {
  DEMAND_FORECAST: "demand_forecast",
  PRODUCTION_ORDER: "production_order",
  MATERIAL_RESERVED: "material_reserved",
  MATERIAL_ISSUED: "material_issued",
  IN_PRODUCTION: "in_production",
  QC_PENDING: "qc_pending",
  QC_PASSED: "qc_passed",
  QC_FAILED: "qc_failed",
  REWORK: "rework",
  FINISHED: "finished",
  CANCELLED: "cancelled",
} as const;
export const PRODUCTION_STATUS_VALUES = Object.values(PRODUCTION_STATUS);
export type ProductionStatus =
  (typeof PRODUCTION_STATUS)[keyof typeof PRODUCTION_STATUS];

/** MFG-02 Kernel Production Order lifecycle states. */
export const MFG_KERNEL_STATE = {
  DRAFT: "draft",
  CONFIRMED: "confirmed",
  RELEASED: "released",
  IN_PROGRESS: "in_progress",
  DONE: "done",
  CLOSED: "closed",
  CANCELLED: "cancelled",
} as const;
export const MFG_KERNEL_STATE_VALUES = Object.values(MFG_KERNEL_STATE);
export type MfgKernelState = (typeof MFG_KERNEL_STATE)[keyof typeof MFG_KERNEL_STATE];

export const PRODUCTION_ALL_STATUS_VALUES = Array.from(
  new Set([...PRODUCTION_STATUS_VALUES, ...MFG_KERNEL_STATE_VALUES]),
);

/** Valid transitions for the Plan-to-Produce workflow */
export const PRODUCTION_STATUS_TRANSITIONS: Record<
  ProductionStatus,
  ProductionStatus[]
> = {
  [PRODUCTION_STATUS.DEMAND_FORECAST]: [
    PRODUCTION_STATUS.PRODUCTION_ORDER,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.PRODUCTION_ORDER]: [
    PRODUCTION_STATUS.MATERIAL_RESERVED,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.MATERIAL_RESERVED]: [
    PRODUCTION_STATUS.MATERIAL_ISSUED,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.MATERIAL_ISSUED]: [
    PRODUCTION_STATUS.IN_PRODUCTION,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.IN_PRODUCTION]: [
    PRODUCTION_STATUS.QC_PENDING,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.QC_PENDING]: [
    PRODUCTION_STATUS.QC_PASSED,
    PRODUCTION_STATUS.QC_FAILED,
  ],
  [PRODUCTION_STATUS.QC_PASSED]: [PRODUCTION_STATUS.FINISHED],
  [PRODUCTION_STATUS.QC_FAILED]: [
    PRODUCTION_STATUS.REWORK,
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.REWORK]: [
    PRODUCTION_STATUS.IN_PRODUCTION, // goes back to production
    PRODUCTION_STATUS.CANCELLED,
  ],
  [PRODUCTION_STATUS.FINISHED]: [], // terminal state
  [PRODUCTION_STATUS.CANCELLED]: [],
};

/** Check whether moving from `current` → `next` is a valid production transition */
export function isValidProductionTransition(
  current: ProductionStatus,
  next: ProductionStatus,
): boolean {
  return (PRODUCTION_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

/** Return the list of production statuses reachable from `current` */
export function getNextProductionStatuses(
  current: ProductionStatus,
): ProductionStatus[] {
  return PRODUCTION_STATUS_TRANSITIONS[current] ?? [];
}

/** Human-readable labels for production statuses */
export const PRODUCTION_STATUS_LABELS: Record<ProductionStatus, string> = {
  [PRODUCTION_STATUS.DEMAND_FORECAST]: "Demand Forecast",
  [PRODUCTION_STATUS.PRODUCTION_ORDER]: "Production Order",
  [PRODUCTION_STATUS.MATERIAL_RESERVED]: "Material Reserved",
  [PRODUCTION_STATUS.MATERIAL_ISSUED]: "Material Issued",
  [PRODUCTION_STATUS.IN_PRODUCTION]: "In Production",
  [PRODUCTION_STATUS.QC_PENDING]: "QC Pending",
  [PRODUCTION_STATUS.QC_PASSED]: "QC Passed",
  [PRODUCTION_STATUS.QC_FAILED]: "QC Failed",
  [PRODUCTION_STATUS.REWORK]: "Rework",
  [PRODUCTION_STATUS.FINISHED]: "Finished Goods",
  [PRODUCTION_STATUS.CANCELLED]: "Cancelled",
};

/** Tailwind-friendly badge colours for production statuses */
export const PRODUCTION_STATUS_COLORS: Record<
  ProductionStatus,
  { bg: string; text: string }
> = {
  [PRODUCTION_STATUS.DEMAND_FORECAST]: {
    bg: "bg-slate-500/15 border-slate-500/30",
    text: "text-slate-700 dark:text-slate-300",
  },
  [PRODUCTION_STATUS.PRODUCTION_ORDER]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-700 dark:text-blue-400",
  },
  [PRODUCTION_STATUS.MATERIAL_RESERVED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-700 dark:text-indigo-400",
  },
  [PRODUCTION_STATUS.MATERIAL_ISSUED]: {
    bg: "bg-cyan-500/15 border-cyan-500/30",
    text: "text-cyan-700 dark:text-cyan-400",
  },
  [PRODUCTION_STATUS.IN_PRODUCTION]: {
    bg: "bg-yellow-500/15 border-yellow-500/30",
    text: "text-yellow-800 dark:text-yellow-300",
  },
  [PRODUCTION_STATUS.QC_PENDING]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [PRODUCTION_STATUS.QC_PASSED]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
  [PRODUCTION_STATUS.QC_FAILED]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-800 dark:text-red-300",
  },
  [PRODUCTION_STATUS.REWORK]: {
    bg: "bg-orange-500/15 border-orange-500/30",
    text: "text-orange-800 dark:text-orange-300",
  },
  [PRODUCTION_STATUS.FINISHED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [PRODUCTION_STATUS.CANCELLED]: {
    bg: "bg-gray-500/15 border-gray-500/30",
    text: "text-gray-600 dark:text-gray-400",
  },
};

/** Ordered step list for the production flow progress indicator (excludes branching) */
export const PRODUCTION_FLOW_STEPS: ProductionStatus[] = [
  PRODUCTION_STATUS.DEMAND_FORECAST,
  PRODUCTION_STATUS.PRODUCTION_ORDER,
  PRODUCTION_STATUS.MATERIAL_RESERVED,
  PRODUCTION_STATUS.MATERIAL_ISSUED,
  PRODUCTION_STATUS.IN_PRODUCTION,
  PRODUCTION_STATUS.QC_PENDING,
  PRODUCTION_STATUS.FINISHED,
];

// --- Customs Clearance Status ---
export const CUSTOMS_STATUS = {
  PENDING: "pending",
  CLEARED: "cleared",
  HELD: "held",
  REJECTED: "rejected",
} as const;
export const CUSTOMS_STATUS_VALUES = Object.values(CUSTOMS_STATUS);
export type CustomsStatusType =
  (typeof CUSTOMS_STATUS)[keyof typeof CUSTOMS_STATUS];

// ============================================================
//  VOUCHER-DRIVEN ACCOUNTING (Tally-inspired)
// ============================================================
//
//  Flow: Draft → Validated → Pending Approval → Approved → Posted (Ledger Updated)
//                    ↘ Rejected → Draft
//                    ↘ Cancelled

/** Voucher types – each maps to a specific accounting entry pattern */
export const VOUCHER_TYPE = {
  PAYMENT: "payment",
  RECEIPT: "receipt",
  CONTRA: "contra",
  JOURNAL: "journal",
  SALES: "sales",
  PURCHASE: "purchase",
} as const;
export const VOUCHER_TYPE_VALUES = Object.values(VOUCHER_TYPE);
export type VoucherType = (typeof VOUCHER_TYPE)[keyof typeof VOUCHER_TYPE];

/** Human-readable labels for voucher types */
export const VOUCHER_TYPE_LABELS: Record<VoucherType, string> = {
  [VOUCHER_TYPE.PAYMENT]: "Payment Voucher",
  [VOUCHER_TYPE.RECEIPT]: "Receipt Voucher",
  [VOUCHER_TYPE.CONTRA]: "Contra Voucher",
  [VOUCHER_TYPE.JOURNAL]: "Journal Voucher",
  [VOUCHER_TYPE.SALES]: "Sales Voucher",
  [VOUCHER_TYPE.PURCHASE]: "Purchase Voucher",
};

/** Short prefix used for auto-numbering vouchers */
export const VOUCHER_TYPE_PREFIX: Record<VoucherType, string> = {
  [VOUCHER_TYPE.PAYMENT]: "PAY",
  [VOUCHER_TYPE.RECEIPT]: "RCT",
  [VOUCHER_TYPE.CONTRA]: "CTR",
  [VOUCHER_TYPE.JOURNAL]: "JRN",
  [VOUCHER_TYPE.SALES]: "SAL",
  [VOUCHER_TYPE.PURCHASE]: "PUR",
};

/** Badge colours for each voucher type */
export const VOUCHER_TYPE_COLORS: Record<
  VoucherType,
  { bg: string; text: string }
> = {
  [VOUCHER_TYPE.PAYMENT]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [VOUCHER_TYPE.RECEIPT]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [VOUCHER_TYPE.CONTRA]: {
    bg: "bg-cyan-500/15 border-cyan-500/30",
    text: "text-cyan-800 dark:text-cyan-300",
  },
  [VOUCHER_TYPE.JOURNAL]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [VOUCHER_TYPE.SALES]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
  [VOUCHER_TYPE.PURCHASE]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
};

/** Voucher-specific status (extends DOCUMENT_STATUS with a "validated" gate) */
export const VOUCHER_STATUS = {
  DRAFT: "draft",
  VALIDATED: "validated",
  PENDING_APPROVAL: "pending_approval",
  APPROVED: "approved",
  POSTED: "posted", // ledger updated
  REJECTED: "rejected",
  CANCELLED: "cancelled",
} as const;
export const VOUCHER_STATUS_VALUES = Object.values(VOUCHER_STATUS);
export type VoucherStatus =
  (typeof VOUCHER_STATUS)[keyof typeof VOUCHER_STATUS];

/** Valid transitions for the voucher workflow */
export const VOUCHER_STATUS_TRANSITIONS: Record<
  VoucherStatus,
  VoucherStatus[]
> = {
  [VOUCHER_STATUS.DRAFT]: [VOUCHER_STATUS.VALIDATED, VOUCHER_STATUS.CANCELLED],
  [VOUCHER_STATUS.VALIDATED]: [
    VOUCHER_STATUS.PENDING_APPROVAL,
    VOUCHER_STATUS.APPROVED, // skip approval when not required
    VOUCHER_STATUS.CANCELLED,
  ],
  [VOUCHER_STATUS.PENDING_APPROVAL]: [
    VOUCHER_STATUS.APPROVED,
    VOUCHER_STATUS.REJECTED,
  ],
  [VOUCHER_STATUS.APPROVED]: [VOUCHER_STATUS.POSTED, VOUCHER_STATUS.CANCELLED],
  [VOUCHER_STATUS.POSTED]: [], // terminal – ledger updated, immutable
  [VOUCHER_STATUS.REJECTED]: [VOUCHER_STATUS.DRAFT],
  [VOUCHER_STATUS.CANCELLED]: [],
};

export function isValidVoucherTransition(
  current: VoucherStatus,
  next: VoucherStatus,
): boolean {
  return (VOUCHER_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

export function getNextVoucherStatuses(
  current: VoucherStatus,
): VoucherStatus[] {
  return VOUCHER_STATUS_TRANSITIONS[current] ?? [];
}

/** Human-readable labels for voucher statuses */
export const VOUCHER_STATUS_LABELS: Record<VoucherStatus, string> = {
  [VOUCHER_STATUS.DRAFT]: "Draft",
  [VOUCHER_STATUS.VALIDATED]: "Validated",
  [VOUCHER_STATUS.PENDING_APPROVAL]: "Pending Approval",
  [VOUCHER_STATUS.APPROVED]: "Approved",
  [VOUCHER_STATUS.POSTED]: "Posted",
  [VOUCHER_STATUS.REJECTED]: "Rejected",
  [VOUCHER_STATUS.CANCELLED]: "Cancelled",
};

/** Badge colours for voucher statuses */
export const VOUCHER_STATUS_COLORS: Record<
  VoucherStatus,
  { bg: string; text: string }
> = {
  [VOUCHER_STATUS.DRAFT]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
  [VOUCHER_STATUS.VALIDATED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-800 dark:text-indigo-300",
  },
  [VOUCHER_STATUS.PENDING_APPROVAL]: {
    bg: "bg-yellow-500/15 border-yellow-500/30",
    text: "text-yellow-800 dark:text-yellow-300",
  },
  [VOUCHER_STATUS.APPROVED]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [VOUCHER_STATUS.POSTED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [VOUCHER_STATUS.REJECTED]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [VOUCHER_STATUS.CANCELLED]: {
    bg: "bg-orange-500/15 border-orange-500/30",
    text: "text-orange-800 dark:text-orange-300",
  },
};

/** Ordered flow steps for the voucher stepper (excludes branching) */
export const VOUCHER_FLOW_STEPS: VoucherStatus[] = [
  VOUCHER_STATUS.DRAFT,
  VOUCHER_STATUS.VALIDATED,
  VOUCHER_STATUS.PENDING_APPROVAL,
  VOUCHER_STATUS.APPROVED,
  VOUCHER_STATUS.POSTED,
];

// ============================================================
//  PERIOD CLOSING (SAP-inspired)
// ============================================================
//
//  Flow: Open → Locked → Accruals Posted → Reconciled → Closed → Statements Generated

export const PERIOD_CLOSING_STATUS = {
  OPEN: "open",
  LOCKED: "locked",
  ACCRUALS_POSTED: "accruals_posted",
  RECONCILED: "reconciled",
  CLOSED: "closed",
  STATEMENTS_GENERATED: "statements_generated",
} as const;
export const PERIOD_CLOSING_STATUS_VALUES = Object.values(
  PERIOD_CLOSING_STATUS,
);
export type PeriodClosingStatus =
  (typeof PERIOD_CLOSING_STATUS)[keyof typeof PERIOD_CLOSING_STATUS];

export const PERIOD_CLOSING_TRANSITIONS: Record<
  PeriodClosingStatus,
  PeriodClosingStatus[]
> = {
  [PERIOD_CLOSING_STATUS.OPEN]: [PERIOD_CLOSING_STATUS.LOCKED],
  [PERIOD_CLOSING_STATUS.LOCKED]: [
    PERIOD_CLOSING_STATUS.ACCRUALS_POSTED,
    PERIOD_CLOSING_STATUS.OPEN, // unlock / revert
  ],
  [PERIOD_CLOSING_STATUS.ACCRUALS_POSTED]: [
    PERIOD_CLOSING_STATUS.RECONCILED,
    PERIOD_CLOSING_STATUS.LOCKED, // revert
  ],
  [PERIOD_CLOSING_STATUS.RECONCILED]: [
    PERIOD_CLOSING_STATUS.CLOSED,
    PERIOD_CLOSING_STATUS.ACCRUALS_POSTED, // revert
  ],
  [PERIOD_CLOSING_STATUS.CLOSED]: [PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED],
  [PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED]: [], // terminal
};

export function isValidPeriodTransition(
  current: PeriodClosingStatus,
  next: PeriodClosingStatus,
): boolean {
  return (PERIOD_CLOSING_TRANSITIONS[current] ?? []).includes(next);
}

export function getNextPeriodStatuses(
  current: PeriodClosingStatus,
): PeriodClosingStatus[] {
  return PERIOD_CLOSING_TRANSITIONS[current] ?? [];
}

export const PERIOD_CLOSING_STATUS_LABELS: Record<PeriodClosingStatus, string> =
  {
    [PERIOD_CLOSING_STATUS.OPEN]: "Open",
    [PERIOD_CLOSING_STATUS.LOCKED]: "Posting Locked",
    [PERIOD_CLOSING_STATUS.ACCRUALS_POSTED]: "Accruals Posted",
    [PERIOD_CLOSING_STATUS.RECONCILED]: "Reconciled",
    [PERIOD_CLOSING_STATUS.CLOSED]: "Period Closed",
    [PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED]: "Statements Generated",
  };

export const PERIOD_CLOSING_STATUS_COLORS: Record<
  PeriodClosingStatus,
  { bg: string; text: string }
> = {
  [PERIOD_CLOSING_STATUS.OPEN]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [PERIOD_CLOSING_STATUS.LOCKED]: {
    bg: "bg-yellow-500/15 border-yellow-500/30",
    text: "text-yellow-800 dark:text-yellow-300",
  },
  [PERIOD_CLOSING_STATUS.ACCRUALS_POSTED]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [PERIOD_CLOSING_STATUS.RECONCILED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-800 dark:text-indigo-300",
  },
  [PERIOD_CLOSING_STATUS.CLOSED]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
  [PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
};

/** Ordered flow steps for period closing stepper */
export const PERIOD_CLOSING_FLOW_STEPS: PeriodClosingStatus[] = [
  PERIOD_CLOSING_STATUS.OPEN,
  PERIOD_CLOSING_STATUS.LOCKED,
  PERIOD_CLOSING_STATUS.ACCRUALS_POSTED,
  PERIOD_CLOSING_STATUS.RECONCILED,
  PERIOD_CLOSING_STATUS.CLOSED,
  PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED,
];

// ============================================================
//  QUOTE-TO-CASH (Oracle + Zoho inspired)
// ============================================================
//
//  Flow: Lead → Opportunity → Price Rules → Quote Generated →
//        Discount Approval → Quote Accepted → Sales Order →
//        Fulfillment → Invoice Posted → Revenue Recognized
//
//  Maps to a parallel `q2cStatus` field on SaleOrder, sitting
//  alongside the existing document `status`.

export const Q2C_STATUS = {
  LEAD: "lead",
  OPPORTUNITY: "opportunity",
  PRICE_APPLIED: "price_applied",
  QUOTE_GENERATED: "quote_generated",
  DISCOUNT_APPROVAL: "discount_approval",
  QUOTE_ACCEPTED: "quote_accepted",
  SALES_ORDER: "sales_order",
  FULFILLMENT: "fulfillment",
  INVOICE_POSTED: "invoice_posted",
  REVENUE_RECOGNIZED: "revenue_recognized",
  LOST: "lost",
  CANCELLED: "cancelled",
} as const;
export const Q2C_STATUS_VALUES = Object.values(Q2C_STATUS);
export type Q2CStatus = (typeof Q2C_STATUS)[keyof typeof Q2C_STATUS];

/** Valid transitions for the Quote-to-Cash pipeline */
export const Q2C_STATUS_TRANSITIONS: Record<Q2CStatus, Q2CStatus[]> = {
  [Q2C_STATUS.LEAD]: [
    Q2C_STATUS.OPPORTUNITY,
    Q2C_STATUS.LOST,
    Q2C_STATUS.CANCELLED,
  ],
  [Q2C_STATUS.OPPORTUNITY]: [
    Q2C_STATUS.PRICE_APPLIED,
    Q2C_STATUS.LOST,
    Q2C_STATUS.CANCELLED,
  ],
  [Q2C_STATUS.PRICE_APPLIED]: [
    Q2C_STATUS.QUOTE_GENERATED,
    Q2C_STATUS.CANCELLED,
  ],
  [Q2C_STATUS.QUOTE_GENERATED]: [
    Q2C_STATUS.DISCOUNT_APPROVAL,
    Q2C_STATUS.QUOTE_ACCEPTED, // skip approval when no discount
    Q2C_STATUS.LOST,
    Q2C_STATUS.CANCELLED,
  ],
  [Q2C_STATUS.DISCOUNT_APPROVAL]: [
    Q2C_STATUS.QUOTE_ACCEPTED,
    Q2C_STATUS.QUOTE_GENERATED, // rejected → revise quote
    Q2C_STATUS.LOST,
    Q2C_STATUS.CANCELLED,
  ],
  [Q2C_STATUS.QUOTE_ACCEPTED]: [Q2C_STATUS.SALES_ORDER, Q2C_STATUS.CANCELLED],
  [Q2C_STATUS.SALES_ORDER]: [Q2C_STATUS.FULFILLMENT, Q2C_STATUS.CANCELLED],
  [Q2C_STATUS.FULFILLMENT]: [Q2C_STATUS.INVOICE_POSTED, Q2C_STATUS.CANCELLED],
  [Q2C_STATUS.INVOICE_POSTED]: [Q2C_STATUS.REVENUE_RECOGNIZED],
  [Q2C_STATUS.REVENUE_RECOGNIZED]: [], // terminal
  [Q2C_STATUS.LOST]: [Q2C_STATUS.LEAD], // re-open lost deals
  [Q2C_STATUS.CANCELLED]: [],
};

/** Check whether moving from `current` → `next` is a valid Q2C transition */
export function isValidQ2CTransition(
  current: Q2CStatus,
  next: Q2CStatus,
): boolean {
  return (Q2C_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

/** Return the list of Q2C statuses reachable from `current` */
export function getNextQ2CStatuses(current: Q2CStatus): Q2CStatus[] {
  return Q2C_STATUS_TRANSITIONS[current] ?? [];
}

/** Human-readable labels for Q2C statuses */
export const Q2C_STATUS_LABELS: Record<Q2CStatus, string> = {
  [Q2C_STATUS.LEAD]: "Lead Created",
  [Q2C_STATUS.OPPORTUNITY]: "Opportunity Qualified",
  [Q2C_STATUS.PRICE_APPLIED]: "Price Rules Applied",
  [Q2C_STATUS.QUOTE_GENERATED]: "Quote Generated",
  [Q2C_STATUS.DISCOUNT_APPROVAL]: "Discount Approval",
  [Q2C_STATUS.QUOTE_ACCEPTED]: "Quote Accepted",
  [Q2C_STATUS.SALES_ORDER]: "Sales Order Created",
  [Q2C_STATUS.FULFILLMENT]: "Fulfillment Triggered",
  [Q2C_STATUS.INVOICE_POSTED]: "Invoice Posted",
  [Q2C_STATUS.REVENUE_RECOGNIZED]: "Revenue Recognized",
  [Q2C_STATUS.LOST]: "Lost",
  [Q2C_STATUS.CANCELLED]: "Cancelled",
};

/** Tailwind-friendly badge colours for Q2C statuses */
export const Q2C_STATUS_COLORS: Record<
  Q2CStatus,
  { bg: string; text: string }
> = {
  [Q2C_STATUS.LEAD]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
  [Q2C_STATUS.OPPORTUNITY]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [Q2C_STATUS.PRICE_APPLIED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-800 dark:text-indigo-300",
  },
  [Q2C_STATUS.QUOTE_GENERATED]: {
    bg: "bg-cyan-500/15 border-cyan-500/30",
    text: "text-cyan-800 dark:text-cyan-300",
  },
  [Q2C_STATUS.DISCOUNT_APPROVAL]: {
    bg: "bg-yellow-500/15 border-yellow-500/30",
    text: "text-yellow-800 dark:text-yellow-300",
  },
  [Q2C_STATUS.QUOTE_ACCEPTED]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
  [Q2C_STATUS.SALES_ORDER]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [Q2C_STATUS.FULFILLMENT]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [Q2C_STATUS.INVOICE_POSTED]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
  [Q2C_STATUS.REVENUE_RECOGNIZED]: {
    bg: "bg-teal-500/15 border-teal-500/30",
    text: "text-teal-800 dark:text-teal-300",
  },
  [Q2C_STATUS.LOST]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [Q2C_STATUS.CANCELLED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};

/** Ordered step list for the Q2C flow progress indicator (happy path, excludes branching) */
export const Q2C_FLOW_STEPS: Q2CStatus[] = [
  Q2C_STATUS.LEAD,
  Q2C_STATUS.OPPORTUNITY,
  Q2C_STATUS.PRICE_APPLIED,
  Q2C_STATUS.QUOTE_GENERATED,
  Q2C_STATUS.DISCOUNT_APPROVAL,
  Q2C_STATUS.QUOTE_ACCEPTED,
  Q2C_STATUS.SALES_ORDER,
  Q2C_STATUS.FULFILLMENT,
  Q2C_STATUS.INVOICE_POSTED,
  Q2C_STATUS.REVENUE_RECOGNIZED,
];

// ============================================================
//  INVENTORY MOVE ENGINE (Odoo + SAP inspired)
// ============================================================
//
//  Flow: Requested → Source Validated → Destination Assigned →
//        Move Executed → Valuation Updated → Accounting Created
//
//  An inventory move tracks the physical movement of goods
//  between locations / warehouses with full valuation + ledger sync.

export const STOCK_MOVE_STATUS = {
  REQUESTED: "requested",
  SOURCE_VALIDATED: "source_validated",
  DESTINATION_ASSIGNED: "destination_assigned",
  MOVE_EXECUTED: "move_executed",
  VALUATION_UPDATED: "valuation_updated",
  ACCOUNTING_CREATED: "accounting_created",
  CANCELLED: "cancelled",
} as const;
export const STOCK_MOVE_STATUS_VALUES = Object.values(STOCK_MOVE_STATUS);
export type StockMoveStatus =
  (typeof STOCK_MOVE_STATUS)[keyof typeof STOCK_MOVE_STATUS];

/** Valid transitions for the Inventory Move workflow */
export const STOCK_MOVE_TRANSITIONS: Record<
  StockMoveStatus,
  StockMoveStatus[]
> = {
  [STOCK_MOVE_STATUS.REQUESTED]: [
    STOCK_MOVE_STATUS.SOURCE_VALIDATED,
    STOCK_MOVE_STATUS.CANCELLED,
  ],
  [STOCK_MOVE_STATUS.SOURCE_VALIDATED]: [
    STOCK_MOVE_STATUS.DESTINATION_ASSIGNED,
    STOCK_MOVE_STATUS.CANCELLED,
  ],
  [STOCK_MOVE_STATUS.DESTINATION_ASSIGNED]: [
    STOCK_MOVE_STATUS.MOVE_EXECUTED,
    STOCK_MOVE_STATUS.CANCELLED,
  ],
  [STOCK_MOVE_STATUS.MOVE_EXECUTED]: [STOCK_MOVE_STATUS.VALUATION_UPDATED],
  [STOCK_MOVE_STATUS.VALUATION_UPDATED]: [STOCK_MOVE_STATUS.ACCOUNTING_CREATED],
  [STOCK_MOVE_STATUS.ACCOUNTING_CREATED]: [], // terminal
  [STOCK_MOVE_STATUS.CANCELLED]: [],
};

/** Check whether moving from `current` → `next` is a valid stock move transition */
export function isValidStockMoveTransition(
  current: StockMoveStatus,
  next: StockMoveStatus,
): boolean {
  return (STOCK_MOVE_TRANSITIONS[current] ?? []).includes(next);
}

/** Return the list of stock move statuses reachable from `current` */
export function getNextStockMoveStatuses(
  current: StockMoveStatus,
): StockMoveStatus[] {
  return STOCK_MOVE_TRANSITIONS[current] ?? [];
}

/** Human-readable labels for stock move statuses */
export const STOCK_MOVE_STATUS_LABELS: Record<StockMoveStatus, string> = {
  [STOCK_MOVE_STATUS.REQUESTED]: "Move Requested",
  [STOCK_MOVE_STATUS.SOURCE_VALIDATED]: "Source Validated",
  [STOCK_MOVE_STATUS.DESTINATION_ASSIGNED]: "Destination Assigned",
  [STOCK_MOVE_STATUS.MOVE_EXECUTED]: "Move Executed",
  [STOCK_MOVE_STATUS.VALUATION_UPDATED]: "Valuation Updated",
  [STOCK_MOVE_STATUS.ACCOUNTING_CREATED]: "Accounting Created",
  [STOCK_MOVE_STATUS.CANCELLED]: "Cancelled",
};

/** Tailwind-friendly badge colours for stock move statuses */
export const STOCK_MOVE_STATUS_COLORS: Record<
  StockMoveStatus,
  { bg: string; text: string }
> = {
  [STOCK_MOVE_STATUS.REQUESTED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
  [STOCK_MOVE_STATUS.SOURCE_VALIDATED]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [STOCK_MOVE_STATUS.DESTINATION_ASSIGNED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-800 dark:text-indigo-300",
  },
  [STOCK_MOVE_STATUS.MOVE_EXECUTED]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [STOCK_MOVE_STATUS.VALUATION_UPDATED]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
  [STOCK_MOVE_STATUS.ACCOUNTING_CREATED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [STOCK_MOVE_STATUS.CANCELLED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};

/** Ordered flow steps for the stock move stepper (happy path) */
export const STOCK_MOVE_FLOW_STEPS: StockMoveStatus[] = [
  STOCK_MOVE_STATUS.REQUESTED,
  STOCK_MOVE_STATUS.SOURCE_VALIDATED,
  STOCK_MOVE_STATUS.DESTINATION_ASSIGNED,
  STOCK_MOVE_STATUS.MOVE_EXECUTED,
  STOCK_MOVE_STATUS.VALUATION_UPDATED,
  STOCK_MOVE_STATUS.ACCOUNTING_CREATED,
];

// ============================================================
//  HR / PAYROLL MODULE STATUSES
// ============================================================

// --- Employee Lifecycle Status ---
export const EMPLOYEE_LIFECYCLE_STATUS = {
  CANDIDATE: "candidate",
  ONBOARDING: "onboarding",
  ACTIVE: "active",
  ON_NOTICE: "on_notice",
  EXIT_INITIATED: "exit_initiated",
  CLEARANCE: "clearance",
  EXITED: "exited",
} as const;

export const EMPLOYEE_LIFECYCLE_STATUS_VALUES = Object.values(
  EMPLOYEE_LIFECYCLE_STATUS,
);
export type EmployeeLifecycleStatus =
  (typeof EMPLOYEE_LIFECYCLE_STATUS)[keyof typeof EMPLOYEE_LIFECYCLE_STATUS];

export const EMPLOYEE_LIFECYCLE_TRANSITIONS: Record<
  EmployeeLifecycleStatus,
  EmployeeLifecycleStatus[]
> = {
  [EMPLOYEE_LIFECYCLE_STATUS.CANDIDATE]: [EMPLOYEE_LIFECYCLE_STATUS.ONBOARDING],
  [EMPLOYEE_LIFECYCLE_STATUS.ONBOARDING]: [EMPLOYEE_LIFECYCLE_STATUS.ACTIVE],
  [EMPLOYEE_LIFECYCLE_STATUS.ACTIVE]: [EMPLOYEE_LIFECYCLE_STATUS.ON_NOTICE],
  [EMPLOYEE_LIFECYCLE_STATUS.ON_NOTICE]: [
    EMPLOYEE_LIFECYCLE_STATUS.EXIT_INITIATED,
    EMPLOYEE_LIFECYCLE_STATUS.ACTIVE,
  ],
  [EMPLOYEE_LIFECYCLE_STATUS.EXIT_INITIATED]: [
    EMPLOYEE_LIFECYCLE_STATUS.CLEARANCE,
  ],
  [EMPLOYEE_LIFECYCLE_STATUS.CLEARANCE]: [EMPLOYEE_LIFECYCLE_STATUS.EXITED],
  [EMPLOYEE_LIFECYCLE_STATUS.EXITED]: [],
};

export function isValidEmployeeLifecycleTransition(
  current: EmployeeLifecycleStatus,
  next: EmployeeLifecycleStatus,
): boolean {
  return (EMPLOYEE_LIFECYCLE_TRANSITIONS[current] ?? []).includes(next);
}

export const EMPLOYEE_LIFECYCLE_STATUS_LABELS: Record<
  EmployeeLifecycleStatus,
  string
> = {
  [EMPLOYEE_LIFECYCLE_STATUS.CANDIDATE]: "Candidate",
  [EMPLOYEE_LIFECYCLE_STATUS.ONBOARDING]: "Onboarding",
  [EMPLOYEE_LIFECYCLE_STATUS.ACTIVE]: "Active Employment",
  [EMPLOYEE_LIFECYCLE_STATUS.ON_NOTICE]: "On Notice",
  [EMPLOYEE_LIFECYCLE_STATUS.EXIT_INITIATED]: "Exit Initiated",
  [EMPLOYEE_LIFECYCLE_STATUS.CLEARANCE]: "Clearance",
  [EMPLOYEE_LIFECYCLE_STATUS.EXITED]: "Exited",
};

export const EMPLOYEE_LIFECYCLE_STATUS_COLORS: Record<
  EmployeeLifecycleStatus,
  { bg: string; text: string }
> = {
  [EMPLOYEE_LIFECYCLE_STATUS.CANDIDATE]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.ONBOARDING]: {
    bg: "bg-cyan-500/15 border-cyan-500/30",
    text: "text-cyan-800 dark:text-cyan-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.ACTIVE]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.ON_NOTICE]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.EXIT_INITIATED]: {
    bg: "bg-orange-500/15 border-orange-500/30",
    text: "text-orange-800 dark:text-orange-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.CLEARANCE]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [EMPLOYEE_LIFECYCLE_STATUS.EXITED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};

export const EMPLOYEE_LIFECYCLE_FLOW_STEPS: EmployeeLifecycleStatus[] = [
  EMPLOYEE_LIFECYCLE_STATUS.CANDIDATE,
  EMPLOYEE_LIFECYCLE_STATUS.ONBOARDING,
  EMPLOYEE_LIFECYCLE_STATUS.ACTIVE,
  EMPLOYEE_LIFECYCLE_STATUS.ON_NOTICE,
  EMPLOYEE_LIFECYCLE_STATUS.EXIT_INITIATED,
  EMPLOYEE_LIFECYCLE_STATUS.CLEARANCE,
  EMPLOYEE_LIFECYCLE_STATUS.EXITED,
];

// --- Payroll Status ---
export const PAYROLL_STATUS = {
  DRAFT: "draft",
  ATTENDANCE_LOCKED: "attendance_locked",
  COMPUTED: "computed",
  REVIEWED: "reviewed",
  APPROVED: "approved",
  DISBURSED: "disbursed",
  POSTED_TO_GL: "posted_to_gl",
  REJECTED: "rejected",
  CANCELLED: "cancelled",
} as const;

export const PAYROLL_STATUS_VALUES = Object.values(PAYROLL_STATUS);
export type PayrollStatus =
  (typeof PAYROLL_STATUS)[keyof typeof PAYROLL_STATUS];

/** HR-05 (Cross-module 09 pp. 2-3): kernel payroll run states (`hr.payroll_run`). */
export const PAYROLL_KERNEL_STATE = {
  DRAFT: "draft",
  INPUTS_LOCKED: "inputs_locked",
  COMPUTED: "computed",
  APPROVED: "approved",
  FINALISED: "finalised",
  PAID: "paid",
  CANCELLED: "cancelled",
} as const;

export const PAYROLL_KERNEL_STATE_VALUES = Object.values(PAYROLL_KERNEL_STATE);
export type PayrollKernelState =
  (typeof PAYROLL_KERNEL_STATE)[keyof typeof PAYROLL_KERNEL_STATE];

export const PAYROLL_ALL_STATUS_VALUES = Array.from(
  new Set<string>([...PAYROLL_STATUS_VALUES, ...PAYROLL_KERNEL_STATE_VALUES]),
);
/** Runs that count for their month: everything but cancelled and rejected. */
export const PAYROLL_ACTIVE_STATUS_VALUES = PAYROLL_ALL_STATUS_VALUES.filter(
  (s) => s !== PAYROLL_STATUS.CANCELLED && s !== PAYROLL_STATUS.REJECTED,
);

export const PAYROLL_STATUS_TRANSITIONS: Record<
  PayrollStatus,
  PayrollStatus[]
> = {
  [PAYROLL_STATUS.DRAFT]: [
    PAYROLL_STATUS.ATTENDANCE_LOCKED,
    PAYROLL_STATUS.CANCELLED,
  ],
  [PAYROLL_STATUS.ATTENDANCE_LOCKED]: [
    PAYROLL_STATUS.COMPUTED,
    PAYROLL_STATUS.CANCELLED,
  ],
  [PAYROLL_STATUS.COMPUTED]: [
    PAYROLL_STATUS.REVIEWED,
    PAYROLL_STATUS.CANCELLED,
  ],
  [PAYROLL_STATUS.REVIEWED]: [PAYROLL_STATUS.APPROVED, PAYROLL_STATUS.REJECTED],
  [PAYROLL_STATUS.APPROVED]: [PAYROLL_STATUS.DISBURSED],
  [PAYROLL_STATUS.DISBURSED]: [PAYROLL_STATUS.POSTED_TO_GL],
  [PAYROLL_STATUS.POSTED_TO_GL]: [], // terminal
  [PAYROLL_STATUS.REJECTED]: [PAYROLL_STATUS.DRAFT],
  [PAYROLL_STATUS.CANCELLED]: [],
};

export function isValidPayrollTransition(
  current: PayrollStatus,
  next: PayrollStatus,
): boolean {
  return (PAYROLL_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

export const PAYROLL_STATUS_LABELS: Record<PayrollStatus, string> = {
  [PAYROLL_STATUS.DRAFT]: "Draft",
  [PAYROLL_STATUS.ATTENDANCE_LOCKED]: "Attendance Locked",
  [PAYROLL_STATUS.COMPUTED]: "Computed",
  [PAYROLL_STATUS.REVIEWED]: "Reviewed",
  [PAYROLL_STATUS.APPROVED]: "Approved",
  [PAYROLL_STATUS.DISBURSED]: "Disbursed",
  [PAYROLL_STATUS.POSTED_TO_GL]: "Posted to GL",
  [PAYROLL_STATUS.REJECTED]: "Rejected",
  [PAYROLL_STATUS.CANCELLED]: "Cancelled",
};

export const PAYROLL_STATUS_COLORS: Record<
  PayrollStatus,
  { bg: string; text: string }
> = {
  [PAYROLL_STATUS.DRAFT]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
  [PAYROLL_STATUS.ATTENDANCE_LOCKED]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [PAYROLL_STATUS.COMPUTED]: {
    bg: "bg-indigo-500/15 border-indigo-500/30",
    text: "text-indigo-800 dark:text-indigo-300",
  },
  [PAYROLL_STATUS.REVIEWED]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
  [PAYROLL_STATUS.APPROVED]: {
    bg: "bg-emerald-500/15 border-emerald-500/30",
    text: "text-emerald-800 dark:text-emerald-300",
  },
  [PAYROLL_STATUS.DISBURSED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [PAYROLL_STATUS.POSTED_TO_GL]: {
    bg: "bg-teal-500/15 border-teal-500/30",
    text: "text-teal-800 dark:text-teal-300",
  },
  [PAYROLL_STATUS.REJECTED]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [PAYROLL_STATUS.CANCELLED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};

export const PAYROLL_FLOW_STEPS: PayrollStatus[] = [
  PAYROLL_STATUS.DRAFT,
  PAYROLL_STATUS.ATTENDANCE_LOCKED,
  PAYROLL_STATUS.COMPUTED,
  PAYROLL_STATUS.REVIEWED,
  PAYROLL_STATUS.APPROVED,
  PAYROLL_STATUS.DISBURSED,
  PAYROLL_STATUS.POSTED_TO_GL,
];

// --- Leave Request Status ---
export const LEAVE_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  CANCELLED: "cancelled",
} as const;

export const LEAVE_STATUS_VALUES = Object.values(LEAVE_STATUS);
export type LeaveStatus = (typeof LEAVE_STATUS)[keyof typeof LEAVE_STATUS];

export const LEAVE_STATUS_LABELS: Record<LeaveStatus, string> = {
  [LEAVE_STATUS.PENDING]: "Pending",
  [LEAVE_STATUS.APPROVED]: "Approved",
  [LEAVE_STATUS.REJECTED]: "Rejected",
  [LEAVE_STATUS.CANCELLED]: "Cancelled",
};

export const LEAVE_STATUS_COLORS: Record<
  LeaveStatus,
  { bg: string; text: string }
> = {
  [LEAVE_STATUS.PENDING]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [LEAVE_STATUS.APPROVED]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [LEAVE_STATUS.REJECTED]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [LEAVE_STATUS.CANCELLED]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};

// --- Attendance Status ---
export const ATTENDANCE_STATUS = {
  PRESENT: "present",
  ABSENT: "absent",
  HALF_DAY: "half-day",
  ON_LEAVE: "on-leave",
  HOLIDAY: "holiday",
  WEEK_OFF: "week-off",
} as const;

export const ATTENDANCE_STATUS_VALUES = Object.values(ATTENDANCE_STATUS);
export type AttendanceStatus =
  (typeof ATTENDANCE_STATUS)[keyof typeof ATTENDANCE_STATUS];

export const ATTENDANCE_STATUS_LABELS: Record<AttendanceStatus, string> = {
  [ATTENDANCE_STATUS.PRESENT]: "Present",
  [ATTENDANCE_STATUS.ABSENT]: "Absent",
  [ATTENDANCE_STATUS.HALF_DAY]: "Half Day",
  [ATTENDANCE_STATUS.ON_LEAVE]: "On Leave",
  [ATTENDANCE_STATUS.HOLIDAY]: "Holiday",
  [ATTENDANCE_STATUS.WEEK_OFF]: "Week Off",
};

export const ATTENDANCE_STATUS_COLORS: Record<
  AttendanceStatus,
  { bg: string; text: string }
> = {
  [ATTENDANCE_STATUS.PRESENT]: {
    bg: "bg-green-500/15 border-green-500/30",
    text: "text-green-800 dark:text-green-300",
  },
  [ATTENDANCE_STATUS.ABSENT]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [ATTENDANCE_STATUS.HALF_DAY]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [ATTENDANCE_STATUS.ON_LEAVE]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [ATTENDANCE_STATUS.HOLIDAY]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
  [ATTENDANCE_STATUS.WEEK_OFF]: {
    bg: "bg-muted/40 border-border/50",
    text: "text-muted-foreground",
  },
};
// --------------- Organization Tier ---------------------------
// Subscription tiers that gate feature access and usage limits.
// The tier→limits map lives in lib/constants/tiers.ts (Step 4).
export const ORGANIZATION_TIER = {
  STARTER: "starter",
  PROFESSIONAL: "professional",
  ENTERPRISE: "enterprise",
} as const;
export const ORGANIZATION_TIER_VALUES = Object.values(ORGANIZATION_TIER);
export type OrganizationTier =
  (typeof ORGANIZATION_TIER)[keyof typeof ORGANIZATION_TIER];
export const ORGANIZATION_TIER_LABELS: Record<OrganizationTier, string> = {
  [ORGANIZATION_TIER.STARTER]: "Starter",
  [ORGANIZATION_TIER.PROFESSIONAL]: "Professional",
  [ORGANIZATION_TIER.ENTERPRISE]: "Enterprise",
};

// --------------- Org Invite Status ---------------------------
export const INVITE_STATUS = {
  PENDING: "pending",
  ACCEPTED: "accepted",
  EXPIRED: "expired",
  REVOKED: "revoked",
} as const;
export const INVITE_STATUS_VALUES = Object.values(INVITE_STATUS);
export type InviteStatus = (typeof INVITE_STATUS)[keyof typeof INVITE_STATUS];

// --------------- Subscription Event Type ----------------------
export const SUBSCRIPTION_EVENT_TYPE = {
  CREATED: "created",
  UPGRADED: "upgraded",
  DOWNGRADED: "downgraded",
  RENEWED: "renewed",
  PAYMENT_SUCCEEDED: "payment_succeeded",
  PAYMENT_FAILED: "payment_failed",
  CANCELED: "canceled",
  // A downgrade scheduled for period end (not yet effective), and its cancellation before taking effect.
  DOWNGRADE_SCHEDULED: "downgrade_scheduled",
  SCHEDULED_CHANGE_CANCELED: "scheduled_change_canceled",
  // Global Admin control plane (docs/admin/BRIEF-GLOBAL-ADMIN.md Phase 2) —
  // an organisation-status transition (INVITED..ARCHIVED), distinct from a
  // tier/billing change. meta carries { fromStatus, toStatus, reason, actorId }.
  STATUS_CHANGED: "status_changed",
  // meta carries { fromPlanKey, toPlanKey, effective, reason, actorId }
  PLAN_ASSIGNED: "plan_assigned",
} as const;
export const SUBSCRIPTION_EVENT_TYPE_VALUES = Object.values(
  SUBSCRIPTION_EVENT_TYPE,
);
export type SubscriptionEventType =
  (typeof SUBSCRIPTION_EVENT_TYPE)[keyof typeof SUBSCRIPTION_EVENT_TYPE];
// ============================================================
//  BANKING RULES
// ============================================================

export const BANKING_RULE_APPLY_TO = {
  DEPOSITS: "deposits",
  WITHDRAWALS: "withdrawals",
} as const;
export const BANKING_RULE_APPLY_TO_VALUES = Object.values(
  BANKING_RULE_APPLY_TO,
);
export type BankingRuleApplyTo =
  (typeof BANKING_RULE_APPLY_TO)[keyof typeof BANKING_RULE_APPLY_TO];

export const BANKING_RULE_TRANSACTION_HANDLING = {
  RECOGNIZED: "recognized",
  CATEGORIZED: "categorized",
} as const;
export const BANKING_RULE_TRANSACTION_HANDLING_VALUES = Object.values(
  BANKING_RULE_TRANSACTION_HANDLING,
);
export type BankingRuleTransactionHandling =
  (typeof BANKING_RULE_TRANSACTION_HANDLING)[keyof typeof BANKING_RULE_TRANSACTION_HANDLING];

export const BANKING_RULE_CRITERIA_MATCH = {
  ANY: "any",
  ALL: "all",
} as const;
export const BANKING_RULE_CRITERIA_MATCH_VALUES = Object.values(
  BANKING_RULE_CRITERIA_MATCH,
);
export type BankingRuleCriteriaMatch =
  (typeof BANKING_RULE_CRITERIA_MATCH)[keyof typeof BANKING_RULE_CRITERIA_MATCH];

export const BANKING_RULE_RECORD_AS = {
  EXPENSE: "expense",
  INCOME: "income",
  TRANSFER: "transfer",
  CREDIT_CARD_PAYMENT: "credit_card_payment",
  OWNER_DRAWINGS: "owner_drawings",
  OWNER_CONTRIBUTION: "owner_contribution",
} as const;
export const BANKING_RULE_RECORD_AS_VALUES = Object.values(
  BANKING_RULE_RECORD_AS,
);
export type BankingRuleRecordAs =
  (typeof BANKING_RULE_RECORD_AS)[keyof typeof BANKING_RULE_RECORD_AS];

export const BANKING_RULE_ASSOCIATE_MODE = {
  ALL_ACCOUNTS: "all_accounts",
  ALL_BANKS: "all_banks",
  ALL_CARDS: "all_cards",
  CUSTOM: "custom",
} as const;
export const BANKING_RULE_ASSOCIATE_MODE_VALUES = Object.values(
  BANKING_RULE_ASSOCIATE_MODE,
);
export type BankingRuleAssociateMode =
  (typeof BANKING_RULE_ASSOCIATE_MODE)[keyof typeof BANKING_RULE_ASSOCIATE_MODE];

// Record-As values that are only valid for card-based accounts — disables "All Banks" association
export const BANKING_RULE_RECORD_AS_DISABLES: Partial<
  Record<BankingRuleRecordAs, BankingRuleAssociateMode[]>
> = {
  [BANKING_RULE_RECORD_AS.CREDIT_CARD_PAYMENT]: [
    BANKING_RULE_ASSOCIATE_MODE.ALL_BANKS,
  ],
  [BANKING_RULE_RECORD_AS.OWNER_DRAWINGS]: [
    BANKING_RULE_ASSOCIATE_MODE.ALL_CARDS,
  ],
  [BANKING_RULE_RECORD_AS.OWNER_CONTRIBUTION]: [
    BANKING_RULE_ASSOCIATE_MODE.ALL_CARDS,
  ],
};

export const BANKING_RULE_STATUS = {
  ACTIVE: "active",
  INACTIVE: "inactive",
} as const;
export const BANKING_RULE_STATUS_VALUES = Object.values(BANKING_RULE_STATUS);
export type BankingRuleStatus =
  (typeof BANKING_RULE_STATUS)[keyof typeof BANKING_RULE_STATUS];

// ============================================================
//  BUDGETS
// ============================================================

export const BUDGET_PERIOD = {
  MONTHLY: "monthly",
  QUARTERLY: "quarterly",
  YEARLY: "yearly",
} as const;
export const BUDGET_PERIOD_VALUES = Object.values(BUDGET_PERIOD);
export type BudgetPeriod = (typeof BUDGET_PERIOD)[keyof typeof BUDGET_PERIOD];

export const BUDGET_STATUS = {
  DRAFT: "draft",
  ACTIVE: "active",
  ARCHIVED: "archived",
} as const;
export const BUDGET_STATUS_VALUES = Object.values(BUDGET_STATUS);
export type BudgetStatus = (typeof BUDGET_STATUS)[keyof typeof BUDGET_STATUS];

export const BUDGET_SEGMENT = {
  INCOME: "income",
  EXPENSE: "expense",
  ASSET: "asset",
  LIABILITY: "liability",
  EQUITY: "equity",
} as const;
export const BUDGET_SEGMENT_VALUES = Object.values(BUDGET_SEGMENT);
export type BudgetSegment =
  (typeof BUDGET_SEGMENT)[keyof typeof BUDGET_SEGMENT];

// ============================================================
//  TRANSACTION LOCKING
// ============================================================

export const TRANSACTION_LOCK_MODULE = {
  SALES: "sales",
  PURCHASES: "purchases",
  BANKING: "banking",
  ACCOUNTANT: "accountant",
  ALL: "all",
} as const;
export const TRANSACTION_LOCK_MODULE_VALUES = Object.values(
  TRANSACTION_LOCK_MODULE,
);
export type TransactionLockModule =
  (typeof TRANSACTION_LOCK_MODULE)[keyof typeof TRANSACTION_LOCK_MODULE];

// ============================================================
//  ACCOUNTING SETUP / SETTINGS
// ============================================================

export const TAX_RATE_TYPE = {
  GST: "gst",
  IGST: "igst",
  CGST: "cgst",
  SGST: "sgst",
  CESS: "cess",
  TDS: "tds",
  TCS: "tcs",
  OTHER: "other",
} as const;
export const TAX_RATE_TYPE_VALUES = Object.values(TAX_RATE_TYPE);
export type TaxRateType = (typeof TAX_RATE_TYPE)[keyof typeof TAX_RATE_TYPE];

export const CUSTOM_FIELD_TYPE = {
  TEXT: "text",
  NUMBER: "number",
  DATE: "date",
  DROPDOWN: "dropdown",
  CHECKBOX: "checkbox",
} as const;
export const CUSTOM_FIELD_TYPE_VALUES = Object.values(CUSTOM_FIELD_TYPE);
export type CustomFieldType =
  (typeof CUSTOM_FIELD_TYPE)[keyof typeof CUSTOM_FIELD_TYPE];

export const CUSTOM_FIELD_APPLIES_TO = {
  ACCOUNT: "account",
  JOURNAL: "journal",
  // Additive: Sales module custom fields on the invoice document (Document Settings > Custom Fields)
  INVOICE: "invoice",
  // Additive: Sales module Customers custom fields (New Customer form > Custom Fields tab)
  CUSTOMER: "customer",
  // Additive: Sales module Payments custom fields (Payments tab > Manage Custom Fields)
  PAYMENT: "payment",
} as const;
export const CUSTOM_FIELD_APPLIES_TO_VALUES = Object.values(
  CUSTOM_FIELD_APPLIES_TO,
);
export type CustomFieldAppliesTo =
  (typeof CUSTOM_FIELD_APPLIES_TO)[keyof typeof CUSTOM_FIELD_APPLIES_TO];

export const JOURNAL_APPROVAL_THRESHOLD_ACTION = {
  REQUIRE_APPROVAL: "require_approval",
  NONE: "none",
} as const;
export const JOURNAL_APPROVAL_THRESHOLD_ACTION_VALUES = Object.values(
  JOURNAL_APPROVAL_THRESHOLD_ACTION,
);

// ============================================================
//  AI ACTION CONFIRMATION GATE (accounting module)
// ============================================================

export const AI_ACTION_STATUS = {
  PROPOSED: "proposed",
  CONFIRMED: "confirmed",
  EXECUTED: "executed",
  REJECTED: "rejected",
  EXPIRED: "expired",
} as const;
export const AI_ACTION_STATUS_VALUES = Object.values(AI_ACTION_STATUS);
export type AiActionStatus =
  (typeof AI_ACTION_STATUS)[keyof typeof AI_ACTION_STATUS];

export const AI_ACTION_TYPE = {
  CREATE_ACCOUNT: "create_account",
  UPDATE_ACCOUNT: "update_account",
  DELETE_ACCOUNT: "delete_account",
  LOCK_TRANSACTIONS: "lock_transactions",
  UNLOCK_TRANSACTIONS: "unlock_transactions",
  CREATE_BUDGET: "create_budget",
  CREATE_BANKING_RULE: "create_banking_rule",
  FIX_DATA: "fix_data",
  MERGE_PARTIES: "merge_parties",
  CREATE_DOC: "create_doc",
  TRANSITION: "transition",
  UPDATE_MASTER: "update_master",
  SCHEDULE: "schedule",
  MESSAGE_DRAFT: "message_draft",
} as const;
export const AI_ACTION_TYPE_VALUES = Object.values(AI_ACTION_TYPE);
export type AiActionType = (typeof AI_ACTION_TYPE)[keyof typeof AI_ACTION_TYPE];

// ============================================================
//  BANK ACCOUNTS (manual + connected feeds)
// ============================================================

export const BANK_ACCOUNT_TYPE = {
  BANK: "bank",
  CREDIT_CARD: "credit_card",
} as const;
export const BANK_ACCOUNT_TYPE_VALUES = Object.values(BANK_ACCOUNT_TYPE);
export type BankAccountType =
  (typeof BANK_ACCOUNT_TYPE)[keyof typeof BANK_ACCOUNT_TYPE];

export const BANK_ACCOUNT_CONNECTION_STATUS = {
  MANUAL: "manual",
  PENDING: "pending",
  CONNECTED: "connected",
} as const;
export const BANK_ACCOUNT_CONNECTION_STATUS_VALUES = Object.values(
  BANK_ACCOUNT_CONNECTION_STATUS,
);
export type BankAccountConnectionStatus =
  (typeof BANK_ACCOUNT_CONNECTION_STATUS)[keyof typeof BANK_ACCOUNT_CONNECTION_STATUS];

// ============================================================
//  JOURNAL TEMPLATES & CURRENCY ADJUSTMENTS
// ============================================================

export const JOURNAL_REPORTING_METHOD = {
  ACCRUAL_AND_CASH: "accrual_and_cash",
  ACCRUAL_ONLY: "accrual_only",
  CASH_ONLY: "cash_only",
} as const;
export const JOURNAL_REPORTING_METHOD_VALUES = Object.values(
  JOURNAL_REPORTING_METHOD,
);
export type JournalReportingMethod =
  (typeof JOURNAL_REPORTING_METHOD)[keyof typeof JOURNAL_REPORTING_METHOD];

export const CURRENCY_ADJUSTMENT_FILTER = {
  ALL: "all",
  TODAY: "today",
  THIS_WEEK: "this_week",
  THIS_MONTH: "this_month",
  THIS_QUARTER: "this_quarter",
  THIS_YEAR: "this_year",
} as const;
export const CURRENCY_ADJUSTMENT_FILTER_VALUES = Object.values(
  CURRENCY_ADJUSTMENT_FILTER,
);

// ============================================================
//  SALES INVOICE STATUS
// ============================================================

export const SALES_INVOICE_STATUS = {
  DRAFT: "draft",
  SAVED: "saved",
  PARTIALLY_PAID: "partially_paid",
  PAID: "paid",
  OVERDUE: "overdue",
  CANCELLED: "cancelled",
} as const;
export const SALES_INVOICE_STATUS_VALUES = Object.values(SALES_INVOICE_STATUS);
export type SalesInvoiceStatus =
  (typeof SALES_INVOICE_STATUS)[keyof typeof SALES_INVOICE_STATUS];

// ============================================================
//  PAYMENTS (Sales module, Payments tab — a real Payment entity,
//  distinct from the flattened SalesInvoice.payments[] rows kept for
//  backward compatibility)
// ============================================================

export const PAYMENT_STATUS = {
  DRAFT: "draft",
  PAID: "paid",
  VOID: "void",
} as const;
export const PAYMENT_STATUS_VALUES = Object.values(PAYMENT_STATUS);
export type PaymentStatus = (typeof PAYMENT_STATUS)[keyof typeof PAYMENT_STATUS];

export const PAYMENT_TYPE = {
  INVOICE_PAYMENT: "invoice_payment",
  RETAINER: "retainer",
} as const;
export const PAYMENT_TYPE_VALUES = Object.values(PAYMENT_TYPE);
export type PaymentType = (typeof PAYMENT_TYPE)[keyof typeof PAYMENT_TYPE];

// Online Payments settings (spec §7.3 item 5) — status of a gateway's connection
// for a given tenant, distinct from GSP_CONNECTION_STATUS (e-invoicing GSP link).
export const PAYMENT_GATEWAY_STATUS = {
  CONNECTED: "connected",
  DISCONNECTED: "disconnected",
} as const;
export const PAYMENT_GATEWAY_STATUS_VALUES = Object.values(PAYMENT_GATEWAY_STATUS);
export type PaymentGatewayStatus =
  (typeof PAYMENT_GATEWAY_STATUS)[keyof typeof PAYMENT_GATEWAY_STATUS];

// ============================================================
//  SALES DOCUMENT TYPE (prefixes/suffixes, notes/terms, custom fields)
// ============================================================

export const SALES_DOCUMENT_TYPE = {
  INVOICE: "invoice",
  PURCHASE: "purchase",
  SALES_RETURN: "salesReturn",
  PURCHASE_RETURN: "purchaseReturn",
  PURCHASE_ORDER: "purchaseOrder",
  DELIVERY_CHALLAN: "deliveryChallan",
  SALES_ORDER: "salesOrder",
  QUOTATION: "quotation",
  SUBSCRIPTION: "subscription",
  PAYMENT: "payment",
} as const;
export const SALES_DOCUMENT_TYPE_VALUES = Object.values(SALES_DOCUMENT_TYPE);
export type SalesDocumentType =
  (typeof SALES_DOCUMENT_TYPE)[keyof typeof SALES_DOCUMENT_TYPE];

export const DOCUMENT_PREFIX_KIND = {
  PREFIX: "prefix",
  SUFFIX: "suffix",
} as const;
export const DOCUMENT_PREFIX_KIND_VALUES = Object.values(DOCUMENT_PREFIX_KIND);
export type DocumentPrefixKind =
  (typeof DOCUMENT_PREFIX_KIND)[keyof typeof DOCUMENT_PREFIX_KIND];

// ============================================================
//  INVOICE TEMPLATE CATALOG
// ============================================================

export const INVOICE_TEMPLATE_CATEGORY = {
  INVOICE: "invoice",
  PURCHASE: "purchase",
  QUOTATION: "quotation",
} as const;
export const INVOICE_TEMPLATE_CATEGORY_VALUES = Object.values(
  INVOICE_TEMPLATE_CATEGORY,
);
export type InvoiceTemplateCategory =
  (typeof INVOICE_TEMPLATE_CATEGORY)[keyof typeof INVOICE_TEMPLATE_CATEGORY];

// ============================================================
//  E-INVOICING (NIC/GSP integration)
// ============================================================

export const EINVOICE_STATUS = {
  SUCCESS: "success",
  PENDING: "pending",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
export const EINVOICE_STATUS_VALUES = Object.values(EINVOICE_STATUS);
export type EinvoiceStatus = (typeof EINVOICE_STATUS)[keyof typeof EINVOICE_STATUS];

export const GSP_CONNECTION_STATUS = {
  NOT_CONNECTED: "not_connected",
  CONNECTED: "connected",
  FAILED: "failed",
} as const;
export const GSP_CONNECTION_STATUS_VALUES = Object.values(GSP_CONNECTION_STATUS);
export type GspConnectionStatus =
  (typeof GSP_CONNECTION_STATUS)[keyof typeof GSP_CONNECTION_STATUS];

// ============================================================
//  SALES MODULE REVAMP (Customers / Quotes / Views / Import-Export)
// ============================================================

export const CUSTOMER_TYPE = {
  BUSINESS: "business",
  INDIVIDUAL: "individual",
} as const;
export const CUSTOMER_TYPE_VALUES = Object.values(CUSTOMER_TYPE);
export type CustomerType = (typeof CUSTOMER_TYPE)[keyof typeof CUSTOMER_TYPE];

export const QUOTE_STATUS = {
  DRAFT: "draft",
  SENT: "sent",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
  INVOICED: "invoiced",
} as const;
export const QUOTE_STATUS_VALUES = Object.values(QUOTE_STATUS);
export type QuoteStatus = (typeof QUOTE_STATUS)[keyof typeof QUOTE_STATUS];

export const SALES_VIEW_VISIBILITY = {
  ONLY_ME: "only_me",
  SELECTED: "selected",
  EVERYONE: "everyone",
} as const;
export const SALES_VIEW_VISIBILITY_VALUES = Object.values(SALES_VIEW_VISIBILITY);
export type SalesViewVisibility =
  (typeof SALES_VIEW_VISIBILITY)[keyof typeof SALES_VIEW_VISIBILITY];

export const IMPORT_DUPLICATE_HANDLING = {
  SKIP: "skip",
  OVERWRITE: "overwrite",
  ADD_AS_NEW: "add_as_new",
} as const;
export const IMPORT_DUPLICATE_HANDLING_VALUES = Object.values(IMPORT_DUPLICATE_HANDLING);
export type ImportDuplicateHandling =
  (typeof IMPORT_DUPLICATE_HANDLING)[keyof typeof IMPORT_DUPLICATE_HANDLING];

export const EXPORT_FILE_FORMAT = {
  CSV: "csv",
  XLS: "xls",
  XLSX: "xlsx",
} as const;
export const EXPORT_FILE_FORMAT_VALUES = Object.values(EXPORT_FILE_FORMAT);
export type ExportFileFormat = (typeof EXPORT_FILE_FORMAT)[keyof typeof EXPORT_FILE_FORMAT];

export const SUBSCRIPTION_BILL_UNIT = {
  DAYS: "days",
  WEEKS: "weeks",
  MONTHS: "months",
  YEARS: "years",
} as const;
export const SUBSCRIPTION_BILL_UNIT_VALUES = Object.values(SUBSCRIPTION_BILL_UNIT);
export type SubscriptionBillUnit = (typeof SUBSCRIPTION_BILL_UNIT)[keyof typeof SUBSCRIPTION_BILL_UNIT];

export const SALES_SUBSCRIPTION_STATUS = {
  DRAFT: "draft",
  TRIAL: "trial",
  ACTIVE: "active",
  NON_RENEWING: "non_renewing",
  UNPAID: "unpaid",
  DUNNING: "dunning",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
} as const;
export const SALES_SUBSCRIPTION_STATUS_VALUES = Object.values(SALES_SUBSCRIPTION_STATUS);
export type SalesSubscriptionStatus =
  (typeof SALES_SUBSCRIPTION_STATUS)[keyof typeof SALES_SUBSCRIPTION_STATUS];

export const SUBSCRIPTION_BILLING_FREQUENCY = {
  WEEKLY: "weekly",
  MONTHLY: "monthly",
  QUARTERLY: "quarterly",
  HALF_YEARLY: "half_yearly",
  YEARLY: "yearly",
} as const;
export const SUBSCRIPTION_BILLING_FREQUENCY_VALUES = Object.values(SUBSCRIPTION_BILLING_FREQUENCY);
export type SubscriptionBillingFrequency =
  (typeof SUBSCRIPTION_BILLING_FREQUENCY)[keyof typeof SUBSCRIPTION_BILLING_FREQUENCY];

// Months added per billing cycle for each frequency (used to compute
// nextBillingOn / expiresOn without a full calendar recurrence library).
export const SUBSCRIPTION_FREQUENCY_MONTHS: Record<SubscriptionBillingFrequency, number> = {
  [SUBSCRIPTION_BILLING_FREQUENCY.WEEKLY]: 0, // handled as +7 days, see subscriptionBilling.ts
  [SUBSCRIPTION_BILLING_FREQUENCY.MONTHLY]: 1,
  [SUBSCRIPTION_BILLING_FREQUENCY.QUARTERLY]: 3,
  [SUBSCRIPTION_BILLING_FREQUENCY.HALF_YEARLY]: 6,
  [SUBSCRIPTION_BILLING_FREQUENCY.YEARLY]: 12,
};

// The 14 original invoice template layouts (see docs/_context/ERP.md Sales section)
export const INVOICE_TEMPLATE_KEY = {
  MODERN: "modern",
  VINTAGE: "vintage",
  MRP_DISCOUNT: "mrp_discount",
  ELEGANT: "elegant",
  SERVICE: "service",
  LANDSCAPE: "landscape",
  EVERGREEN: "evergreen",
  ELEGANT_IMAGES: "elegant_images",
  CLASSIC: "classic",
  COMPACT: "compact",
  BILL_SHIP: "bill_ship",
  LEGEND: "legend",
  SERVICE_2: "service_2",
  GENZ: "genz",
} as const;
export const INVOICE_TEMPLATE_KEY_VALUES = Object.values(INVOICE_TEMPLATE_KEY);
export type InvoiceTemplateKey =
  (typeof INVOICE_TEMPLATE_KEY)[keyof typeof INVOICE_TEMPLATE_KEY];

// ============================================================
//  SUBSCRIPTIONS — Reminders / Dunning / Webhooks (Sales revamp Part 4)
// ============================================================

export const REMINDER_SCOPE = { INVOICE: "invoice", BILL: "bill" } as const;
export const REMINDER_SCOPE_VALUES = Object.values(REMINDER_SCOPE);
export type ReminderScope = (typeof REMINDER_SCOPE)[keyof typeof REMINDER_SCOPE];

export const REMINDER_TYPE = { MANUAL: "manual", AUTOMATED: "automated" } as const;
export const REMINDER_TYPE_VALUES = Object.values(REMINDER_TYPE);
export type ReminderType = (typeof REMINDER_TYPE)[keyof typeof REMINDER_TYPE];

export const REMINDER_BASIS = {
  DUE_DATE: "due_date",
  EXPECTED_PAYMENT_DATE: "expected_payment_date",
} as const;
export const REMINDER_BASIS_VALUES = Object.values(REMINDER_BASIS);
export type ReminderBasis = (typeof REMINDER_BASIS)[keyof typeof REMINDER_BASIS];

export const REMINDER_DIRECTION = { BEFORE: "before", AFTER: "after" } as const;
export const REMINDER_DIRECTION_VALUES = Object.values(REMINDER_DIRECTION);
export type ReminderDirection = (typeof REMINDER_DIRECTION)[keyof typeof REMINDER_DIRECTION];

export const DUNNING_FINAL_SUBSCRIPTION_ACTION = {
  DO_NOTHING: "do_nothing",
  MARK_UNPAID: "mark_unpaid",
  CANCEL_SUBSCRIPTION: "cancel_subscription",
} as const;
export const DUNNING_FINAL_SUBSCRIPTION_ACTION_VALUES = Object.values(DUNNING_FINAL_SUBSCRIPTION_ACTION);

export const DUNNING_FINAL_INVOICE_ACTION = {
  DO_NOTHING: "do_nothing",
  WRITE_OFF: "write_off",
  MARK_VOID: "mark_void",
} as const;
export const DUNNING_FINAL_INVOICE_ACTION_VALUES = Object.values(DUNNING_FINAL_INVOICE_ACTION);

export const SUBSCRIPTION_WEBHOOK_EVENT = {
  CREATED: "created",
  ACTIVATED: "activated",
  RENEWED: "renewed",
  PAYMENT_FAILED: "payment_failed",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
} as const;
export const SUBSCRIPTION_WEBHOOK_EVENT_VALUES = Object.values(SUBSCRIPTION_WEBHOOK_EVENT);
export type SubscriptionWebhookEvent =
  (typeof SUBSCRIPTION_WEBHOOK_EVENT)[keyof typeof SUBSCRIPTION_WEBHOOK_EVENT];

// ============================================================
//  SALES ORDERS (Zoho-style tab, Sales revamp Part 5) — additive on top of
//  models/SaleOrder.ts's existing legacy `status` (DOCUMENT_STATUS)/`q2cStatus`
//  fields, which the pre-existing Odoo-style /sales/orders page still owns.
// ============================================================

export const SALES_ORDER_STATUS = {
  DRAFT: "draft",
  PENDING_APPROVAL: "pending_approval",
  APPROVED: "approved",
  CONFIRMED: "confirmed",
  ON_HOLD: "on_hold",
  VOID: "void",
  CLOSED: "closed",
} as const;
export const SALES_ORDER_STATUS_VALUES = Object.values(SALES_ORDER_STATUS);
export type SalesOrderStatus = (typeof SALES_ORDER_STATUS)[keyof typeof SALES_ORDER_STATUS];

export const SALES_ORDER_SHIPMENT_STATUS = {
  NOT_SHIPPED: "not_shipped",
  PARTIALLY_SHIPPED: "partially_shipped",
  SHIPPED: "shipped",
  FULFILLED: "fulfilled",
} as const;
export const SALES_ORDER_SHIPMENT_STATUS_VALUES = Object.values(SALES_ORDER_SHIPMENT_STATUS);
export type SalesOrderShipmentStatus =
  (typeof SALES_ORDER_SHIPMENT_STATUS)[keyof typeof SALES_ORDER_SHIPMENT_STATUS];

export const SALES_ORDER_INVOICING_STATUS = {
  NOT_INVOICED: "not_invoiced",
  PARTIALLY_INVOICED: "partially_invoiced",
  INVOICED: "invoiced",
} as const;
export const SALES_ORDER_INVOICING_STATUS_VALUES = Object.values(SALES_ORDER_INVOICING_STATUS);
export type SalesOrderInvoicingStatus =
  (typeof SALES_ORDER_INVOICING_STATUS)[keyof typeof SALES_ORDER_INVOICING_STATUS];

// ============================================================
//  AI RUNTIME (Aupulens AI-native finance operating layer —
//  docs/ai/BRIEF-01-FOUNDATION.md Part 2). Shared by every AI-XX workflow.
// ============================================================

export const AI_AUTONOMY_LEVEL = {
  OBSERVE: "observe",
  RECOMMEND: "recommend",
  DRAFT: "draft",
  EXECUTE: "execute",
  CONTROLLED_AUTONOMOUS: "controlled_autonomous",
  NEVER_AUTONOMOUS: "never_autonomous",
} as const;
export const AI_AUTONOMY_LEVEL_VALUES = Object.values(AI_AUTONOMY_LEVEL);
export type AiAutonomyLevel =
  (typeof AI_AUTONOMY_LEVEL)[keyof typeof AI_AUTONOMY_LEVEL];
/** Ordered lowest→highest; used by the gate to "drop one level" on a failed check. */
export const AI_AUTONOMY_LEVEL_ORDER: AiAutonomyLevel[] = [
  AI_AUTONOMY_LEVEL.OBSERVE,
  AI_AUTONOMY_LEVEL.RECOMMEND,
  AI_AUTONOMY_LEVEL.DRAFT,
  AI_AUTONOMY_LEVEL.EXECUTE,
  AI_AUTONOMY_LEVEL.CONTROLLED_AUTONOMOUS,
];

export const AI_RUN_STATUS = {
  RUNNING: "running",
  COMPLETED: "completed",
  ESCALATED: "escalated",
  FAILED: "failed",
  NO_ACTION: "no_action",
} as const;
export const AI_RUN_STATUS_VALUES = Object.values(AI_RUN_STATUS);
export type AiRunStatus = (typeof AI_RUN_STATUS)[keyof typeof AI_RUN_STATUS];

export const AI_EVENT_STATUS = {
  PENDING: "pending",
  PROCESSING: "processing",
  PROCESSED: "processed",
  FAILED: "failed",
  DEAD_LETTER: "dead_letter",
} as const;
export const AI_EVENT_STATUS_VALUES = Object.values(AI_EVENT_STATUS);
export type AiEventStatus = (typeof AI_EVENT_STATUS)[keyof typeof AI_EVENT_STATUS];

export const AI_FINDING_TYPE = {
  MATCH: "match",
  EXCEPTION: "exception",
  ANOMALY: "anomaly",
  BLOCKER: "blocker",
  PROPOSAL: "proposal",
  EXPLANATION: "explanation",
} as const;
export const AI_FINDING_TYPE_VALUES = Object.values(AI_FINDING_TYPE);
export type AiFindingType = (typeof AI_FINDING_TYPE)[keyof typeof AI_FINDING_TYPE];

export const AI_FINDING_SEVERITY = {
  CRITICAL: "critical",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
  INFO: "info",
} as const;
export const AI_FINDING_SEVERITY_VALUES = Object.values(AI_FINDING_SEVERITY);
export type AiFindingSeverity =
  (typeof AI_FINDING_SEVERITY)[keyof typeof AI_FINDING_SEVERITY];

export const AI_ATTENTION_PRIORITY = {
  CRITICAL: "critical",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
  INFO: "info",
} as const;
export const AI_ATTENTION_PRIORITY_VALUES = Object.values(AI_ATTENTION_PRIORITY);
export type AiAttentionPriority =
  (typeof AI_ATTENTION_PRIORITY)[keyof typeof AI_ATTENTION_PRIORITY];

export const AI_ATTENTION_STATUS = {
  OPEN: "open",
  RESOLVED: "resolved",
  AUTO_RESOLVED: "auto_resolved",
  DISMISSED: "dismissed",
} as const;
export const AI_ATTENTION_STATUS_VALUES = Object.values(AI_ATTENTION_STATUS);
export type AiAttentionStatus =
  (typeof AI_ATTENTION_STATUS)[keyof typeof AI_ATTENTION_STATUS];

export const AI_LEARNING_OUTCOME = {
  ACCEPTED: "accepted",
  EDITED: "edited",
  REJECTED: "rejected",
  PENDING: "pending",
  /** Chunk 9 (0.1) — a record whose resolution window (see `lib/aiRuntime/learning/resolveOutcomes.ts`)
   *  elapsed with no accept/edit/reject signal. Deliberately NOT "accepted" — silence is not
   *  agreement, and defaulting an unresolved proposal to accepted would inflate every metric
   *  reading it (override_rate, the autonomy evidence bar, governed promotion). */
  OUTCOME_UNKNOWN: "outcome_unknown",
} as const;
export const AI_LEARNING_OUTCOME_VALUES = Object.values(AI_LEARNING_OUTCOME);
export type AiLearningOutcome =
  (typeof AI_LEARNING_OUTCOME)[keyof typeof AI_LEARNING_OUTCOME];

export const AI_TOOL_SIDE_EFFECT = {
  READ: "read",
  ANALYSE: "analyse",
  DRAFT: "draft",
  EXECUTE: "execute",
} as const;
export const AI_TOOL_SIDE_EFFECT_VALUES = Object.values(AI_TOOL_SIDE_EFFECT);
export type AiToolSideEffect =
  (typeof AI_TOOL_SIDE_EFFECT)[keyof typeof AI_TOOL_SIDE_EFFECT];

// ============================================================================
// GLOBAL ADMIN CONTROL PLANE — Phase 1 (docs/admin/BRIEF-GLOBAL-ADMIN.md)
// These enums govern models/platform/** and lib/platform/** only. Never used
// by tenant-facing code — the control plane is a physically separate system
// that happens to share a database (see docs/admin/SYSTEM_INVENTORY_DELTA.md).
// ============================================================================

/** Global Admin roles (source doc §25). A completely separate domain from
 *  models/auth/User.ts's `role` field — see docs/admin/OPEN_QUESTIONS.md #1. */
export const ADMIN_ROLE = {
  GLOBAL_SUPER_ADMIN: "global_super_admin",
  GLOBAL_ADMIN: "global_admin",
  BILLING_ADMIN: "billing_admin",
  AI_ADMIN: "ai_admin",
  SUPPORT_ADMIN: "support_admin",
  SECURITY_ADMIN: "security_admin",
  READ_ONLY_ADMIN: "read_only_admin",
} as const;
export const ADMIN_ROLE_VALUES = Object.values(ADMIN_ROLE);
export type AdminRoleType = (typeof ADMIN_ROLE)[keyof typeof ADMIN_ROLE];

export const ADMIN_ROLE_LABELS: Record<AdminRoleType, string> = {
  [ADMIN_ROLE.GLOBAL_SUPER_ADMIN]: "Global Super Admin",
  [ADMIN_ROLE.GLOBAL_ADMIN]: "Global Admin",
  [ADMIN_ROLE.BILLING_ADMIN]: "Billing Admin",
  [ADMIN_ROLE.AI_ADMIN]: "AI Admin",
  [ADMIN_ROLE.SUPPORT_ADMIN]: "Support Admin",
  [ADMIN_ROLE.SECURITY_ADMIN]: "Security Admin",
  [ADMIN_ROLE.READ_ONLY_ADMIN]: "Read-Only Admin",
};

/** Status of an AdminUser account itself (not the tenant Organisation). */
export const ADMIN_USER_STATUS = {
  ACTIVE: "active",
  SUSPENDED: "suspended",
} as const;
export const ADMIN_USER_STATUS_VALUES = Object.values(ADMIN_USER_STATUS);
export type AdminUserStatus =
  (typeof ADMIN_USER_STATUS)[keyof typeof ADMIN_USER_STATUS];

/** Granular capabilities gated by lib/platform/auth/adminRbac.ts. Implemented
 *  as data (AdminRole.capabilities[]) per source doc §30 — never a scattered
 *  `if (role === ...)` conditional. The role→capability matrix itself is
 *  seeded by scripts/seed-platform-roles.ts; see docs/admin/OPEN_QUESTIONS.md
 *  #6 for why that matrix is an inferred default, not a quoted source table. */
export const ADMIN_CAPABILITY = {
  VIEW_DASHBOARD: "view_dashboard",
  VIEW_ORGANIZATIONS: "view_organizations",
  MANAGE_ORGANIZATIONS: "manage_organizations",
  SUSPEND_ORGANIZATION: "suspend_organization",
  DELETE_ORGANIZATION: "delete_organization",
  VIEW_PLANS: "view_plans",
  MANAGE_PLANS: "manage_plans",
  ASSIGN_PLAN: "assign_plan",
  VIEW_AI_USAGE: "view_ai_usage",
  MANAGE_AI_LIMITS: "manage_ai_limits",
  VIEW_AUDIT_LOGS: "view_audit_logs",
  VIEW_SECURITY_LOGS: "view_security_logs",
  MANAGE_SECURITY_CONFIG: "manage_security_config",
  MANAGE_RETENTION_POLICY: "manage_retention_policy",
  VIEW_BILLING: "view_billing",
  MANAGE_BILLING: "manage_billing",
  VIEW_ADMIN_USERS: "view_admin_users",
  MANAGE_ADMIN_USERS: "manage_admin_users",
  GLOBAL_SEARCH: "global_search",
  MANAGE_ALERTS: "manage_alerts",
  VIEW_API_MONITORING: "view_api_monitoring",
  REQUEST_ORG_ACCESS: "request_org_access",
  APPROVE_ORG_ACCESS: "approve_org_access",
  IMPERSONATE_READONLY: "impersonate_readonly",
  IMPERSONATE_WRITE: "impersonate_write",
  // Phase 10 Part 0.3 — view/manually-run the scheduled-work registry that
  // replaces the Vercel Cron schedules this project's plan no longer
  // supports.
  MANAGE_SCHEDULED_JOBS: "manage_scheduled_jobs",
} as const;
export const ADMIN_CAPABILITY_VALUES = Object.values(ADMIN_CAPABILITY);
export type AdminCapability =
  (typeof ADMIN_CAPABILITY)[keyof typeof ADMIN_CAPABILITY];

/** Organisation lifecycle status (source doc §3), tracked on
 *  models/admin/Organization.ts additively alongside the pre-existing
 *  `subscriptionStatus`/`isActive` fields — see docs/admin/OPEN_QUESTIONS.md
 *  #2 for why this is a new field rather than a repurposing of either. */
export const ORGANIZATION_STATUS = {
  INVITED: "invited",
  ONBOARDING: "onboarding",
  TRIAL: "trial",
  ACTIVE: "active",
  SUSPENDED: "suspended",
  PAYMENT_HOLD: "payment_hold",
  CANCELLED: "cancelled",
  ARCHIVED: "archived",
} as const;
export const ORGANIZATION_STATUS_VALUES = Object.values(ORGANIZATION_STATUS);
export type OrganizationStatus =
  (typeof ORGANIZATION_STATUS)[keyof typeof ORGANIZATION_STATUS];

export const ORGANIZATION_STATUS_TRANSITIONS: Record<
  OrganizationStatus,
  OrganizationStatus[]
> = {
  [ORGANIZATION_STATUS.INVITED]: [
    ORGANIZATION_STATUS.ONBOARDING,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.ONBOARDING]: [
    ORGANIZATION_STATUS.TRIAL,
    ORGANIZATION_STATUS.ACTIVE,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.TRIAL]: [
    ORGANIZATION_STATUS.ACTIVE,
    ORGANIZATION_STATUS.SUSPENDED,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.ACTIVE]: [
    ORGANIZATION_STATUS.SUSPENDED,
    ORGANIZATION_STATUS.PAYMENT_HOLD,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.SUSPENDED]: [
    ORGANIZATION_STATUS.ACTIVE,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.PAYMENT_HOLD]: [
    ORGANIZATION_STATUS.ACTIVE,
    ORGANIZATION_STATUS.SUSPENDED,
    ORGANIZATION_STATUS.CANCELLED,
  ],
  [ORGANIZATION_STATUS.CANCELLED]: [ORGANIZATION_STATUS.ARCHIVED],
  // Phase 11 Part 1.6: ARCHIVED used to be a true dead end — no transition
  // out at all. Per the decision to treat archival (not deletion) as the
  // supported way to retire an organisation (docs/admin/OPEN_QUESTIONS.md,
  // "delete organisation" entry), that only works if archiving is genuinely
  // reversible — a status a human can get stuck behind forever is not a
  // safe substitute for the destructive action it's replacing. Restoring
  // goes to ACTIVE, the one state every other lifecycle re-entry point
  // (TRIAL, SUSPENDED, PAYMENT_HOLD) already converges on.
  [ORGANIZATION_STATUS.ARCHIVED]: [ORGANIZATION_STATUS.ACTIVE],
};

export function isValidOrganizationStatusTransition(
  current: OrganizationStatus,
  next: OrganizationStatus,
): boolean {
  return (ORGANIZATION_STATUS_TRANSITIONS[current] ?? []).includes(next);
}

export const ORGANIZATION_STATUS_LABELS: Record<OrganizationStatus, string> = {
  [ORGANIZATION_STATUS.INVITED]: "Invited",
  [ORGANIZATION_STATUS.ONBOARDING]: "Onboarding",
  [ORGANIZATION_STATUS.TRIAL]: "Trial",
  [ORGANIZATION_STATUS.ACTIVE]: "Active",
  [ORGANIZATION_STATUS.SUSPENDED]: "Suspended",
  [ORGANIZATION_STATUS.PAYMENT_HOLD]: "Payment Hold",
  [ORGANIZATION_STATUS.CANCELLED]: "Cancelled",
  [ORGANIZATION_STATUS.ARCHIVED]: "Archived",
};

/** Organisation type (source doc §4) — implemented as a configurable record
 *  (models/platform/OrganizationType.ts), this enum is only the fixed set of
 *  type keys a record can be seeded under, not the behaviour itself. */
export const ORGANIZATION_TYPE = {
  SME: "sme",
  ENTERPRISE: "enterprise",
  STARTUP: "startup",
  ACCOUNTANT_CA_FIRM: "accountant_ca_firm",
  MULTI_COMPANY_GROUP: "multi_company_group",
  NON_PROFIT: "non_profit",
  EDUCATIONAL: "educational",
  CUSTOM: "custom",
} as const;
export const ORGANIZATION_TYPE_VALUES = Object.values(ORGANIZATION_TYPE);
export type OrganizationTypeKey =
  (typeof ORGANIZATION_TYPE)[keyof typeof ORGANIZATION_TYPE];

export const ORGANIZATION_TYPE_LABELS: Record<OrganizationTypeKey, string> = {
  [ORGANIZATION_TYPE.SME]: "SME",
  [ORGANIZATION_TYPE.ENTERPRISE]: "Enterprise",
  [ORGANIZATION_TYPE.STARTUP]: "Startup",
  [ORGANIZATION_TYPE.ACCOUNTANT_CA_FIRM]: "Accountant / CA Firm",
  [ORGANIZATION_TYPE.MULTI_COMPANY_GROUP]: "Multi-Company Group",
  [ORGANIZATION_TYPE.NON_PROFIT]: "Non-Profit",
  [ORGANIZATION_TYPE.EDUCATIONAL]: "Educational",
  [ORGANIZATION_TYPE.CUSTOM]: "Custom",
};

/** Global Admin plan catalogue (source doc §8). Deliberately a NEW, richer
 *  enum, not a repurposing of the pre-existing ORGANIZATION_TIER (only
 *  3 values: starter/professional/enterprise, still authoritative for every
 *  existing tenant-facing read via lib/constants/tiers.ts::getTierLimits()
 *  until Phase 3b migrates a given route). lib/platform/entitlements/resolve.ts
 *  bridges old tier → new plan key for tenants with no Plan assigned yet. */
export const PLAN_KEY = {
  FREE: "free",
  STARTER: "starter",
  GROWTH: "growth",
  PRO: "pro",
  BUSINESS: "business",
  ENTERPRISE: "enterprise",
  CUSTOM: "custom",
} as const;
export const PLAN_KEY_VALUES = Object.values(PLAN_KEY);
export type PlanKeyType = (typeof PLAN_KEY)[keyof typeof PLAN_KEY];

export const PLAN_KEY_LABELS: Record<PlanKeyType, string> = {
  [PLAN_KEY.FREE]: "Free / Trial",
  [PLAN_KEY.STARTER]: "Starter",
  [PLAN_KEY.GROWTH]: "Growth",
  [PLAN_KEY.PRO]: "Pro",
  [PLAN_KEY.BUSINESS]: "Business",
  [PLAN_KEY.ENTERPRISE]: "Enterprise",
  [PLAN_KEY.CUSTOM]: "Custom",
};

export const SUPPORT_LEVEL = {
  COMMUNITY: "community",
  EMAIL: "email",
  PRIORITY: "priority",
  DEDICATED: "dedicated",
} as const;
export const SUPPORT_LEVEL_VALUES = Object.values(SUPPORT_LEVEL);
export type SupportLevel = (typeof SUPPORT_LEVEL)[keyof typeof SUPPORT_LEVEL];

export const BILLING_CYCLE = {
  MONTHLY: "monthly",
  YEARLY: "yearly",
} as const;
export const BILLING_CYCLE_VALUES = Object.values(BILLING_CYCLE);
export type BillingCycle = (typeof BILLING_CYCLE)[keyof typeof BILLING_CYCLE];

/** Source doc §14's AI feature buckets — the vocabulary for the per-org AI
 *  usage breakdown, mapped from real call sites in docs/admin/AI_FEATURE_MAP.md. */
export const AI_USAGE_FEATURE_BUCKET = {
  AI_ASSISTANT: "ai_assistant",
  DOCUMENT_PROCESSING: "document_processing",
  AI_AUTOMATION: "ai_automation",
  AI_REPORTS: "ai_reports",
  AI_AGENTS: "ai_agents",
} as const;
export const AI_USAGE_FEATURE_BUCKET_VALUES = Object.values(AI_USAGE_FEATURE_BUCKET);
export type AiUsageFeatureBucket =
  (typeof AI_USAGE_FEATURE_BUCKET)[keyof typeof AI_USAGE_FEATURE_BUCKET];

export const AI_USAGE_REQUEST_STATUS = {
  SUCCESS: "success",
  ERROR: "error",
} as const;
export const AI_USAGE_REQUEST_STATUS_VALUES = Object.values(AI_USAGE_REQUEST_STATUS);
export type AiUsageRequestStatus =
  (typeof AI_USAGE_REQUEST_STATUS)[keyof typeof AI_USAGE_REQUEST_STATUS];

/** AI provider dimension on AiUsageRecord / AiCostRate. Historical rows have no
 *  value and default to AZURE_OPENAI (the only provider that existed). */
export const AI_PROVIDER = {
  AZURE_OPENAI: "azure_openai",
  SARVAM: "sarvam",
} as const;
export const AI_PROVIDER_VALUES = Object.values(AI_PROVIDER);
export type AiProvider = (typeof AI_PROVIDER)[keyof typeof AI_PROVIDER];

/** Kinds of Sarvam call, recorded per call for metering. */
export const SARVAM_CALL_TYPE = {
  DETECT: "detect",
  TRANSLITERATE: "transliterate",
  TRANSLATE: "translate",
  ASR: "asr",
  TTS: "tts",
} as const;
export const SARVAM_CALL_TYPE_VALUES = Object.values(SARVAM_CALL_TYPE);
export type SarvamCallType = (typeof SARVAM_CALL_TYPE)[keyof typeof SARVAM_CALL_TYPE];

/** Languages the multilingual layer handles (Sarvam BCP-47 codes, docs.sarvam.ai
 *  2026-09-19). English is included so detection has a "no translation" answer. */
export const LANGUAGE_CODE = {
  ENGLISH: "en-IN",
  HINDI: "hi-IN",
  BENGALI: "bn-IN",
  GUJARATI: "gu-IN",
  KANNADA: "kn-IN",
  MALAYALAM: "ml-IN",
  MARATHI: "mr-IN",
  ODIA: "od-IN",
  PUNJABI: "pa-IN",
  TAMIL: "ta-IN",
  TELUGU: "te-IN",
} as const;
export const LANGUAGE_CODE_VALUES = Object.values(LANGUAGE_CODE);
export type LanguageCode = (typeof LANGUAGE_CODE)[keyof typeof LANGUAGE_CODE];

/** Why the language pipeline passed the original text through untouched. */
export const LANGUAGE_DEGRADED_REASON = {
  DISABLED_GLOBAL: "disabled_global",
  DISABLED_TENANT: "disabled_tenant",
  NOT_CONFIGURED: "not_configured",
  TIMEOUT: "timeout",
  PROVIDER_ERROR: "provider_error",
  BAD_RESPONSE: "bad_response",
  UNSUPPORTED_LANGUAGE: "unsupported_language",
  LOW_CONFIDENCE: "low_confidence",
  LIMIT_REACHED: "limit_reached",
} as const;
export const LANGUAGE_DEGRADED_REASON_VALUES = Object.values(LANGUAGE_DEGRADED_REASON);
export type LanguageDegradedReason =
  (typeof LANGUAGE_DEGRADED_REASON)[keyof typeof LANGUAGE_DEGRADED_REASON];

/** Source doc §15's four at-limit behaviours. BLOCK is the default and the
 *  ONLY behaviour that existed before Phase 4 — an AiLimit-less tenant sees
 *  byte-identical behaviour to pre-Phase-4 (Hard Rule). */
export const AI_AT_LIMIT_BEHAVIOR = {
  BLOCK: "BLOCK",
  THROTTLE: "THROTTLE",
  ALLOW_WITH_OVERAGE: "ALLOW_WITH_OVERAGE",
  ALLOW_AND_LOG: "ALLOW_AND_LOG",
} as const;
export const AI_AT_LIMIT_BEHAVIOR_VALUES = Object.values(AI_AT_LIMIT_BEHAVIOR);
export type AiAtLimitBehavior =
  (typeof AI_AT_LIMIT_BEHAVIOR)[keyof typeof AI_AT_LIMIT_BEHAVIOR];

/** Source doc §28's alert conditions this phase wires for real. */
export const PLATFORM_ALERT_TYPE = {
  AI_USAGE_THRESHOLD: "ai_usage_threshold",
  ORGANIZATION_SUSPENDED: "organization_suspended",
  // Phase 9 Addendum C Part 3 — the 4 §28 conditions buildable from data
  // this project already captures.
  FAILED_LOGIN_SPIKE: "failed_login_spike",
  LARGE_SUBSCRIPTION_DOWNGRADE: "large_subscription_downgrade",
  PERMISSION_FAILURE_SPIKE: "permission_failure_spike",
  AI_COST_SPIKE: "ai_cost_spike",
  // Phase 10 Part 0.3: visibility for the scheduled-work runner that
  // replaces the Vercel Cron schedules this project's plan no longer
  // supports (docs/admin/CRON_INCIDENT.md) — "had this existed, the six
  // days would have been six minutes."
  SCHEDULER_JOB_STALE: "scheduler_job_stale",
  SCHEDULER_JOB_FAILED: "scheduler_job_failed",
  // Phase 12 Part 0.2 — distinct from SCHEDULER_JOB_FAILED (one alert per
  // individual job failure, pre-existing): this fires when the COUNT of
  // jobs simultaneously in a failed state reaches a configurable threshold
  // — the "system error spike" §28 condition, re-triaged from
  // DECLARED_NOT_POSSIBLE now that SchedulerJobRun's failure state exists.
  SYSTEM_ERROR_SPIKE: "system_error_spike",
  // Phase 11 Part 1.7 — the mass-export condition reclassified from
  // DECLARED_NOT_POSSIBLE to MISSING (Addendum C Part 0.2's audit found a
  // real export feature, lib/crm/exportEngine.ts, with no audit signal).
  MASS_DATA_EXPORT: "mass_data_export",
  // Platform SaaS billing: a renewal charge failed and the subscription entered grace.
  PAYMENT_FAILURE: "payment_failure",
  // ACC-11: nightly reconciliation detected journal_entries != journal_lines != ledger_balances.
  LEDGER_RECONCILIATION_MISMATCH: "ledger_reconciliation_mismatch",
  // INT-03: a Connect raw event failed 10 times and is dead (replay after the fix).
  CONNECT_EVENT_DEAD: "connect_event_dead",
  // INT-08: a Connect receipt or reconciliation needs a person (ambiguous payer match, open payout, provider-vs-ledger diff).
  INTEGRATION_EXCEPTION: "integration_exception",
  // PLT-15 (D31): a job missed its run SLA (overdue past its grace); resolved by its next successful run.
  SCHEDULER_MISSED_RUN: "scheduler_missed_run",
  // EVT-01 (D31): a business_events outbox row failed its handlers too often (or has a bad payload) and stopped.
  BUSINESS_EVENT_DEAD_LETTER: "business_event_dead_letter",
} as const;
export const PLATFORM_ALERT_TYPE_VALUES = Object.values(PLATFORM_ALERT_TYPE);
export type PlatformAlertType = (typeof PLATFORM_ALERT_TYPE)[keyof typeof PLATFORM_ALERT_TYPE];

export const PLATFORM_ALERT_DELIVERY_CHANNEL = {
  IN_APP: "in_app",
  EMAIL: "email",
  WEBHOOK: "webhook",
} as const;
export const PLATFORM_ALERT_DELIVERY_CHANNEL_VALUES = Object.values(PLATFORM_ALERT_DELIVERY_CHANNEL);
export type PlatformAlertDeliveryChannel =
  (typeof PLATFORM_ALERT_DELIVERY_CHANNEL)[keyof typeof PLATFORM_ALERT_DELIVERY_CHANNEL];

/** Source doc §26 — organisation access ("impersonation as supported
 *  access"). Request/approval status, never open-ended. */
export const ADMIN_ACCESS_REQUEST_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  DENIED: "denied",
  EXPIRED: "expired",
  ENDED: "ended",
} as const;
export const ADMIN_ACCESS_REQUEST_STATUS_VALUES = Object.values(ADMIN_ACCESS_REQUEST_STATUS);
export type AdminAccessRequestStatus =
  (typeof ADMIN_ACCESS_REQUEST_STATUS)[keyof typeof ADMIN_ACCESS_REQUEST_STATUS];

export const ADMIN_ACCESS_SCOPE = {
  READ: "read",
  WRITE: "write",
} as const;
export const ADMIN_ACCESS_SCOPE_VALUES = Object.values(ADMIN_ACCESS_SCOPE);
export type AdminAccessScope = (typeof ADMIN_ACCESS_SCOPE)[keyof typeof ADMIN_ACCESS_SCOPE];

/** Structured audit event taxonomy (source doc §21) — PlatformAuditLog's
 *  emitter accepts only these; never free text (contrast with the
 *  pre-existing models/admin/ActivityLog.ts, which is free text by design
 *  and is left exactly as-is). */
export const PLATFORM_EVENT_CATEGORY = {
  AUTH: "auth",
  USER: "user",
  ORGANISATION: "organisation",
  SUBSCRIPTION: "subscription",
  AI: "ai",
  SECURITY: "security",
  // Phase 10 Part 0.3 — platform-operational events (the scheduled-work
  // runner's manual "run now") that don't fit any of the six categories
  // above.
  PLATFORM: "platform",
} as const;
export const PLATFORM_EVENT_CATEGORY_VALUES = Object.values(
  PLATFORM_EVENT_CATEGORY,
);
export type PlatformEventCategory =
  (typeof PLATFORM_EVENT_CATEGORY)[keyof typeof PLATFORM_EVENT_CATEGORY];

export const PLATFORM_EVENT_TYPE = {
  // AUTH
  LOGIN_SUCCESS: "login_success",
  LOGIN_FAILED: "login_failed",
  MFA_CHALLENGE_SENT: "mfa_challenge_sent",
  MFA_CHALLENGE_FAILED: "mfa_challenge_failed",
  MFA_ENROLLED: "mfa_enrolled",
  // Phase 11 Part 1.6 — an admin's MFA enrollment cleared by another admin (Manage Global Admins),
  // forcing them through first-login enrollment again. Distinct from MFA_ENROLLED itself.
  MFA_RESET: "mfa_reset",
  // Phase 11 Part 1.6 — Security Configuration (alert thresholds, session timeout).
  SECURITY_CONFIG_UPDATED: "security_config_updated",
  LOGOUT: "logout",
  SESSION_REVOKED: "session_revoked",
  SESSION_EXPIRED_REJECTED: "session_expired_rejected",
  // USER (admin users)
  ADMIN_USER_CREATED: "admin_user_created",
  ADMIN_USER_ROLE_CHANGED: "admin_user_role_changed",
  ADMIN_USER_SUSPENDED: "admin_user_suspended",
  ADMIN_USER_REACTIVATED: "admin_user_reactivated",
  // ORGANISATION
  ORGANIZATION_VIEWED: "organization_viewed",
  ORGANIZATION_CREATED: "organization_created",
  ORGANIZATION_STATUS_CHANGED: "organization_status_changed",
  ORGANIZATION_UPDATED: "organization_updated",
  CROSS_TENANT_READ: "cross_tenant_read",
  CROSS_TENANT_READ_DENIED: "cross_tenant_read_denied",
  // SUBSCRIPTION / PLAN
  PLAN_CREATED: "plan_created",
  PLAN_UPDATED: "plan_updated",
  PLAN_ASSIGNED: "plan_assigned",
  PLAN_CHANGED: "plan_changed",
  ENTITLEMENT_OVERRIDDEN: "entitlement_overridden",
  // Platform SaaS billing (Razorpay): lifecycle changes recorded by the system or the tenant.
  SUBSCRIPTION_ACTIVATED: "subscription_activated",
  SUBSCRIPTION_RENEWED: "subscription_renewed",
  PAYMENT_SUCCEEDED: "payment_succeeded",
  PAYMENT_FAILED: "payment_failed",
  PLAN_CANCELLED: "plan_cancelled",
  PLAN_CHANGE_SCHEDULED: "plan_change_scheduled",
  PLAN_CHANGE_SCHEDULE_CANCELLED: "plan_change_schedule_cancelled",
  // AI
  AI_LIMIT_CHANGED: "ai_limit_changed",
  AI_COST_RATE_CHANGED: "ai_cost_rate_changed",
  AI_USAGE_THRESHOLD_CROSSED: "ai_usage_threshold_crossed",
  // SECURITY
  RETENTION_POLICY_APPLIED: "retention_policy_applied",
  RETENTION_DELETION_EXECUTED: "retention_deletion_executed",
  ORG_ACCESS_REQUESTED: "org_access_requested",
  ORG_ACCESS_APPROVED: "org_access_approved",
  ORG_ACCESS_DENIED: "org_access_denied",
  ORG_ACCESS_SESSION_STARTED: "org_access_session_started",
  ORG_ACCESS_SESSION_ENDED: "org_access_session_ended",
  ORG_ACCESS_ACTION_PERFORMED: "org_access_action_performed",
  SECURITY_ALERT_RAISED: "security_alert_raised",
  // Phase 9 Addendum C Part 3: every capability denial across the admin
  // surface, not only the cross-tenant gateway's own CROSS_TENANT_READ_DENIED
  // — the data source for the "repeated permission failures" §28 alert.
  CAPABILITY_DENIED: "capability_denied",
  // Phase 10 Part 0.3.
  SCHEDULER_JOB_RUN_MANUAL: "scheduler_job_run_manual",
  // Phase 11 Part 1.7 — the mass-export audit signal, source doc §28.
  MASS_DATA_EXPORT: "mass_data_export",
} as const;
export const PLATFORM_EVENT_TYPE_VALUES = Object.values(PLATFORM_EVENT_TYPE);
export type PlatformEventType =
  (typeof PLATFORM_EVENT_TYPE)[keyof typeof PLATFORM_EVENT_TYPE];

/** Severity (source doc §22). */
export const PLATFORM_SEVERITY = {
  INFO: "info",
  WARNING: "warning",
  ERROR: "error",
  CRITICAL: "critical",
  SECURITY: "security",
} as const;
export const PLATFORM_SEVERITY_VALUES = Object.values(PLATFORM_SEVERITY);
export type PlatformSeverity =
  (typeof PLATFORM_SEVERITY)[keyof typeof PLATFORM_SEVERITY];

export const PLATFORM_SEVERITY_COLORS: Record<
  PlatformSeverity,
  { bg: string; text: string }
> = {
  [PLATFORM_SEVERITY.INFO]: {
    bg: "bg-blue-500/15 border-blue-500/30",
    text: "text-blue-800 dark:text-blue-300",
  },
  [PLATFORM_SEVERITY.WARNING]: {
    bg: "bg-amber-500/15 border-amber-500/30",
    text: "text-amber-800 dark:text-amber-300",
  },
  [PLATFORM_SEVERITY.ERROR]: {
    bg: "bg-orange-500/15 border-orange-500/30",
    text: "text-orange-800 dark:text-orange-300",
  },
  [PLATFORM_SEVERITY.CRITICAL]: {
    bg: "bg-red-500/15 border-red-500/30",
    text: "text-red-700 dark:text-red-300",
  },
  [PLATFORM_SEVERITY.SECURITY]: {
    bg: "bg-purple-500/15 border-purple-500/30",
    text: "text-purple-800 dark:text-purple-300",
  },
};

