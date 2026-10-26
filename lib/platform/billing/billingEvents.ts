import { appendSubscriptionEvent } from "@/lib/billing/appendSubscriptionEvent";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import {
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
  SUBSCRIPTION_EVENT_TYPE,
  type PlatformEventType,
  type SubscriptionEventType,
} from "@/lib/constants/statuses";

const AUDIT_TYPE: Partial<Record<SubscriptionEventType, PlatformEventType>> = {
  [SUBSCRIPTION_EVENT_TYPE.UPGRADED]: PLATFORM_EVENT_TYPE.SUBSCRIPTION_ACTIVATED,
  [SUBSCRIPTION_EVENT_TYPE.DOWNGRADED]: PLATFORM_EVENT_TYPE.PLAN_CHANGED,
  [SUBSCRIPTION_EVENT_TYPE.RENEWED]: PLATFORM_EVENT_TYPE.SUBSCRIPTION_RENEWED,
  [SUBSCRIPTION_EVENT_TYPE.PAYMENT_SUCCEEDED]: PLATFORM_EVENT_TYPE.PAYMENT_SUCCEEDED,
  [SUBSCRIPTION_EVENT_TYPE.PAYMENT_FAILED]: PLATFORM_EVENT_TYPE.PAYMENT_FAILED,
  [SUBSCRIPTION_EVENT_TYPE.CANCELED]: PLATFORM_EVENT_TYPE.PLAN_CANCELLED,
  [SUBSCRIPTION_EVENT_TYPE.DOWNGRADE_SCHEDULED]: PLATFORM_EVENT_TYPE.PLAN_CHANGE_SCHEDULED,
  [SUBSCRIPTION_EVENT_TYPE.SCHEDULED_CHANGE_CANCELED]: PLATFORM_EVENT_TYPE.PLAN_CHANGE_SCHEDULE_CANCELLED,
};

/**
 * Platform billing's write path for lifecycle events: the tenant-facing SubscriptionEvent plus,
 * only when that event is new (not an idempotent replay), a Global Admin audit row. Audit
 * emission never throws, so it cannot fail a payment flow.
 */
export async function recordBillingEvent(params: Parameters<typeof appendSubscriptionEvent>[0]): Promise<void> {
  const created = await appendSubscriptionEvent(params);
  const eventType = AUDIT_TYPE[params.type];
  if (!created || !eventType) return;

  await emitPlatformAuditEvent({
    actor: { id: "system", role: "system" },
    tenantId: params.tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
    eventType,
    severity: params.type === SUBSCRIPTION_EVENT_TYPE.PAYMENT_FAILED || params.type === SUBSCRIPTION_EVENT_TYPE.CANCELED
      ? PLATFORM_SEVERITY.WARNING
      : PLATFORM_SEVERITY.INFO,
    entityType: "PlatformSubscription",
    entityId: params.externalEventId,
    newValue: { amount: params.amount ?? 0, currency: params.currency, ...params.meta },
  });
}
