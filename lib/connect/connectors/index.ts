/** SDK connectors by id (INT-01). Every one needs recorded normalize fixtures in `<id>/fixtures/` (AC-INT-01a). */
import type { Connector } from "@/lib/connect/sdk";
import { bankStatement } from "./bank_statement";
import { genericWebhook } from "./generic_webhook";
import { razorpay } from "./razorpay";
import { shopify } from "./shopify";
import { stripe } from "./stripe";
import { whatsapp } from "./whatsapp";

export const CONNECT_CONNECTORS: readonly Connector[] = [razorpay, stripe, whatsapp, shopify, genericWebhook, bankStatement];
const BY_ID = new Map(CONNECT_CONNECTORS.map((c) => [c.manifest.id, c]));

export function getConnectConnector(id: string): Connector | null {
  return BY_ID.get(id) ?? null;
}
