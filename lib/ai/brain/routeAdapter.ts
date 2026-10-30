import mongoose from "mongoose";
import { requireCommandAccess } from "@/lib/ai/commandAccess";
import { ErpToolError } from "@/lib/ai/erpQuery";

/**
 * Reviewed ERP route tools for the AI brain. A route is called in-process, so its own auth(), tenant check and
 * business logic run unchanged as the current user. The middleware's role-per-module gate does NOT run for an
 * in-process call, so each manifest entry re-applies it before calling. Only the fields listed in `output` reach
 * the model.
 *
 * Review status of GET /api/sales/customers/[id]: session required, tenant-scoped findOne, read-only. Approved.
 */
export interface BrainScope { tenantId: string; userId: string; role: string }

const CUSTOMER_OUTPUT = (c: any) => ({
  id: String(c._id),
  name: c.header?.displayName || c.header?.companyName || c.header?.name,
  isCompany: c.header?.is_company,
  email: c.contact_details?.email,
  phone: c.contact_details?.phone,
  mobile: c.contact_details?.mobile,
  gstin: c.gstin,
  pan: c.pan,
});

/**
 * Review status of POST /api/crm/opportunities: session + requireRole('opportunity.create'); sets tenantId,
 * createdBy and owner from the session; writes CrmAuditLog and the activity log. But it copies the whole request
 * body and doesn't check that account_id is in the user's workspace. Approved ONLY with a body the caller builds from
 * an allowlist, with the account already checked in this workspace (COMMAND_ACTIONS.create_opportunity).
 */
export async function createOpportunityViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId: string }) {
  const { POST } = await import("@/app/api/crm/opportunities/route");
  const res = await POST(new Request("http://internal/api/crm/opportunities", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any);
  const json = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow creating opportunities.", 403);
  if (!res.ok || !json?.data?._id) throw new ErpToolError("BUSINESS_RULE", "The opportunity could not be created. Nothing was saved.", 400);
  // The route acts on the request's own session; it must be the same user and workspace the plan was confirmed for.
  if (String(json.data.tenantId) !== scope.tenantId || String(json.data.createdBy) !== scope.userId) throw new ErpToolError("BUSINESS_RULE", "The opportunity was saved under a different session; please check it.", 409);
  return json.data as { _id: string; deal_name: string };
}

/**
 * Review status of POST /api/crm/accounts: session + requireRole('account.create' | 'account.write'); refuses an
 * exact same-name account in the workspace (409); sets tenantId, createdBy and owner from the session. It writes no
 * audit and copies the whole body. Approved ONLY with a body the caller builds from an allowlist
 * (COMMAND_ACTIONS.create_account, which also writes the audit entry).
 */
export async function createAccountViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId: string }) {
  const { POST } = await import("@/app/api/crm/accounts/route");
  const res = await POST(new Request("http://internal/api/crm/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any);
  const json = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow creating accounts.", 403);
  if (res.status === 409) throw new ErpToolError("BUSINESS_RULE", `An account named "${String(body.company_name)}" already exists in your workspace.`, 409);
  if (!res.ok || !json?.data?._id) throw new ErpToolError("BUSINESS_RULE", "The account could not be created. Nothing was saved.", 400);
  // The route acts on the request's own session; it must be the same user and workspace the plan was confirmed for.
  if (String(json.data.tenantId) !== scope.tenantId || String(json.data.createdBy) !== scope.userId) throw new ErpToolError("BUSINESS_RULE", "The account was saved under a different session; please check it.", 409);
  return json.data as { _id: string; company_name: string };
}

/** Calls a reviewed create route in-process as the current session and checks the result belongs to this plan's scope. */
async function createViaRoute(handler: (req: any) => Promise<Response>, path: string, body: Record<string, unknown>, scope: { tenantId: string; userId?: string }, what: string, duplicateMessage: string, resultKey = "data") {
  const res = await handler(new Request(`http://internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", `Your permissions don't allow creating ${what}.`, 403);
  if (res.status === 409) throw new ErpToolError("BUSINESS_RULE", duplicateMessage, 409);
  const data = json?.[resultKey];
  if (!res.ok || !data?._id) throw new ErpToolError("BUSINESS_RULE", `The ${what.replace(/s$/, "")} could not be created. Nothing was saved.`, 400);
  if (String(data.tenantId) !== scope.tenantId || (scope.userId && data.createdBy && String(data.createdBy) !== scope.userId)) {
    throw new ErpToolError("BUSINESS_RULE", `The ${what.replace(/s$/, "")} was saved under a different session; please check it.`, 409);
  }
  return data as { _id: string };
}

/**
 * Review status of POST /api/crm/contacts: session + requireRole('contact.create' | 'contact.write'); refuses an
 * exact email duplicate (409); sets tenantId/createdBy from the session; no audit; copies the whole body and doesn't
 * check account_id's workspace. Approved ONLY with an allowlisted body and an account checked in this workspace.
 */
export async function createContactViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId: string }) {
  const { POST } = await import("@/app/api/crm/contacts/route");
  return createViaRoute(POST, "/api/crm/contacts", body, scope, "contacts", "A contact with this email or phone already exists in your workspace.");
}

/**
 * Review status of POST /api/sales/sales-orders: session (middleware Sales gate); builds the order from named fields
 * with computeInvoiceTotals and generateSaleOrderNumber; no audit; doesn't check customerId's workspace; takes
 * status/number/salesperson from input. Approved ONLY with a body that has a customer checked in this workspace,
 * normalised lines, status "draft" and no number or salesperson.
 */
export async function createSalesOrderViaRoute(body: Record<string, unknown>, scope: { tenantId: string }) {
  const { POST } = await import("@/app/api/sales/sales-orders/route");
  return createViaRoute(POST, "/api/sales/sales-orders", body, scope, "sales orders", "That sales order number is already in use.");
}

/**
 * Review status of POST /api/finance/purchase-orders: session + requireTenantId (middleware Finance gate); generates
 * the PO number; line subtotal = qty × price and a flat 18% tax on the subtotal; sets tenantId/createdBy. It copies the
 * whole body, doesn't check partnerId/productId workspaces, writes no audit and returns { order }. Approved ONLY with
 * a body of supplier + lines resolved in this workspace (COMMAND_ACTIONS.create_purchase_order, which also audits).
 */
export async function createPurchaseOrderViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId: string }) {
  const { POST } = await import("@/app/api/finance/purchase-orders/route");
  return createViaRoute(POST, "/api/finance/purchase-orders", body, scope, "purchase orders", "That purchase order number is already in use.", "order") as Promise<{ _id: string; name?: string }>;
}

/**
 * Review status of the incoming-receipt workflow (/api/inventory/operations/transfers): POST creates a draft transfer
 * (copies the whole body, numbers it WH/IN/NNNNN, no role check beyond session + workspace); PATCH status
 * "pending_approval" records "Goods received — Quality Check initiated" (qcStatus pending). QC, GRN approval and posting
 * (which writes the Stock ledger and updates the PO's receivedQty via matchStockTransferToPO) stay with a person.
 * Approved ONLY with a body built from a purchase order resolved in this workspace (COMMAND_ACTIONS.create_goods_receipt);
 * the Brain never sends qcStatus, approval or posting.
 */
export async function createGoodsReceiptViaRoute(body: Record<string, unknown>, scope: { tenantId: string }) {
  const { POST } = await import("@/app/api/inventory/operations/transfers/route");
  const created: any = await createViaRoute(POST, "/api/inventory/operations/transfers", body, scope, "goods receipts", "That receipt number is already in use.", "transfer");
  const { PATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route");
  const id = String(created._id);
  const receiptLabel = created.header?.name || id;
  let res: Response;
  let json: any = {};
  try {
    res = await PATCH(new Request(`http://internal/api/inventory/operations/transfers/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "pending_approval" }) }) as any, { params: Promise.resolve({ id }) });
    json = await res.json().catch(() => ({}));
  } catch (err: any) {
    throw new ErpToolError("BUSINESS_RULE", `Receipt ${receiptLabel} was created as a draft but could not be marked as goods received (QC Pending); please review receipt ${receiptLabel} on the Receipts screen.`, 400);
  }
  if (!res.ok || json?.transfer?.status !== "pending_approval" || String(json.transfer?.tenantId) !== scope.tenantId) {
    throw new ErpToolError("BUSINESS_RULE", `Receipt ${receiptLabel} was created as a draft but could not be marked as goods received (QC Pending); please review receipt ${receiptLabel} on the Receipts screen.`, 400);
  }
  return json.transfer as { _id: string; header: { name: string } };
}

/**
 * Review status of POST /api/inventory/stock: session + requireTenantId; runs checkNegativeStockGuard;
 * creates a Stock ledger entry ({ product, quantity, type, reference, notes, warehouse, tenantId, createdBy }).
 * Approved ONLY with a body whose product, warehouse and quantity are vetted in this workspace
 * (COMMAND_ACTIONS.create_stock_adjustment, which also audits).
 */
export async function createStockAdjustmentViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId: string }) {
  const { POST } = await import("@/app/api/inventory/stock/route");
  const res = await POST(new Request("http://internal/api/inventory/stock", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your permissions don't allow adjusting stock.", 403);
  if (!res.ok || !json?._id) {
    throw new ErpToolError("BUSINESS_RULE", json?.error || "The stock adjustment could not be created.", 400);
  }
  if (String(json.tenantId) !== scope.tenantId) {
    throw new ErpToolError("BUSINESS_RULE", "The stock adjustment was saved under a different workspace; please check it.", 409);
  }
  return json as { _id: string; product: string; quantity: number; warehouse?: string; reference: string };
}

/**
 * Review status of POST /api/finance/journal-entries: session required, tenantId enforcement,
 * transaction lock check, smart accounting rules check, double-entry balance check (Math.abs(debit - credit) <= 0.001),
 * canonical voucher naming and DRAFT voucher assignment via createJournalEntry service. Approved.
 */
export async function createJournalEntryViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId?: string }) {
  const { POST } = await import("@/app/api/finance/journal-entries/route");
  const res = await POST(new Request("http://internal/api/finance/journal-entries", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as any);
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", json?.error || "Your permissions don't allow creating journal entries.", 403);
  if (!res.ok || !json?._id) {
    throw new ErpToolError("BUSINESS_RULE", json?.error || "The journal entry could not be created. Nothing was saved.", 400);
  }
  if (String(json.tenantId) !== scope.tenantId || (scope.userId && json.createdBy && String(json.createdBy) !== scope.userId)) {
    throw new ErpToolError("BUSINESS_RULE", "The journal entry was saved under a different session; please check it.", 409);
  }
  return json as { _id: string; header: { name: string; journalType: string }; status: string; voucherStatus: string; totals?: any; lineIds?: any[] };
}

export async function getCustomerViaRoute(customerId: unknown, scope: BrainScope) {
  const id = String(customerId ?? "");
  if (!mongoose.isValidObjectId(id)) return { error: "A valid customer id is required (look the customer up first)." };
  await requireCommandAccess("sales", scope.role, scope.tenantId); // mirrors middleware for /api/sales
  const { GET } = await import("@/app/api/sales/customers/[id]/route");
  const res = await GET(new Request(`http://internal/api/sales/customers/${id}`), { params: Promise.resolve({ id }) });
  if (!res.ok) return { error: res.status === 404 ? "Customer not found." : `Customer details are not available (${res.status}).` };
  const { customer } = await res.json();
  // Defence in depth: never pass on a record from another workspace, whatever the route returned.
  if (!customer || String(customer.tenantId) !== scope.tenantId) return { error: "Customer not found." };
  return CUSTOMER_OUTPUT(customer);
}
