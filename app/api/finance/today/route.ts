import { NextResponse } from "next/server";
import { financeToday } from "@/lib/accounting/financeToday";
import { financeHome } from "@/lib/accounting/financeHome";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** COA-10: what is waiting in the books for Finance's Today page (role gate for /api/finance comes from middleware). */
export async function GET() {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const [body, home] = await Promise.all([financeToday(s.tenantId), financeHome(s.tenantId)]);
    return NextResponse.json({ ...body, home });
  } catch (error) {
    return yearEndError(error);
  }
}
