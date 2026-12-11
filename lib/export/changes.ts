/**
 * EXP-03 (§65.9, D32): the change feed over business_events (`GET /api/export/v1/changes?since=<cursor>&limit=`).
 * Outbox rows commit in any order (two transactions can commit out of _id/createdAt order), so the feed never pages
 * by _id or createdAt. Instead each committed row gets a per-tenant `feedSeq` AFTER its commit, in a transaction
 * that first writes one counter row: concurrent sequencers write-conflict on it and retry, so sequencing
 * transactions commit in feedSeq order. A reader that has seen feedSeq N can therefore never later meet a new row
 * with feedSeq <= N: nothing is skipped and nothing repeats (AC-EXP-03a). Server only.
 */
import mongoose from "mongoose";
import AiEvent from "@/models/ai/AiEvent";
import Counter from "@/models/shared/Counter";

export const CHANGES_DEFAULT_LIMIT = 100;
export const CHANGES_MAX_LIMIT = 1000;
const FEED_KEY = "business_events:feed";

export class ChangeFeedError extends Error {
  status = 400;
}

/** Gives up to `max` committed, unsequenced business events of the tenant their feed positions; returns how many. */
export async function sequenceBusinessEvents(tenantId: string, max = CHANGES_MAX_LIMIT): Promise<number> {
  try {
    await Counter.updateOne({ tenantId, key: FEED_KEY }, { $setOnInsert: { seq: 0 } }, { upsert: true });
  } catch (e: any) {
    if (e?.code !== 11000) throw e; // a concurrent first call created it
  }
  const session = await mongoose.startSession();
  try {
    let n = 0;
    await session.withTransaction(async () => {
      n = 0;
      const pending = await AiEvent.find({ tenantId, stream: "business", feedSeq: null }, "_id")
        .sort({ _id: 1 }).limit(max).session(session).lean();
      if (!pending.length) return;
      const counter = await Counter.findOneAndUpdate({ tenantId, key: FEED_KEY }, { $inc: { seq: pending.length } }, { new: true, session }).lean();
      let seq = counter!.seq - pending.length;
      await AiEvent.bulkWrite(
        pending.map((p) => ({ updateOne: { filter: { _id: p._id, feedSeq: null }, update: { $set: { feedSeq: ++seq } } } })),
        { session },
      );
      n = pending.length;
    });
    return n;
  } finally {
    await session.endSession();
  }
}

export type ChangeRecord = { seq: number; id: string; eventKey: string; idempotencyKey: string; payload: Record<string, unknown>; createdAt: Date };
export type ChangePage = { items: ChangeRecord[]; nextCursor: string; hasMore: boolean };

/** One page after `since` (a cursor from a previous page; empty = from the start). */
export async function readChanges(tenantId: string, since: string | null | undefined, limitIn?: unknown): Promise<ChangePage> {
  const after = since ? Number(since) : 0;
  if (!Number.isSafeInteger(after) || after < 0) throw new ChangeFeedError("`since` must be a cursor returned by this feed.");
  const limit = limitIn === undefined || limitIn === null || limitIn === "" ? CHANGES_DEFAULT_LIMIT : Number(limitIn);
  if (!Number.isInteger(limit) || limit < 1 || limit > CHANGES_MAX_LIMIT) throw new ChangeFeedError(`\`limit\` must be 1 to ${CHANGES_MAX_LIMIT}.`);

  await sequenceBusinessEvents(tenantId);
  const rows = await AiEvent.find({ tenantId, stream: "business", feedSeq: { $gt: after } }, "feedSeq eventKey dedupeKey payload createdAt")
    .sort({ feedSeq: 1 }).limit(limit + 1).lean();
  const items = rows.slice(0, limit).map((r) => ({
    seq: r.feedSeq!, id: String(r._id), eventKey: r.eventKey, idempotencyKey: r.dedupeKey!, payload: r.payload, createdAt: r.createdAt,
  }));
  return { items, nextCursor: String(items.at(-1)?.seq ?? after), hasMore: rows.length > limit };
}
