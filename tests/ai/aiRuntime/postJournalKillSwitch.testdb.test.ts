/** F39: AI-runtime schedule posting (post_journal) honours the posting kill switch before claiming a period. Skipped unless QA_RUN_DB_TESTS=1. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AiSchedule, { AI_SCHEDULE_STATUS, AI_SCHEDULE_PERIOD_STATUS } from "@/models/ai/AiSchedule";
import KillSwitch from "@/models/ai/KillSwitch";
import { getTool } from "@/lib/aiRuntime/tools/registry";
import { registerScheduleWriteTools } from "@/lib/aiRuntime/tools/scheduleWriteTools";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-f39-postjournal";

describe.skipIf(!run)("post_journal kill switch (F39)", () => {
  beforeAll(async () => {
    await connectDB();
    if (!getTool("post_journal")) registerScheduleWriteTools();
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("an active posting_agents kill switch refuses the post and leaves the period unclaimed", async () => {
    const { insertedId } = await AiSchedule.collection.insertOne({
      tenantId: T, status: AI_SCHEDULE_STATUS.APPROVED, scheduleType: "prepaid_expense",
      periods: [{ periodKey: "2026-12", dueDate: new Date("2026-12-31"), amount: 1000, status: AI_SCHEDULE_PERIOD_STATUS.PENDING }],
    });
    await KillSwitch.collection.insertOne({ tenantId: T, scope: "tenant", targetKey: "posting_agents", active: true, reason: "test" });
    const handler = getTool("post_journal")!.handler as (a: unknown) => Promise<unknown>;
    await expect(
      handler({ tenantId: T, createdBy: new mongoose.Types.ObjectId().toString(), scheduleId: String(insertedId), periodKey: "2026-12", header: { date: new Date("2026-12-31") }, lineIds: [] }),
    ).rejects.toThrow(/kill switch tenant:posting_agents/);
    const after = await AiSchedule.collection.findOne({ _id: insertedId });
    expect(after!.periods[0].status).toBe(AI_SCHEDULE_PERIOD_STATUS.PENDING);
  });
});
