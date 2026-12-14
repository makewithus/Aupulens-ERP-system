import crypto from "node:crypto";
import { after, NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import AiEvent from "@/models/ai/AiEvent";
import { processIncomingBill } from "@/lib/agents/apClerk";
import { parseMoney } from "@/lib/parse/money";
import { wakeJob } from "@/lib/platform/scheduler/runner";

function verifySignature(rawBody: string, headerSig: string | null, secret: string): boolean {
  if (!headerSig || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const clean = headerSig.replace(/^sha256=/i, "").trim();
  const a = Buffer.from(clean, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function resolveTenantFromEmail(toHeader?: string, explicitTenant?: string): string | null {
  if (explicitTenant?.trim()) return explicitTenant.trim();
  if (!toHeader) return null;
  const m = toHeader.match(/bills\+([a-zA-Z0-9_-]+)@/i);
  return m?.[1] ?? null;
}

/**
 * S6-EXP-01 / X-02 / D45: signed webhook ingesting forwarded vendor bills (`bills+<tenant>@`).
 * Verifies HMAC-SHA256 signature (fail closed), deduplicates by messageId, invokes AP Clerk
 * immediately (<60s SLA, no 15-minute wait), and triggers `after()` / `wakeJob`.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.EMAIL_BILLS_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Email bill webhook secret is not configured.", code: "WEBHOOK_UNCONFIGURED" }, { status: 503 });
  }

  const rawBody = await req.text();
  const sig = req.headers.get("x-aupulens-signature") ?? req.headers.get("x-webhook-signature");
  if (!verifySignature(rawBody, sig, secret)) {
    return NextResponse.json({ error: "Invalid webhook signature", code: "INVALID_SIGNATURE" }, { status: 401 });
  }

  let body: Record<string, any>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Malformed JSON body", code: "BAD_REQUEST" }, { status: 400 });
  }

  await connectDB();
  const tenantId = resolveTenantFromEmail(body.to, body.tenantId);
  if (!tenantId || !(await Organization.exists({ subdomain: tenantId, isActive: true }))) {
    return NextResponse.json({ error: "Unknown or inactive tenant", code: "TENANT_NOT_FOUND" }, { status: 404 });
  }

  const messageId = typeof body.messageId === "string" && body.messageId.trim() ? body.messageId.trim() : crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 24);
  const dedupe = await AiEvent.findOneAndUpdate(
    { tenantId, eventKey: "ap.email_bill.received", dedupeKey: messageId },
    { $setOnInsert: { tenantId, eventKey: "ap.email_bill.received", dedupeKey: messageId, payload: { subject: body.subject, from: body.from } } },
    { upsert: true, new: false },
  ).lean();
  if (dedupe) {
    return NextResponse.json({ success: true, deduped: true, messageId });
  }

  // Extract structured lines or parse flat email text
  let lines = Array.isArray(body.lines) ? body.lines : null;
  if (!lines || lines.length === 0) {
    const text = String(body.text ?? body.subject ?? "");
    const amtMatch = text.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
    const parsed = amtMatch?.[1] ? parseMoney(amtMatch[1]) : null;
    const minor = parsed && parsed.minor > BigInt(0) ? Number(parsed.minor) : 0;
    if (minor <= 0) {
      return NextResponse.json({ error: "Could not parse bill lines or amount from email", code: "PARSE_FAILED" }, { status: 422 });
    }
    lines = [{ description: String(body.subject || text.slice(0, 80)), amountUntaxedMinor: minor, gstMinor: 0 }];
  }

  const outcome = await processIncomingBill(tenantId, {
    billNumber: String(body.billNumber || `EML-${messageId.slice(0, 8).toUpperCase()}`),
    vendorName: String(body.vendorName || body.fromName || "Unknown Vendor"),
    vendorGstin: typeof body.vendorGstin === "string" ? body.vendorGstin : undefined,
    invoiceDate: typeof body.invoiceDate === "string" ? body.invoiceDate : undefined,
    poReference: typeof body.poReference === "string" ? body.poReference : undefined,
    lines,
  });

  // Schedule immediate opportunistic agent wake cleanly via Next.js after() without blocking HTTP response
  try {
    after(async () => {
      await wakeJob("agent-task-runner").catch(() => undefined);
    });
  } catch {
    // Non-Next test runners call handler outside request scope where after() is unavailable
  }

  return NextResponse.json({ success: true, messageId, ...outcome });
}
