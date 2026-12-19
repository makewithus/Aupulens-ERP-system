/**
 * F39 #7 (XINT-01, AC-XINT-01b) on a real disposable MongoDB: an inbound Slack/Teams approval acts only for a chat
 * user the admin linked on the connection, and a sensitive item never executes from chat whatever the payload says.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import User from "@/models/auth/User";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { executeChatApproval } from "@/lib/connect/chatApprovals";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-f39-chat";

async function proposal(params: Record<string, unknown> = {}) {
  const p = await AiActionProposal.create({ tenantId: T, module: "finance", actionType: "create_account", params, preview: {}, status: "proposed", expiresAt: new Date(Date.now() + 3600_000), userId: new mongoose.Types.ObjectId() });
  return String(p._id);
}

describe.skipIf(!run)("chat approvals (F39 #7)", () => {
  let connId: mongoose.Types.ObjectId;
  beforeAll(async () => {
    await connectDB();
    const u = await User.create({ tenantId: T, name: "Asha", email: "asha@f39.in", phone: "9000000000", password: "secret123", role: "finance" });
    const c = await Connection.collection.insertOne({ tenantId: T, entityId: T, connectorId: "slack_teams", name: "slack", webhookToken: "tok", config: { chatUserMap: { U_ASHA: String(u._id) } } });
    connId = c.insertedId as mongoose.Types.ObjectId;
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("an unlinked chat user cannot decide anything", async () => {
    const id = await proposal();
    const out = await executeChatApproval({ tenantId: T, connectionId: connId, eventId: "e1", fields: { workItemId: id, decision: "reject", sensitivity: "routine", actorUserId: "U_STRANGER" } });
    expect(out.state).toBe("skipped");
    expect((await AiActionProposal.findById(id).lean())!.status).toBe("proposed");
  });

  it("sensitive items (payload flag or server floor) wait for /inbox, even for a linked user", async () => {
    for (const [fields, params] of [
      [{ sensitivity: "sensitive" }, {}],
      [{ sensitivity: "routine" }, { docType: "finance.payment_run", action: "approve" }],
    ] as const) {
      const id = await proposal(params);
      const out = await executeChatApproval({ tenantId: T, connectionId: connId, eventId: `s-${id}`, fields: { workItemId: id, decision: "reject", actorUserId: "U_ASHA", ...fields } });
      expect(out.state).toBe("web_auth_required");
      expect((await AiActionProposal.findById(id).lean())!.status).toBe("proposed");
    }
  });

  it("a routine decision by a linked user executes under that user", async () => {
    const id = await proposal();
    const out = await executeChatApproval({ tenantId: T, connectionId: connId, eventId: "e3", fields: { workItemId: id, decision: "reject", sensitivity: "routine", actorUserId: "U_ASHA", surface: "teams" } });
    expect(out.state).toBe("executed");
    expect((await AiActionProposal.findById(id).lean())!.status).toBe("rejected");
  });
});
