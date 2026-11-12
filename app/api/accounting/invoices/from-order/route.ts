import { NextResponse } from "next/server";

// D-03b: retired. It created invoices from any sale order (draft or cancelled, no duplicate check) for any role, and
// no screen called it. Sales invoices are created through /api/sales/quotes/[id]/convert-to-invoice.
export async function POST() {
  return NextResponse.json(
    { error: "This endpoint has been retired. Use /api/sales/quotes/[id]/convert-to-invoice." },
    { status: 410 },
  );
}
