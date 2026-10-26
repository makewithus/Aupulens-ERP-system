import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { verifyRazorpayWebhookSignature, extractRazorpayEventId } from "@/lib/platform/billing/webhookVerify";
import { processWebhookWithIdempotency } from "@/lib/platform/billing/idempotency";
import { fetchRazorpayOrder } from "@/lib/platform/billing/razorpayClient";
import { applyVerifiedOrderPayment, CheckoutError } from "@/lib/platform/billing/checkoutService";
import {
  applyRazorpaySubscriptionState,
  markRecurringCanceled,
  markRenewalFailed,
} from "@/lib/platform/billing/recurringService";
import { BILLING_CYCLE_VALUES, PLAN_KEY_VALUES, type BillingCycle, type PlanKeyType } from "@/lib/constants/statuses";

export async function POST(req: NextRequest) {
  const signature = req.headers.get("x-razorpay-signature");
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!webhookSecret) {
    return NextResponse.json(
      { error: "Webhook signing secret is not configured on the server." },
      { status: 500 },
    );
  }

  // 1. Read raw body as text for cryptographic HMAC verification
  const rawBody = await req.text();

  // 2. Constant-time signature verification
  const verification = verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret);
  if (!verification.valid) {
    return NextResponse.json(
      { error: "Invalid webhook signature." },
      { status: 401 },
    );
  }

  // 3. Parse JSON event payload
  let eventPayload: any;
  try {
    eventPayload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Malformed JSON payload." }, { status: 400 });
  }

  // Follow official Razorpay contract (header x-razorpay-event-id -> payload.id -> compound entity key)
  const eventId = extractRazorpayEventId(req.headers, eventPayload);
  const eventType: string = eventPayload?.event;

  if (!eventId || !eventType) {
    return NextResponse.json(
      { error: "Missing required event identity or event type." },
      { status: 400 },
    );
  }

  const paymentEntity = eventPayload?.payload?.payment?.entity;
  const subscriptionEntity = eventPayload?.payload?.subscription?.entity;
  // Log filtering only. Payment notes come from the browser checkout, so access decisions
  // never use them: tenants are resolved from our records or server-written order/subscription notes.
  const logTenantId: string | undefined = subscriptionEntity?.notes?.tenantId || paymentEntity?.notes?.tenantId;

  try {
    await connectDB();

    // 4. Atomic idempotency & replay protection wrapper
    const result = await processWebhookWithIdempotency(
      eventId,
      eventType,
      eventPayload,
      logTenantId,
      async () => {
        let outcome = "applied";

        switch (eventType) {
          case "payment.captured": {
            // Subscription charges are applied by subscription.* events, which carry the period.
            if (!paymentEntity || paymentEntity.subscription_id) break;
            if (!paymentEntity.order_id) {
              outcome = "unassociated payment (no order)";
              break;
            }
            // Browser-abandonment recovery: the order's notes were written by our server.
            const order = await fetchRazorpayOrder(paymentEntity.order_id);
            const notes = order.notes || {};
            if (
              !notes.tenantId ||
              !(PLAN_KEY_VALUES as readonly string[]).includes(notes.targetPlanKey) ||
              !(BILLING_CYCLE_VALUES as readonly string[]).includes(notes.billingCycle)
            ) {
              outcome = "unassociated payment (order is not a platform checkout)";
              break;
            }
            try {
              await applyVerifiedOrderPayment({
                tenantId: notes.tenantId,
                targetPlanKey: notes.targetPlanKey as PlanKeyType,
                billingCycle: notes.billingCycle as BillingCycle,
                razorpayPaymentId: paymentEntity.id,
                razorpayOrderId: order.id,
              });
            } catch (e) {
              // Business rejections (e.g. stale downgrade) are final; retrying would not change them.
              if (!(e instanceof CheckoutError)) throw e;
              outcome = `not applied: ${e.message}`;
            }
            break;
          }

          case "subscription.authenticated":
          case "subscription.activated":
          case "subscription.charged":
          case "subscription.resumed": {
            if (!subscriptionEntity) break;
            const applied = await applyRazorpaySubscriptionState(
              subscriptionEntity,
              eventType === "subscription.charged" ? paymentEntity : undefined,
            );
            if ("reason" in applied) outcome = applied.reason;
            break;
          }

          case "subscription.pending":
          case "subscription.halted": {
            if (!subscriptionEntity) break;
            const failed = await markRenewalFailed(subscriptionEntity.id);
            if ("reason" in failed) outcome = failed.reason;
            break;
          }

          case "payment.failed": {
            // One-time order failures change no state; the webhook log keeps the payload.
            if (!paymentEntity?.subscription_id) break;
            const failed = await markRenewalFailed(paymentEntity.subscription_id);
            if ("reason" in failed) outcome = failed.reason;
            break;
          }

          case "subscription.cancelled":
          case "subscription.completed": {
            if (!subscriptionEntity) break;
            const canceled = await markRecurringCanceled(subscriptionEntity);
            if ("reason" in canceled) outcome = canceled.reason;
            break;
          }

          default:
            outcome = "ignored";
            break;
        }

        if (outcome !== "applied" && outcome !== "ignored") {
          console.warn(`Razorpay webhook ${eventType} (${eventId}) not applied: ${outcome}`);
        }
        return { handled: true, outcome };
      },
    );

    if (result.status === "processing") {
      return NextResponse.json(
        {
          success: false,
          eventId,
          status: "processing",
          message: "Event is currently processing in-flight.",
          isDuplicate: true,
        },
        { status: 409 },
      );
    }

    return NextResponse.json({
      success: true,
      eventId,
      status: result.status,
      isDuplicate: result.isDuplicate,
      outcome: result.data?.outcome,
    });
  } catch (err) {
    console.error("Razorpay webhook processing error:", err);
    return NextResponse.json({ error: "Webhook processing error." }, { status: 500 });
  }
}
