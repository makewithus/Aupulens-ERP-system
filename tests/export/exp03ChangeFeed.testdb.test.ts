/**
 * EXP-03 / AC-EXP-03a (§65.9, D32) on a real disposable replica set: the change feed over business_events misses
 * nothing and repeats nothing, also when transactions commit out of _id order, across 1,000+ cursor pages while
 * writers keep committing. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AiEvent from "@/models/ai/AiEvent";
import Counter from "@/models/shared/Counter";
import { enqueueModuleEvent } from "@/lib/events/outbox";
import { ChangeFeedError, readChanges } from "@/lib/export/changes";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-exp03";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = (n: number, session?: mongoose.ClientSession) =>
  enqueueModuleEvent(T, "projects.project.status_changed", `p${n}`, { documentId: `p${n}`, status: "active" }, session);

describe.skipIf(!run)("change feed over business_events (EXP-03)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([AiEvent.init(), Counter.init()]);
  });
  beforeEach(async () => {
    await Promise.all([AiEvent.deleteMany({}), Counter.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("refuses a bad cursor or limit", async () => {
    await expect(readChanges(T, "abc")).rejects.toBeInstanceOf(ChangeFeedError);
    await expect(readChanges(T, "-1")).rejects.toBeInstanceOf(ChangeFeedError);
    await expect(readChanges(T, null, 0)).rejects.toBeInstanceOf(ChangeFeedError);
    await expect(readChanges(T, null, 1001)).rejects.toBeInstanceOf(ChangeFeedError);
  });

  it("an event committed after a later one is still delivered, after it", async () => {
    // Transaction A enqueues first (smaller _id) but commits last.
    const a = await mongoose.startSession();
    a.startTransaction();
    await emit(1, a);
    await emit(2);
    const first = await readChanges(T, null, 10);
    expect(first.items.map((i) => i.payload.documentId)).toEqual(["p2"]);
    await a.commitTransaction();
    await a.endSession();
    const second = await readChanges(T, first.nextCursor, 10);
    expect(second.items.map((i) => i.payload.documentId)).toEqual(["p1"]);
    expect(second.items[0].seq).toBeGreaterThan(first.items[0].seq);
    expect((await readChanges(T, second.nextCursor, 10)).items).toHaveLength(0);
    // Another tenant sees none of them.
    expect((await readChanges("tenant-other", null, 10)).items).toHaveLength(0);
  });

  it("AC-EXP-03a: 0 missing and 0 duplicates across 1,000 cursor pages under concurrent writes", async () => {
    const WRITERS = 6;
    const PER_WRITER = 200;
    let done = 0;
    const writer = async (w: number) => {
      for (let i = 0; i < PER_WRITER; i++) {
        const n = w * PER_WRITER + i;
        const s = await mongoose.startSession();
        try {
          await s.withTransaction(async () => {
            await emit(n, s);
            await sleep(n % 7); // hold some transactions open so commits land out of _id order
          });
        } finally {
          await s.endSession();
        }
      }
      done += 1;
    };

    const seen: string[] = [];
    let cursor = "";
    let pages = 0;
    const reader = async () => {
      // Keep paging while writers run, then until the feed is drained.
      for (;;) {
        const page = await readChanges(T, cursor, 1);
        pages += 1;
        seen.push(...page.items.map((i) => String(i.payload.documentId)));
        cursor = page.nextCursor;
        if (!page.items.length && done === WRITERS) {
          const last = await readChanges(T, cursor, 1000);
          seen.push(...last.items.map((i) => String(i.payload.documentId)));
          if (!last.items.length) return;
        }
      }
    };

    await Promise.all([...Array.from({ length: WRITERS }, (_, w) => writer(w)), reader()]);
    const total = WRITERS * PER_WRITER;
    expect(pages).toBeGreaterThanOrEqual(1000);
    expect(seen).toHaveLength(total); // nothing repeated…
    expect(new Set(seen).size).toBe(total); // …and nothing missed
    expect(await AiEvent.countDocuments({ tenantId: T, stream: "business", feedSeq: null })).toBe(0);
  }, 300_000);
});
