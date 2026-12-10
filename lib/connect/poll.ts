/**
 * One pull from a provider's API into raw_events (§64.8 "insert anything missing as a raw event with origin poll";
 * INT-06 uses it for Razorpay's settlement recon rows, which never arrive by webhook). Each listed object is stored
 * encrypted as one `origin: "poll"` raw event, deduped by object id and content, and the INT-03 worker normalizes
 * and posts it like a webhook event (the canonical idempotency key stops a polled and a delivered copy posting twice).
 * shortcut: one page per call and no stored cursor; INT-09 adds the 15-minute schedule and `sync_cursors`. Server only.
 */
import crypto from "node:crypto";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import { resolveCredentials } from "@/lib/integrations/connectionService";
import { getConnectConnector } from "./connectors";
import { bodyStore } from "./bodyStore";

export async function pullObjects(tenantId: string, connectionId: string, object: string, cursor?: string) {
  const conn = await Connection.findOne({ _id: connectionId, tenantId });
  if (!conn) throw new Error("Connection not found.");
  const connector = getConnectConnector(conn.connectorId);
  if (!connector?.list || !connector.manifest.ingress.poll?.objects.includes(object)) throw new Error(`${conn.connectorId} cannot list ${object}.`);
  const page = await connector.list({ tenantId, entityId: conn.entityId, connectionId, credentials: await resolveCredentials(conn) }, object, cursor);

  let stored = 0;
  const now = new Date();
  for (const item of page.items) {
    const body = JSON.stringify(item);
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    const dedupeKey = `poll:${item.objectType}:${item.objectId}:${digest.slice(0, 16)}`;
    if (await RawEvent.exists({ tenantId, connectionId: conn._id, dedupeKey })) continue;
    const bodyRef = await bodyStore().put({ tenantId, connectionId, digest }, body);
    const res = await RawEvent.updateOne(
      { tenantId, connectionId: conn._id, dedupeKey },
      {
        $setOnInsert: {
          entityId: conn.entityId, provider: connector.manifest.id, connectorVersion: connector.manifest.version, providerEventId: null,
          eventType: item.eventType, objectType: item.objectType, objectId: item.objectId, receivedAt: now, origin: "poll", signature: { verdict: "valid" },
          headers: {}, bodyRef, bodyDigest: digest, status: "received", attempts: 0, nextAttemptAt: now, lastError: null, canonicalIds: [],
        },
      },
      { upsert: true },
    );
    stored += res.upsertedCount;
  }
  return { listed: page.items.length, stored, next: page.next ?? null };
}
