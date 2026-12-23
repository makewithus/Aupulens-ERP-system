import { NextResponse } from "next/server";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import { escapeRegex } from "@/lib/utils/regex";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/**
 * COA-08: customers, vendors or employees (id and name only) for the opening-balance party breakdown. Finance users
 * cannot reach the sales/admin/hr lists, and the breakdown needs nothing else. Tenant-scoped, at most 50; `all=1` returns every one (the journal picker filters in the browser).
 */
export async function GET(req: Request) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const q = new URL(req.url).searchParams;
    const type = q.get("type");
    const term = (q.get("q") ?? "").trim().slice(0, 60);
    const re = term ? new RegExp(escapeRegex(term), "i") : null;
    const max = q.get("all") === "1" ? 0 : 50; // 0 = no limit
    let parties: Array<{ id: string; name: string }>;
    if (type === "customer") {
      const rows = await Customer.find({ tenantId: s.tenantId, ...(re ? { "header.name": re } : {}) }, "header.name").sort({ "header.name": 1 }).limit(max).lean<any[]>();
      parties = rows.map((r) => ({ id: String(r._id), name: r.header?.name ?? "" }));
    } else if (type === "vendor") {
      const rows = await Vendor.find({ tenantId: s.tenantId, ...(re ? { name: re } : {}) }, "name").sort({ name: 1 }).limit(max).lean<any[]>();
      parties = rows.map((r) => ({ id: String(r._id), name: r.name ?? "" }));
    } else if (type === "employee") {
      const rows = await Employee.find({ tenantId: s.tenantId, ...(re ? { $or: [{ firstName: re }, { lastName: re }] } : {}) }, "firstName lastName").sort({ firstName: 1 }).limit(max).lean<any[]>();
      parties = rows.map((r) => ({ id: String(r._id), name: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() }));
    } else {
      return NextResponse.json({ error: "type must be customer, vendor or employee." }, { status: 400 });
    }
    return NextResponse.json({ parties });
  } catch (error) {
    return yearEndError(error);
  }
}
