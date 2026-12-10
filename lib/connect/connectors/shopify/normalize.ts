/** Shopify object → canonical events. Pure (AC-INT-01b). Prices are decimal strings, parsed to minor units exactly. */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";
import { parseMoney } from "@/lib/parse/money";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "order") return [];
  const d = (obj.data ?? {}) as Record<string, any>;
  const total = parseMoney(d.total_price);
  const type = d.cancelled_at ? "order.cancelled" : d.fulfillment_status === "fulfilled" ? "order.fulfilled" : "order.placed";
  return [{
    type,
    ...ctx,
    source: { provider: "shopify", objectType: "order", objectId: obj.objectId, eventId: obj.eventId },
    occurredAt: obj.occurredAt ?? "",
    amountMinor: total ? Number(total.minor) : null,
    currency: total && d.currency ? String(d.currency).toUpperCase() : null,
    fields: { orderName: d.name ?? null, financialStatus: d.financial_status ?? null, taxMinor: d.total_tax != null ? Number(parseMoney(d.total_tax)?.minor ?? 0) : null },
  }];
}
