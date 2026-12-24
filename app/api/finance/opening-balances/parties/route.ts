import { NextResponse } from "next/server";
import { listPartiesOfType } from "@/lib/accounting/journalParties";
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
    if (type !== "customer" && type !== "vendor" && type !== "employee") {
      return NextResponse.json({ error: "type must be customer, vendor or employee." }, { status: 400 });
    }
    const parties = await listPartiesOfType(s.tenantId, type, { term: (q.get("q") ?? "").trim().slice(0, 60), limit: q.get("all") === "1" ? 0 : 50 });
    return NextResponse.json({ parties });
  } catch (error) {
    return yearEndError(error);
  }
}
