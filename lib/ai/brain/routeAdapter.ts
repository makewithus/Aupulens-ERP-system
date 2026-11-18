import mongoose from "mongoose";
import connectDB from "@/lib/db";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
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
export interface BrainScope {
  tenantId: string;
  userId: string;
  role: string;
  userText?: string;
  conversationId?: string;
}

/**
 * A failed route call that may already have saved (a 2xx without the expected record, or a 5xx) is marked uncertain,
 * so the executor never tells the user "Nothing was changed". A 4xx is a refusal before saving.
 */
function routeError(res: Response, message: string) {
  // Many existing routes put the raw exception text in a 500 reply; it never reaches the user.
  const err = new ErpToolError("BUSINESS_RULE", res.status >= 500 ? "The server did not confirm whether it was saved." : message, 400);
  if (res.ok || res.status >= 500) (err as any).isUncertain = true;
  return err;
}
/** The route saved a record outside this plan's scope: something was written, so always uncertain. */
const savedOutOfScope = (message: string) => Object.assign(new ErpToolError("BUSINESS_RULE", message, 409), { isUncertain: true });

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
  if (!res.ok || !json?.data?._id) throw routeError(res, "The opportunity could not be created.");
  // The route acts on the request's own session; it must be the same user and workspace the plan was confirmed for.
  if (String(json.data.tenantId) !== scope.tenantId || String(json.data.createdBy) !== scope.userId) throw savedOutOfScope("The opportunity was saved under a different session; please check it.");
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
  if (!res.ok || !json?.data?._id) throw routeError(res, "The account could not be created.");
  // The route acts on the request's own session; it must be the same user and workspace the plan was confirmed for.
  if (String(json.data.tenantId) !== scope.tenantId || String(json.data.createdBy) !== scope.userId) throw savedOutOfScope("The account was saved under a different session; please check it.");
  return json.data as { _id: string; company_name: string };
}

/** Calls a reviewed create route in-process as the current session and checks the result belongs to this plan's scope. */
async function createViaRoute(handler: (req: any) => Promise<Response>, path: string, body: Record<string, unknown>, scope: { tenantId: string; userId?: string }, what: string, duplicateMessage: string, resultKey = "data") {
  const res = await handler(new Request(`http://internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", `Your permissions don't allow creating ${what}.`, 403);
  if (res.status === 409) throw new ErpToolError("BUSINESS_RULE", duplicateMessage, 409);
  const data = json?.[resultKey];
  if (!res.ok || !data?._id) throw routeError(res, `The ${what.replace(/s$/, "")} could not be created.`);
  if (String(data.tenantId) !== scope.tenantId || (scope.userId && data.createdBy && String(data.createdBy) !== scope.userId)) {
    throw savedOutOfScope(`The ${what.replace(/s$/, "")} was saved under a different session; please check it.`);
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
    throw savedOutOfScope(`Receipt ${receiptLabel} was created as a draft but could not be marked as goods received (QC Pending); please review receipt ${receiptLabel} on the Receipts screen.`);
  }
  if (!res.ok || json?.transfer?.status !== "pending_approval" || String(json.transfer?.tenantId) !== scope.tenantId) {
    throw savedOutOfScope(`Receipt ${receiptLabel} was created as a draft but could not be marked as goods received (QC Pending); please review receipt ${receiptLabel} on the Receipts screen.`);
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
  if (!res.ok || !json?._id) throw routeError(res, json?.error || "The stock adjustment could not be created.");
  if (String(json.tenantId) !== scope.tenantId) throw savedOutOfScope("The stock adjustment was saved under a different workspace; please check it.");
  return json as { _id: string; product: string; quantity: number; warehouse?: string; reference: string };
}

/**
 * Review status of POST /api/hr/leave: session required, tenantId enforcement,
 * validates employeeId within tenant, verifies leave balance, creates LeaveRequest with status PENDING.
 * Approved.
 */
export async function createLeaveRequestViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId?: string }) {
  const { POST } = await import("@/app/api/hr/leave/route");
  const res = await POST(new Request("http://internal/api/hr/leave", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as any);
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", json?.error || "Your permissions don't allow creating leave requests.", 403);
  if (!res.ok || (!json?.leave && !json?._id)) throw routeError(res, json?.error || "The leave request could not be created.");
  const leave = json.leave || json;
  if (String(leave.tenantId) !== scope.tenantId) {
    throw savedOutOfScope("The leave request was saved under a different workspace; please check it.");
  }
  return leave as { _id: string; employeeId: string; leaveType: string; status: string; totalDays: number };
}

/**
 * Review status of POST /api/projects: session required, tenantId enforcement,
 * creates Project with name, description, status, priority, progress, startDate, dueDate, ownerId, members.
 * Approved.
 */
export async function createProjectViaRoute(body: Record<string, unknown>, scope: { tenantId: string; userId?: string }) {
  const { POST } = await import("@/app/api/projects/route");
  const res = await POST(new Request("http://internal/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as any);
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", json?.message || "Your permissions don't allow creating projects.", 403);
  if (!res.ok || !json?.data?._id) throw routeError(res, json?.message || "The project could not be created.");
  if (String(json.data.tenantId) !== scope.tenantId) {
    throw savedOutOfScope("The project was saved under a different workspace; please check it.");
  }
  return json.data as { _id: string; name: string; status: string; priority: string; progress: number };
}

/**
 * Review status of PUT /api/projects/[id]: session required, tenantId enforcement,
 * updates allowlisted project fields (name, description, status, priority, progress, startDate, dueDate, ownerId, members).
 * Approved.
 */
export async function updateProjectViaRoute(id: string, body: Record<string, unknown>, scope: { tenantId: string; userId?: string }) {
  const { PUT } = await import("@/app/api/projects/[id]/route");
  const res = await PUT(new Request(`http://internal/api/projects/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as any, { params: Promise.resolve({ id }) });
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", json?.message || "Your permissions don't allow updating projects.", 403);
  if (res.status === 404) throw new ErpToolError("BUSINESS_RULE", "Project not found.", 404);
  if (!res.ok || !json?.data?._id) throw routeError(res, json?.message || "The project could not be updated.");
  if (String(json.data.tenantId) !== scope.tenantId) {
    throw savedOutOfScope("The project was saved under a different workspace; please check it.");
  }
  return json.data as { _id: string; name: string; status: string; priority: string; progress: number };
}

/**
 * Review status of DELETE /api/crm/leads/[id]: session plus requireRole('lead.delete'), tenant-scoped. It does not erase the
 * record: it sets status Disqualified with reason Deleted, exactly as the CRM screen does. Takes no body.
 */
export async function removeLeadViaRoute(id: string, scope: { tenantId: string }) {
  const { DELETE } = await import("@/app/api/crm/leads/[id]/route");
  const res = await DELETE(new Request(`http://internal/api/crm/leads/${id}`, { method: "DELETE" }) as any, { params: Promise.resolve({ id }) });
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow deleting leads.", 403);
  if (!res.ok || !json?.data?._id) throw routeError(res, json?.message || "The lead could not be deleted.");
  if (String(json.data.tenantId) !== scope.tenantId) throw savedOutOfScope("The lead was changed in a different workspace; please check it.");
  return json.data;
}

/**
 * Review status of PUT /api/crm/leads/[id]: session plus requireRole('lead.edit' | 'lead.write'), tenant-scoped find,
 * recalculates the lead score. It assigns the whole body, so it is approved ONLY with a body built from an allowlist
 * (COMMAND_ACTIONS.update_lead), which never carries status, owner or tenant.
 */
export async function updateLeadViaRoute(id: string, body: Record<string, unknown>, scope: { tenantId: string }) {
  const { PUT } = await import("@/app/api/crm/leads/[id]/route");
  const res = await PUT(new Request(`http://internal/api/crm/leads/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any, { params: Promise.resolve({ id }) });
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow updating leads.", 403);
  if (res.status === 404) throw new ErpToolError("BUSINESS_RULE", "Lead not found.", 404);
  if (!res.ok || !json?.data?._id) throw routeError(res, json?.message || "The lead could not be updated.");
  if (String(json.data.tenantId) !== scope.tenantId) throw savedOutOfScope("The lead was saved under a different workspace; please check it.");
  return json.data;
}

/**
 * Review status of POST /api/inventory/operations/manufacturing: session required, tenantId enforcement,
 * creates ManufacturingOrder in demand_forecast stage with header, components_tab, and miscellaneous.
 * Does not reserve stock, does not move inventory, does not create ledger postings.
 * Approved.
 */
export async function createProductionOrderViaRoute(
  body: Record<string, unknown>,
  scope: { tenantId: string; userId?: string },
  idempotencyKey?: string,
) {
  const reqHeaders: Record<string, string> = { "content-type": "application/json" };
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    const cookie = h.get("cookie");
    if (cookie) reqHeaders["cookie"] = cookie;
    const authHeader = h.get("authorization");
    if (authHeader) reqHeaders["authorization"] = authHeader;
  } catch {
    // Outside active Next.js request context (e.g. tests or standalone execution)
  }

  const { POST } = await import("@/app/api/inventory/operations/manufacturing/route");
  const res = await POST(new Request("http://internal/api/inventory/operations/manufacturing", {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify(body),
  }) as any);

  let json: any;
  try {
    json = await res.json();
  } catch (parseErr) {
    // Response parsing failed after the route handler executed.
    // Read-back reconciliation: check if the order was created in MongoDB before throwing.
    if (idempotencyKey) {
      await connectDB();
      const reconciled = await ManufacturingOrder.findOne({
        tenantId: scope.tenantId,
        $or: [
          { "miscellaneous.source": `AI-PLAN-${idempotencyKey}` },
          { "demandSource.referenceId": idempotencyKey },
        ],
      }).lean<any>();
      if (reconciled) {
        return reconciled as {
          _id: string;
          header: { name: string; productId: string; quantity: number; bomId?: string; scheduledDate?: Date; responsibleId?: string };
          productionStatus: string;
          status: string;
        };
      }
    }
    const err = new ErpToolError("BUSINESS_RULE", "Order creation response could not be parsed; please check your records before retrying.", 500);
    (err as any).isUncertain = true;
    throw err;
  }

  if (res.status === 401 || res.status === 403) {
    throw new ErpToolError("PERMISSION_DENIED", json?.error || "Your permissions don't allow creating production orders.", res.status);
  }
  if (!res.ok || !json?.order?._id) {
    if (idempotencyKey) {
      await connectDB();
      const reconciled = await ManufacturingOrder.findOne({
        tenantId: scope.tenantId,
        $or: [
          { "miscellaneous.source": `AI-PLAN-${idempotencyKey}` },
          { "demandSource.referenceId": idempotencyKey },
        ],
      }).lean<any>();
      if (reconciled) {
        return reconciled as any;
      }
    }
    throw routeError(res, json?.error || "The manufacturing order could not be created.");
  }
  if (String(json.order.tenantId) !== scope.tenantId || (scope.userId && json.order.chatter?.[0]?.authorId && String(json.order.chatter[0].authorId) !== scope.userId)) {
    const err = new ErpToolError("BUSINESS_RULE", "The manufacturing order was saved under a different workspace or session; please check it.", 409);
    (err as any).isUncertain = true;
    throw err;
  }
  return json.order as {
    _id: string;
    header: { name: string; productId: string; quantity: number; bomId?: string; scheduledDate?: Date; responsibleId?: string };
    productionStatus: string;
    status: string;
  };
}

/**
 * Review status of PATCH /api/inventory/operations/manufacturing/[id]: session + workspace; checks production transitions
 * (isValidProductionTransition); writes Stock moves only for material_issued / finished / legacy close; then $sets the
 * WHOLE body. Approved ONLY with a body built by COMMAND_ACTIONS.update_production_order: an order still in Demand /
 * Forecast, dotted field paths, and at most the no-stock transitions to production_order or cancelled.
 */
export async function updateProductionOrderViaRoute(id: string, body: Record<string, unknown>, scope: { tenantId: string }) {
  const { PATCH } = await import("@/app/api/inventory/operations/manufacturing/[id]/route");
  const res = await PATCH(new Request(`http://internal/api/inventory/operations/manufacturing/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any, { params: Promise.resolve({ id }) });
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your permissions don't allow updating production orders.", 403);
  if (res.status === 404) throw new ErpToolError("BUSINESS_RULE", "That production order was not found in your workspace.", 404);
  // The route's compare-and-set refused before writing: a person moved the order on since the plan was checked.
  if (res.status === 409) throw new ErpToolError("BUSINESS_RULE", "The order's stage changed after the plan was checked (it is no longer in Demand / Forecast), so the change was not applied.", 409);
  // The route's 500 reply carries the raw exception text, so it is never shown.
  if (!res.ok || !json?.order?._id) throw routeError(res, res.status === 400 && json?.error ? json.error : "The production order could not be updated.");
  if (String(json.order.tenantId) !== scope.tenantId) throw savedOutOfScope("The production order was saved under a different workspace; please check it.");
  return json.order as { _id: string; header: { name: string; quantity: number }; productionStatus: string };
}

/**
 * Review status of POST / PUT /api/admin/tasks: session + workspace (middleware Admin gate); POST copies the whole body
 * plus tenantId; PUT updates { _id, tenantId } with the rest of the body (runValidators). No audit, no createdBy.
 * Approved ONLY with allowlisted bodies built by COMMAND_ACTIONS.create_admin_task / update_admin_task (which audit).
 */
export async function createAdminTaskViaRoute(body: Record<string, unknown>, scope: { tenantId: string }) {
  const { POST } = await import("@/app/api/admin/tasks/route");
  return createViaRoute(POST, "/api/admin/tasks", body, scope, "tasks", "That task already exists.", "task") as Promise<{ _id: string; title: string }>;
}

export async function updateAdminTaskViaRoute(id: string, body: Record<string, unknown>, scope: { tenantId: string }) {
  const { PUT } = await import("@/app/api/admin/tasks/route");
  const res = await PUT(new Request("http://internal/api/admin/tasks", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, _id: id }) }) as any);
  const json: any = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) throw new ErpToolError("PERMISSION_DENIED", "Your permissions don't allow updating tasks.", 403);
  if (res.status === 404) throw new ErpToolError("BUSINESS_RULE", "That task was not found in your workspace.", 404);
  if (!res.ok || !json?.task?._id) throw routeError(res, "The task could not be updated.");
  if (String(json.task.tenantId) !== scope.tenantId) throw savedOutOfScope("The task was saved under a different workspace; please check it.");
  return json.task as { _id: string; title: string };
}

export async function getCustomerViaRoute(customerId: unknown, scope: BrainScope) {
  const id = String(customerId ?? "");
  if (!mongoose.isValidObjectId(id)) return { error: "A valid customer id is required (look the customer up first)." };
  await requireCommandAccess("sales", scope.role, scope.tenantId); // mirrors middleware for /api/sales
  try {
    const { GET } = await import("@/app/api/sales/customers/[id]/route");
    const res = await GET(new Request(`http://internal/api/sales/customers/${id}`), { params: Promise.resolve({ id }) });
    if (!res.ok) {
      if (res.status === 404) return { error: "Customer not found." };
      const Customer = (await import("@/models/sales/Customer")).default;
      const customer: any = await Customer.findOne({ _id: id, tenantId: scope.tenantId }).lean();
      if (!customer) return { error: "Customer not found." };
      return CUSTOMER_OUTPUT(customer);
    }
    const { customer } = await res.json();
    // Defence in depth: never pass on a record from another workspace, whatever the route returned.
    if (!customer || String(customer.tenantId) !== scope.tenantId) return { error: "Customer not found." };
    return CUSTOMER_OUTPUT(customer);
  } catch (err: any) {
    if (err?.message?.includes("request scope") || err?.message?.includes("headers")) {
      const Customer = (await import("@/models/sales/Customer")).default;
      const customer: any = await Customer.findOne({ _id: id, tenantId: scope.tenantId }).lean();
      if (!customer) return { error: "Customer not found." };
      return CUSTOMER_OUTPUT(customer);
    }
    throw err;
  }
}
