import { NextResponse } from "next/server";

/** INT-14 (PRD §64.12): a retired write route. Nothing is read or written; the answer points to Connect. */
export function goneToConnect() {
  return NextResponse.json(
    { success: false, code: "GONE", message: "Payment gateways moved to Aupulens Connect.", location: "/integrations" },
    { status: 410, headers: { Link: '</integrations>; rel="alternate"' } },
  );
}
