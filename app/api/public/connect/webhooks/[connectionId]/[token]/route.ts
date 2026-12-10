import { NextRequest, NextResponse } from "next/server";
import { receiveWebhook } from "@/lib/connect/ingress";

/**
 * Public webhook ingress v2 (INT-02, §64.3). Under /api/public/* so providers (no session) pass middleware;
 * security is the per-connection token plus the signature check in `receiveWebhook`. The raw body is read as
 * text before anything else because the signature covers the exact bytes. Any storage or database failure
 * answers 503 so the provider retries (AC-INT-02c); nothing here normalizes or posts.
 */
export const runtime = "nodejs";

export async function POST(req: NextRequest, props: { params: Promise<{ connectionId: string; token: string }> }) {
  const { connectionId, token } = await props.params;
  try {
    const body = await req.text();
    const result = await receiveWebhook({ connectionId, token, headers: req.headers, body });
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    console.error("[POST /api/public/connect/webhooks] storage unavailable", (error as Error)?.message);
    return NextResponse.json({ error: "Temporarily unavailable; retry later." }, { status: 503, headers: { "Retry-After": "60" } });
  }
}
