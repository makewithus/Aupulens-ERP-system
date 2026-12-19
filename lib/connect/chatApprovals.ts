/**
 * Inbound Slack/Teams approval buttons (XINT-01, F39 #7). The connector only verifies and stores the click; the
 * worker calls this to act on it. Who clicked is decided by the server (`Connection.config.chatUserMap`: chat user
 * id → Aupulens user id, set by an admin), never by the payload. Sensitive items never execute from chat
 * (AC-XINT-01b): sensitivity is the payload's flag OR the server's own floor (`structuralSensitive`, any PLT-14
 * checkpoint), and those wait for the person to decide in /inbox under a signed-in Aupulens session. Server only.
 */
import mongoose from "mongoose";
import Connection from "@/models/shared/Connection";
import User from "@/models/auth/User";
import { ENTITY_STATUS } from "@/lib/constants/statuses";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { AgentError, decideProposal } from "@/lib/agents/proposals";
import { structuralSensitive } from "@/lib/agents/checkpoint";

export type ChatApprovalOutcome = { state: "executed" | "web_auth_required" | "skipped"; note: string };

export async function executeChatApproval(input: {
  tenantId: string;
  connectionId: unknown;
  eventId: string | null;
  fields: Record<string, string | number | boolean | null>;
}): Promise<ChatApprovalOutcome> {
  const { tenantId, fields } = input;
  const proposalId = String(fields.workItemId ?? "");
  if (!mongoose.isValidObjectId(proposalId)) return { state: "skipped", note: "No inbox proposal id on the action." };
  const proposal = await AiActionProposal.findOne({ _id: proposalId, tenantId }, "params").lean<{ params?: Record<string, unknown> } | null>();
  if (!proposal) return { state: "skipped", note: "Proposal not found in this workspace." };

  const params = proposal.params ?? {};
  const sensitive = fields.sensitivity === "sensitive" || Boolean(params.autonomy) || Boolean(structuralSensitive(String(params.docType ?? ""), String(params.action ?? "")));
  if (sensitive) return { state: "web_auth_required", note: `WEB_AUTH_REQUIRED: decide in Aupulens (/inbox?verifyApproval=${proposalId}).` };

  const conn = await Connection.findOne({ _id: input.connectionId, tenantId }, "config").lean<{ config?: { chatUserMap?: Record<string, string> } } | null>();
  const userId = conn?.config?.chatUserMap?.[String(fields.actorUserId ?? "")];
  if (!userId || !mongoose.isValidObjectId(userId)) return { state: "skipped", note: "The chat user is not linked to an Aupulens user on this connection." };
  const user = await User.findOne({ _id: userId, tenantId, status: ENTITY_STATUS.ACTIVE }, "role name permissions").lean<{ _id: unknown; role?: string; name?: string; permissions?: string[] } | null>();
  if (!user) return { state: "skipped", note: "The linked Aupulens user is missing or inactive." };

  try {
    await decideProposal({
      tenantId,
      proposalId,
      decision: fields.decision === "reject" ? "reject" : "approve",
      actor: { kind: "user", id: String(user._id), role: user.role, ...(user.name ? { name: user.name } : {}), permissions: user.permissions ?? [] } as never,
      ...(input.eventId ? { applyKey: `chat:${input.eventId}` } : {}),
    });
    return { state: "executed", note: `Decided from ${fields.surface === "teams" ? "Teams" : "Slack"} by ${String(user._id)}.` };
  } catch (e) {
    if (e instanceof AgentError) return { state: "skipped", note: `${e.code}: ${e.message}` };
    throw e;
  }
}
