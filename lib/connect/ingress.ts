/**
 * Webhook ingress v2 (INT-02, §64.3): token → signature → store → acknowledge, nothing else.
 *  - A bad signature stores nothing and answers 401 (AC-INT-02b).
 *  - A verified delivery is split by the connector's parse; each event is one raw_events row keyed by its
 *    dedupe key, so 50 redeliveries leave one row (AC-INT-02a). A body parse cannot read is still kept
 *    (status failed) so nothing is lost.
 *  - Email connectors get the tenant's address book from the server (`knownEmailAddresses`), and a delivery that
 *    parses to no events (personal mail, AC-XINT-02b) is acknowledged with zero writes: no body, no row.
 *  - The encrypted body is stored before the rows; any storage or database error propagates and the route
 *    answers 503 so the provider retries (AC-INT-02c).
 * Normalizing and posting are the INT-03 worker's job, never this path's. Server only.
 */
import crypto from "node:crypto";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import RawEvent from "@/models/shared/RawEvent";
import { INTEGRATION_EVENT_DIRECTION, INTEGRATION_EVENT_STATUS } from "@/models/shared/IntegrationEvent";
import { logEvent, resolveWebhookSecret } from "@/lib/integrations/connectionService";
import { getConnectConnector } from "./connectors";
import { bodyStore } from "./bodyStore";
import { candidateAddresses, knownEmailAddresses } from "./knownEmails";
import type { ProviderEvent, RawRequest } from "./sdk";

export type IngressResult = { status: number; body: Record<string, unknown> };

/** Mongo insertMany with ordered:false: how many rows were new, treating duplicate-key errors as redeliveries. */
export async function insertNew(docs: object[]): Promise<number> {
  try {
    return (await RawEvent.insertMany(docs, { ordered: false })).length;
  } catch (e) {
    const err = e as { code?: number; writeErrors?: Array<{ code?: number; err?: { code?: number } }> };
    const errors = err.writeErrors ?? (err.code === 11000 ? [{ code: 11000 }] : null);
    if (!errors || errors.some((w) => (w.code ?? w.err?.code) !== 11000)) throw e;
    return docs.length - errors.length;
  }
}

export async function receiveWebhook(input: { connectionId: string; token: string; headers: Headers; body: string }): Promise<IngressResult> {
  // An unknown id or token is an ambiguous 404 (never says which); a database error is thrown (503).
  if (!mongoose.isValidObjectId(input.connectionId) || !/^[A-Za-z0-9]{16,128}$/.test(input.token)) return { status: 404, body: { error: "Not found" } };
  await connectDB();
  const job = await Connection.findOne({ _id: input.connectionId, webhookToken: input.token });
  if (!job) return { status: 404, body: { error: "Not found" } };
  const connector = getConnectConnector(job.connectorId);
  const spec = connector?.manifest.ingress.webhook;
  if (!connector || !spec) return { status: 400, body: { error: "Connector does not accept webhooks" } };
  // A paused connection (the kill switch) keeps receiving and storing; the worker never posts for it.

  const req: RawRequest = { headers: Object.fromEntries([...input.headers.entries()].map(([k, v]) => [k.toLowerCase(), v])), body: input.body };
  const verdict = connector.verify(req, [(await resolveWebhookSecret(job)) ?? ""]);
  if (!verdict.valid) return { status: 401, body: { error: verdict.reason ?? "Invalid signature" } };
  if (connector.manifest.category === "email") req.knownAddresses = await knownEmailAddresses(job.tenantId, candidateAddresses(input.body));

  let events: ProviderEvent[] = [];
  let parseError: string | null = null;
  try {
    events = connector.parse(req);
  } catch (e) {
    parseError = `Unreadable body: ${(e as Error).message}`.slice(0, 500);
  }
  // Nothing relevant in a readable delivery (e.g. filtered personal mail): acknowledge without storing anything.
  if (!events.length && !parseError) return { status: 200, body: { received: true, stored: 0, ignored: true } };

  const tenantId = job.tenantId;
  const connectionId = String(job._id);
  const digest = crypto.createHash("sha256").update(input.body).digest("hex");
  const bodyRef = await bodyStore().put({ tenantId, connectionId, digest }, input.body);
  const now = new Date();
  const headers = Object.fromEntries((spec.keepHeaders ?? []).filter((h) => req.headers[h] !== undefined).map((h) => [h, req.headers[h].slice(0, 500)]));
  const base = {
    tenantId, entityId: job.entityId, connectionId: job._id, provider: connector.manifest.id, connectorVersion: connector.manifest.version,
    receivedAt: now, signature: { verdict: "valid" as const }, headers, bodyRef, bodyDigest: digest, attempts: 0, nextAttemptAt: now, canonicalIds: [],
  };
  const docs = events.length
    ? events.map((e) => ({ ...base, dedupeKey: connector.dedupeKey(e), providerEventId: e.eventId, eventType: e.type.slice(0, 200), objectType: e.objectType, objectId: e.objectId, status: "received", lastError: null }))
    : [{ ...base, dedupeKey: `body:${digest}`, providerEventId: null, eventType: "unparsed", objectType: null, objectId: null, status: "failed", lastError: parseError }];
  const stored = await insertNew(docs);

  if (stored) {
    await Connection.updateOne({ _id: job._id, tenantId }, { $set: { lastEventAt: now } });
    await logEvent({
      tenantId, integrationId: job._id, connectorId: job.connectorId, direction: INTEGRATION_EVENT_DIRECTION.INBOUND,
      eventType: docs[0].eventType, status: INTEGRATION_EVENT_STATUS.SUCCESS, message: `Verified webhook stored (${stored} new event(s))`, payloadDigest: digest.slice(0, 32),
    });
  }
  return { status: 200, body: { received: true, stored, duplicates: docs.length - stored } };
}
