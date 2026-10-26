import crypto from "node:crypto";

export interface WebhookSignatureVerificationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verifies Razorpay HMAC SHA-256 webhook signatures in constant time.
 * Uses pure Node.js crypto; safe for edge and server runtimes without external dependencies.
 *
 * @param rawBody - Raw unparsed request body string (never re-serialized JSON)
 * @param signatureHeader - Value of 'x-razorpay-signature' header
 * @param secret - Webhook signing secret from secure server environment
 */
export function verifyRazorpayWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string | null | undefined,
): WebhookSignatureVerificationResult {
  if (!secret || !secret.trim()) {
    return { valid: false, reason: "Server webhook secret is not configured" };
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, reason: "Missing x-razorpay-signature header" };
  }

  try {
    const expectedSignature = crypto
      .createHmac("sha256", secret.trim())
      .update(rawBody, "utf8")
      .digest("hex");

    const expectedBuf = Buffer.from(expectedSignature, "utf8");
    const headerBuf = Buffer.from(signatureHeader.trim(), "utf8");

    if (expectedBuf.length !== headerBuf.length) {
      return { valid: false, reason: "Signature length mismatch" };
    }

    const isValid = crypto.timingSafeEqual(expectedBuf, headerBuf);
    return isValid
      ? { valid: true }
      : { valid: false, reason: "Signature mismatch" };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Signature verification failed",
    };
  }
}

/**
 * Authoritatively extracts or derives a unique event identifier from a Razorpay webhook request.
 * Follows official Razorpay contract:
 * 1. Checks 'x-razorpay-event-id' request header.
 * 2. Checks top-level 'id' property on the parsed payload.
 * 3. Falls back to deterministic entity-and-event compound identifier: `${event}:${entityKey}`.
 */
export function extractRazorpayEventId(
  headers: Headers | { get(name: string): string | null },
  payload: Record<string, any>,
): string | null {
  const headerId = headers.get("x-razorpay-event-id");
  if (headerId && headerId.trim()) {
    return headerId.trim();
  }

  if (payload?.id && typeof payload.id === "string" && payload.id.trim()) {
    return payload.id.trim();
  }

  const event = payload?.event;
  if (!event || typeof event !== "string") {
    return null;
  }

  const paymentId = payload?.payload?.payment?.entity?.id;
  const subscriptionId = payload?.payload?.subscription?.entity?.id;
  const orderId = payload?.payload?.order?.entity?.id;
  const invoiceId = payload?.payload?.invoice?.entity?.id;
  const createdAt = payload?.created_at || payload?.payload?.payment?.entity?.created_at || "";

  const entityKey = subscriptionId
    ? `${subscriptionId}:${paymentId || createdAt || "event"}`
    : paymentId || orderId || invoiceId;

  if (entityKey) {
    return `${event}:${entityKey}`;
  }

  return null;
}

