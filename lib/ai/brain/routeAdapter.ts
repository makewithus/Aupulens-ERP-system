import mongoose from "mongoose";
import { requireCommandAccess } from "@/lib/ai/commandAccess";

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
