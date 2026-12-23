/** §61.14 S3: a journal line's `partnerId` may be a customer, a vendor or an employee. One check and one lookup for all three. */
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import { ownTenantIds, rejectForeignRecords } from "@/lib/tenant/foreignCustomer";

const idOf = (v: any) => String(v?._id ?? v ?? "");
const distinct = (values: unknown[]) => [...new Set(values.map(idOf).filter(Boolean))];

/** The 400 to return when a line points at another workspace's account or party, else null. */
export function rejectForeignJournalRefs(lineIds: any, tenantId: string) {
  const lines: any[] = Array.isArray(lineIds) ? lineIds : [];
  const parties = distinct(lines.map((l) => l?.partnerId));
  return rejectForeignRecords([
    [Account, distinct(lines.map((l) => l?.accountId))],
    [Customer, parties],
    [Vendor, parties],
    [Employee, parties],
  ], tenantId);
}

/** Replaces each line's `partnerId` with `{ _id, name, header: { name }, partyType }`. An id found nowhere stays as it is, so saving the form does not lose it. */
export async function loadJournalParties<T extends { lineIds?: any[] }>(entries: T[], tenantId: string): Promise<T[]> {
  const ids = distinct(entries.flatMap((e) => (e.lineIds ?? []).map((l) => l.partnerId)));
  if (!ids.length) return entries;
  const own = { _id: { $in: ids }, tenantId: { $in: ownTenantIds(tenantId) } };
  const [customers, vendors, employees] = await Promise.all([
    Customer.find(own, "header.name contact_details.email").lean<any[]>(),
    Vendor.find(own, "name").lean<any[]>(),
    Employee.find(own, "firstName lastName").lean<any[]>(),
  ]);
  const found = new Map<string, object>();
  const add = (row: any, partyType: string, name: string) =>
    found.set(String(row._id), { _id: row._id, name, header: { name }, partyType, ...(row.contact_details ? { contact_details: row.contact_details } : {}) });
  for (const c of customers) add(c, "Customer", c.header?.name ?? "");
  for (const v of vendors) add(v, "Vendor", v.name ?? "");
  for (const e of employees) add(e, "Employee", `${e.firstName ?? ""} ${e.lastName ?? ""}`.trim());
  for (const entry of entries) {
    for (const line of entry.lineIds ?? []) line.partnerId = found.get(idOf(line.partnerId)) ?? line.partnerId;
  }
  return entries;
}
