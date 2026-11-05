/**
 * What a request may set on these records. Everything else (tenantId, createdBy, journal links, approval and lock stamps,
 * computed values) is set by the server. An allowlist rather than rejecting extras because the screens send the whole
 * loaded document back, including those fields.
 */
export const pickFields = (source: Record<string, any>, fields: readonly string[]): Record<string, any> =>
  Object.fromEntries(fields.filter((field) => source?.[field] !== undefined).map((field) => [field, source[field]]));

export const EXPENSE_FIELDS = ["description", "category", "total", "taxAmount", "isTaxIncluded", "employeeId", "paidBy", "expenseDate", "managerId", "accountId", "paymentAccountId", "notes", "status", "chatter"] as const;
/** A posted expense has a journal entry behind it, so only these can still change. */
export const POSTED_EXPENSE_FIELDS = ["notes", "chatter"] as const;
/** The workflow the Expenses screen drives. Same-status saves are allowed; posting needs approval first. */
export const EXPENSE_TRANSITIONS: Record<string, string[]> = {
  draft: ["draft", "submitted"],
  submitted: ["submitted", "approved", "refused"],
  refused: ["refused", "draft", "submitted"],
  approved: ["approved", "posted"],
  posted: ["posted"],
};
export const NEW_EXPENSE_STATUSES = ["draft", "submitted"];

export const STOCK_MOVE_FIELDS = ["reference", "moveType", "sourceLocation", "destinationLocation", "scheduledDate", "lines", "sourceDocument", "responsibleId", "notes", "moveStatus", "accounting"] as const;
/** Once executed, stock has moved, so what was moved can't be edited afterwards. */
export const STOCK_MOVE_LOCKED_FIELDS = ["reference", "moveType", "sourceLocation", "destinationLocation", "scheduledDate", "lines"] as const;
export const STOCK_MOVE_CLOSED_STATUSES = ["move_executed", "valuation_updated", "accounting_created", "cancelled"];

export const PERIOD_CLOSING_FIELDS = ["status", "notes", "accrualsNotes", "reconciliationNotes"] as const;

/** Role, permissions, status, tenant and login fields are never self-service. */
export const PROFILE_FIELDS = ["name", "phone", "department", "designation", "profilePic"] as const;

export const DELIVERY_CHALLAN_FIELDS = ["dcNumber", "customer", "customerEmail", "items", "deliveryAddress", "vehicleNumber", "driverName", "deliveryDate", "status", "notes"] as const;
