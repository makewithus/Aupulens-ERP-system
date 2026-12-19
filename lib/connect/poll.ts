/**
 * One pull from a provider's API into raw_events (§64.8 "insert anything missing as a raw event with origin poll";
 * INT-06 uses it for Razorpay's settlement recon rows, which never arrive by webhook). Each listed object is stored
 * encrypted as one `origin: "poll"` raw event, deduped by object id and content, and the INT-03 worker normalizes
 * and posts it like a webhook event (the canonical idempotency key stops a polled and a delivered copy posting twice).
 * `gapFill` (INT-09, §64.8 "gap fill every 15 minutes per connection") pages `pullObjects` from the connection's
 * `sync_cursors`: list() since the cursor, so a webhook missed or disabled for a while is inserted as an `origin:
 * "poll"` raw event and posts on the next worker run. Paused connections are skipped (kill switch). Server only.
 */
import crypto from "node:crypto";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import SyncCursor from "@/models/shared/SyncCursor";
import { resolveCredentials } from "@/lib/integrations/connectionService";
import { getConnectConnector } from "./connectors";
import { bodyStore } from "./bodyStore";
import { knownEmailAddresses } from "./knownEmails";

export async function pullObjects(tenantId: string, connectionId: string, object: string, cursor?: string, window?: { from?: Date; to?: Date }) {
  const conn = await Connection.findOne({ _id: connectionId, tenantId });
  if (!conn) throw new Error("Connection not found.");
  const connector = getConnectConnector(conn.connectorId);
  if (!connector?.list || !connector.manifest.ingress.poll?.objects.includes(object)) throw new Error(`${conn.connectorId} cannot list ${object}.`);
  const knownAddresses = connector.manifest.category === "email" ? await knownEmailAddresses(tenantId) : undefined;
  const page = await connector.list({ tenantId, entityId: conn.entityId, connectionId, credentials: await resolveCredentials(conn), knownAddresses }, object, cursor, window);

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

/** Each run re-reads 5 minutes before the last window end (late-indexed objects); dedupe makes repeats free. */
export const GAP_FILL_OVERLAP_MS = 5 * 60_000;
/** A first run (no cursor) looks back one day, never before the connection's cutover. */
export const GAP_FILL_FIRST_LOOKBACK_MS = 24 * 3_600_000;
export const GAP_FILL_MAX_PAGES = 10;

export type GapFillResult = { object: string; listed: number; stored: number; done: boolean; error: string | null };

/** One gap-fill pass for one connection: each gap-fill object from its cursor to `now` (resuming a cut-off window first). */
export async function gapFill(tenantId: string, connectionId: string, now = new Date()): Promise<GapFillResult[] | null> {
  const conn = await Connection.findOne({ _id: connectionId, tenantId }, "connectorId mode cutoverAt").lean<{ _id: unknown; connectorId: string; mode: string; cutoverAt?: Date | null }>();
  if (!conn || conn.mode === "paused") return null;
  const poll = getConnectConnector(conn.connectorId)?.manifest.ingress.poll;
  if (!poll) return null;
  const out: GapFillResult[] = [];
  for (const object of poll.gapFill ?? poll.objects) {
    const key = { tenantId, connectionId: conn._id, object };
    const cur = await SyncCursor.findOne(key).lean();
    const firstFrom = Math.max(now.getTime() - GAP_FILL_FIRST_LOOKBACK_MS, conn.cutoverAt ? +conn.cutoverAt : 0);
    const since = cur?.since ? +cur.since : firstFrom;
    const to = cur?.cursor && cur.windowTo ? cur.windowTo : now;
    const window = { from: new Date(Math.max(firstFrom, since - GAP_FILL_OVERLAP_MS)), to };
    let cursor = cur?.cursor ?? undefined;
    const r: GapFillResult = { object, listed: 0, stored: 0, done: false, error: null };
    try {
      for (let pages = 0; pages < GAP_FILL_MAX_PAGES; pages++) {
        const page = await pullObjects(tenantId, connectionId, object, cursor, window);
        r.listed += page.listed;
        r.stored += page.stored;
        cursor = page.next ?? undefined;
        if (!cursor) break;
      }
      r.done = !cursor;
    } catch (e) {
      r.error = (e instanceof Error ? e.message : String(e)).slice(0, 500); // cursor unchanged: the next run retries the window
    }
    const moved = r.error ? {} : r.done ? { since: to, cursor: null, windowTo: null } : { since: new Date(since), cursor, windowTo: to };
    await SyncCursor.updateOne(key, { $set: { ...moved, lastRunAt: now, lastResult: { listed: r.listed, stored: r.stored, error: r.error } } }, { upsert: true });
    out.push(r);
  }
  return out;
}

/** Scheduler entry (every 15 minutes): gap fill for every connection that polls and is not paused. */
export async function runGapFill(now = new Date()) {
  const conns = await Connection.find({ mode: { $ne: "paused" } }, "tenantId connectorId").lean<Array<{ _id: unknown; tenantId: string; connectorId: string }>>();
  const summary = { connections: 0, stored: 0, errors: [] as string[] };
  for (const c of conns) {
    if (!getConnectConnector(c.connectorId)?.manifest.ingress.poll) continue;
    const res = await gapFill(c.tenantId, String(c._id), now);
    if (!res) continue;
    summary.connections += 1;
    for (const r of res) {
      summary.stored += r.stored;
      if (r.error) summary.errors.push(`${String(c._id)} ${r.object}: ${r.error}`);
    }
  }
  return summary;
}
