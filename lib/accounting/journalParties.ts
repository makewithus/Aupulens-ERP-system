/** §61.14 S3: a journal line's `partnerId` may be a customer, a vendor, an employee or a party-master record. One check, one list and one lookup for all of them. */
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import Invoice from "@/models/finance/Invoice";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import type { PartyType } from "@/lib/accounting/classes/registry";
import { escapeRegex } from "@/lib/utils/regex";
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
    [Party, parties],
  ], tenantId);
}

/** Active party-master records holding this role. */
async function partiesWithRole(tenantId: string, role: PartyType) {
  const ids = await PartyRole.distinct("partyId", { tenantId, role, status: { $ne: "blocked" } });
  if (!ids.length) return [];
  return Party.find({ _id: { $in: ids }, tenantId, mergedInto: null }, "displayName legalName legacyRefs").lean<any[]>();
}

/** Customer records that are also vendors: bills keep their vendor as a Customer record, and the party master can say so. */
async function customersThatAreVendors(tenantId: string, vendorParties: any[], among?: string[]): Promise<Set<string>> {
  const billed = await Invoice.distinct("partnerId", { tenantId, moveType: { $in: ["in_invoice", "in_refund"] }, ...(among ? { partnerId: { $in: among } } : {}) });
  return new Set([...billed.map(String), ...vendorParties.flatMap((p) => p.legacyRefs?.customerIds ?? [])]);
}

/** Of these customer ids, the ones that are only customers. */
export async function customersNotVendors(tenantId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const vendors = await customersThatAreVendors(tenantId, await partiesWithRole(tenantId, "vendor"), ids);
  return ids.filter((id) => !vendors.has(id));
}

/** JRN-01: everyone a line may name for this party type, by name. A vendor-only record is listed; a customer-only one is not. */
export async function listPartiesOfType(tenantId: string, type: PartyType, { term = "", limit = 0 }: { term?: string; limit?: number } = {}): Promise<Array<{ id: string; name: string }>> {
  const re = term ? new RegExp(escapeRegex(term), "i") : null;
  const master = await partiesWithRole(tenantId, type);
  const rows: Array<{ id: string; name: string }> = [];
  if (type === "employee") {
    const found = await Employee.find({ tenantId, ...(re ? { $or: [{ firstName: re }, { lastName: re }] } : {}) }, "firstName lastName").lean<any[]>();
    rows.push(...found.map((r) => ({ id: idOf(r), name: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() })));
  } else {
    if (type === "vendor") {
      const found = await Vendor.find({ tenantId, ...(re ? { name: re } : {}) }, "name").lean<any[]>();
      rows.push(...found.map((r) => ({ id: idOf(r), name: r.name ?? "" })));
    }
    const only = type === "vendor" ? { _id: { $in: [...await customersThatAreVendors(tenantId, master)] } } : {};
    const found = await Customer.find({ tenantId, ...only, ...(re ? { "header.name": re } : {}) }, "header.name").lean<any[]>();
    rows.push(...found.map((r) => ({ id: idOf(r), name: r.header?.name ?? "" })));
  }
  // A party kept only in the party master stands for itself; one with an older record is already listed under it.
  for (const p of master) {
    const refs = p.legacyRefs ?? {};
    const older = type === "employee" ? refs.employeeIds : type === "customer" ? refs.customerIds : [...(refs.vendorIds ?? []), ...(refs.customerIds ?? [])];
    const name = p.displayName || p.legalName || "";
    if (!older?.length && (!re || re.test(name))) rows.push({ id: idOf(p), name });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return limit ? rows.slice(0, limit) : rows;
}

/** Replaces each line's `partnerId` with `{ _id, name, header: { name }, partyType }`. An id found nowhere stays as it is, so saving the form does not lose it. */
export async function loadJournalParties<T extends { lineIds?: any[] }>(entries: T[], tenantId: string): Promise<T[]> {
  const ids = distinct(entries.flatMap((e) => (e.lineIds ?? []).map((l) => l.partnerId)));
  if (!ids.length) return entries;
  const own = { _id: { $in: ids }, tenantId: { $in: ownTenantIds(tenantId) } };
  const [customers, vendors, employees, master] = await Promise.all([
    Customer.find(own, "header.name header.displayName contact_details.email").lean<any[]>(),
    Vendor.find(own, "name contactEmail").lean<any[]>(),
    Employee.find(own, "firstName lastName").lean<any[]>(),
    Party.find(own, "displayName legalName").lean<any[]>(),
  ]);
  const found = new Map<string, object>();
  const add = (row: any, partyType: string, name: string) =>
    found.set(String(row._id), { _id: row._id, name, header: { name, ...(row.header?.displayName ? { displayName: row.header.displayName } : {}) }, partyType, ...(row.contact_details ? { contact_details: row.contact_details } : {}) });
  for (const c of customers) add(c, "Customer", c.header?.name ?? "");
  for (const v of vendors) add(v.contactEmail ? { ...v, contact_details: { email: v.contactEmail } } : v, "Vendor", v.name ?? "");
  for (const e of employees) add(e, "Employee", `${e.firstName ?? ""} ${e.lastName ?? ""}`.trim());
  for (const p of master) add(p, "Party", p.displayName || p.legalName || "");
  for (const entry of entries) {
    for (const line of entry.lineIds ?? []) line.partnerId = found.get(idOf(line.partnerId)) ?? line.partnerId;
  }
  return entries;
}

/** The same for documents that hold one party: bills, purchase orders, or a transfer's `header`. Populating `partnerId` finds only Customer records, so a vendor would come back as null. */
export async function loadDocParties<T extends object>(docs: T[], tenantId: string): Promise<T[]> {
  await loadJournalParties([{ lineIds: docs }], tenantId);
  return docs;
}
