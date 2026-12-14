import crypto from "node:crypto";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import CodingMemory, { type ICodingMemory } from "@/models/ai/CodingMemory";
import PostingRule from "@/models/finance/PostingRule";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { hasPermission } from "@/lib/platform/access/permissions";
import type { KernelActor } from "@/lib/kernel/types";
import { AI_ACTION_TYPE, AI_ATTENTION_PRIORITY, AI_ATTENTION_STATUS } from "@/lib/constants/statuses";

export class CodingMemoryError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = "CodingMemoryError";
  }
}

/** D49 (Finance Tech Guide pp. 16, 59): Teach Mode promotes after 5 consistent overrides/decisions. */
export const TEACH_MODE_MIN_EDITS = 5;

export function hashDescription(text: string): string {
  const norm = text
    .toLowerCase()
    .replace(/\b\d+\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return "*";
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 24);
}

export interface VendorKeyInput {
  partyId?: string;
  vendorId?: string;
  gstin?: string;
  name?: string;
}

export function partnerKeysForVendor(v: VendorKeyInput): string[] {
  const keys: string[] = [];
  if (v.gstin?.trim()) keys.push(`gstin:${v.gstin.trim().toUpperCase()}`);
  if (v.partyId?.trim()) keys.push(`party:${v.partyId.trim()}`);
  if (v.vendorId?.trim()) keys.push(`vendor:${v.vendorId.trim()}`);
  if (v.name?.trim()) keys.push(`name:${v.name.trim().toLowerCase().replace(/\s+/g, " ")}`);
  return Array.from(new Set(keys));
}

export async function lookupCodingMemory(
  tenantId: string,
  vendor: VendorKeyInput,
  description: string,
): Promise<ICodingMemory | null> {
  await connectDB();
  const keys = partnerKeysForVendor(vendor);
  if (keys.length === 0) return null;
  const descHash = hashDescription(description);
  const hashes = descHash === "*" ? ["*"] : [descHash, "*"];
  const rows = await CodingMemory.find({
    tenantId,
    partnerKey: { $in: keys },
    descriptionHash: { $in: hashes },
  }).lean<ICodingMemory[]>();
  if (rows.length === 0) return null;

  rows.sort((a, b) => {
    const exactA = a.descriptionHash === descHash ? 1 : 0;
    const exactB = b.descriptionHash === descHash ? 1 : 0;
    if (exactA !== exactB) return exactB - exactA;
    const keyRankA = keys.indexOf(a.partnerKey);
    const keyRankB = keys.indexOf(b.partnerKey);
    if (keyRankA !== keyRankB) return keyRankA - keyRankB;
    if (Boolean(a.autoApprovePattern) !== Boolean(b.autoApprovePattern)) {
      return b.autoApprovePattern ? 1 : -1;
    }
    return (b.count ?? 0) - (a.count ?? 0);
  });
  return rows[0];
}

export interface RecordCodingInput {
  tenantId: string;
  partnerKey: string;
  partnerLabel?: string;
  description: string;
  accountId: string;
  accountCode?: string;
  accountName?: string;
  tdsSection?: string;
  hsnSacCode?: string;
  isEdit?: boolean;
  rememberPattern?: boolean;
}

async function upsertSingleMemory(
  tenantId: string,
  partnerKey: string,
  descriptionHash: string,
  input: RecordCodingInput,
): Promise<ICodingMemory> {
  const existing = await CodingMemory.findOne({ tenantId, partnerKey, descriptionHash });
  const acctObjId = new mongoose.Types.ObjectId(input.accountId);

  if (!existing) {
    return CodingMemory.create({
      tenantId,
      partnerKey,
      partnerLabel: input.partnerLabel,
      descriptionHash,
      descriptionSample: input.description.slice(0, 140),
      accountId: acctObjId,
      accountCode: input.accountCode,
      accountName: input.accountName,
      tdsSection: input.tdsSection,
      hsnSacCode: input.hsnSacCode,
      count: 1,
      teachEditCount: input.isEdit ? 1 : 0,
      autoApprovePattern: Boolean(input.rememberPattern),
      lastUsed: new Date(),
    });
  }

  const sameAccount = String(existing.accountId) === String(acctObjId);
  if (sameAccount) {
    existing.count += 1;
    if (input.isEdit) existing.teachEditCount += 1;
    if (input.rememberPattern) existing.autoApprovePattern = true;
  } else {
    existing.accountId = acctObjId;
    existing.accountCode = input.accountCode;
    existing.accountName = input.accountName;
    existing.tdsSection = input.tdsSection;
    existing.hsnSacCode = input.hsnSacCode;
    existing.count = 1;
    existing.teachEditCount = input.isEdit ? 1 : 0;
    existing.autoApprovePattern = Boolean(input.rememberPattern);
    existing.promotedRuleProposalId = undefined;
  }
  if (input.partnerLabel) existing.partnerLabel = input.partnerLabel;
  existing.lastUsed = new Date();
  await existing.save();
  return existing;
}

/**
 * Records an approved coding or UI Teach edit into CodingMemory. After TEACH_MODE_MIN_EDITS (5)
 * consistent overrides for the same vendor+pattern, creates one controller-approval rule suggestion.
 */
export async function recordCodingDecision(
  input: RecordCodingInput,
): Promise<{ memory: ICodingMemory; ruleSuggestionProposalId?: string }> {
  await connectDB();
  if (!mongoose.isValidObjectId(input.accountId)) {
    throw new Error("CodingMemory requires a valid ObjectId accountId.");
  }
  const descHash = hashDescription(input.description);
  const exact = await upsertSingleMemory(input.tenantId, input.partnerKey, descHash, input);
  if (descHash !== "*") {
    await upsertSingleMemory(input.tenantId, input.partnerKey, "*", input);
  }

  let ruleSuggestionProposalId = exact.promotedRuleProposalId ? String(exact.promotedRuleProposalId) : undefined;
  if (exact.teachEditCount >= TEACH_MODE_MIN_EDITS && !exact.promotedRuleProposalId) {
    const label = exact.partnerLabel ?? exact.partnerKey;
    const acctDisplay = [exact.accountCode, exact.accountName].filter(Boolean).join(" ") || String(exact.accountId);
    const summary = `Teach rule candidate: code ${label} bills to ${acctDisplay}`;
    const proposal = await AiActionProposal.create({
      tenantId: input.tenantId,
      module: "finance",
      agentId: "ap-clerk",
      actionType: AI_ACTION_TYPE.SCHEDULE,
      params: {
        docType: "finance.posting_rule",
        docId: String(exact._id),
        action: "promote",
        fields: {
          codingMemoryId: String(exact._id),
          partnerKey: exact.partnerKey,
          accountId: String(exact.accountId),
          accountCode: exact.accountCode,
          accountName: exact.accountName,
        },
      },
      subject: { type: "finance.posting_rule", id: String(exact._id), label: summary },
      confidence: 0.96,
      preview: {
        summary,
        reason: `${exact.teachEditCount} consistent overrides recorded (Teach Mode threshold ${TEACH_MODE_MIN_EDITS})`,
        evidence: [
          { label: `Vendor pattern: ${label}` },
          { label: `Learned account: ${acctDisplay}` },
          { label: `Consistent corrections: ${exact.teachEditCount}` },
        ],
      },
      expiresAt: new Date(Date.now() + 14 * 86_400_000),
    });

    await AiAttentionItem.create({
      tenantId: input.tenantId,
      workflowId: "ap-clerk",
      kind: "proposal",
      module: "finance",
      severity: "info",
      priority: AI_ATTENTION_PRIORITY.MEDIUM,
      state: "open",
      status: AI_ATTENTION_STATUS.OPEN,
      what: summary,
      why: `Promote ${exact.teachEditCount} consistent UI corrections into a tenant posting rule`,
      subject: { type: "finance.posting_rule", id: String(exact._id), label: summary },
      proposalId: proposal._id,
      assignee: { role: "admin" },
      createdBy: { kind: "agent", id: "ap-clerk" },
      dedupeKey: `teach_rule:${exact._id}`,
    });

    exact.promotedRuleProposalId = proposal._id as mongoose.Types.ObjectId;
    await exact.save();
    ruleSuggestionProposalId = String(proposal._id);
  }

  return { memory: exact, ruleSuggestionProposalId };
}

/** Controller/admin promotes a Teach Mode CodingMemory candidate into an active tenant PostingRule. */
export async function promoteCodingMemoryToPostingRule(
  tenantId: string,
  codingMemoryId: string,
  actor: KernelActor,
) {
  if (!hasPermission(actor, "finance.rules.edit")) {
    throw new CodingMemoryError("FORBIDDEN", 403, "Only admins/controllers with finance.rules.edit can promote posting rules.");
  }
  await connectDB();
  const mem = await CodingMemory.findOne({ _id: codingMemoryId, tenantId });
  if (!mem) throw new Error(`CodingMemory not found: ${codingMemoryId}`);
  if (mem.promotedPostingRuleId) {
    const existing = await PostingRule.findById(mem.promotedPostingRuleId).lean();
    if (existing) return { codingMemory: mem.toObject(), postingRule: existing };
  }

  const latest = await PostingRule.findOne({ tenantId, eventType: "purchase.bill.posted" })
    .sort({ version: -1 })
    .select("version")
    .lean<{ version?: number } | null>();
  const nextVersion = (latest?.version ?? 0) + 1;

  const escapedKey = mem.partnerKey.replace(/^[^:]+:/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rule = await PostingRule.create({
    tenantId,
    eventType: "purchase.bill.posted",
    version: nextVersion,
    active: true,
    when: `vendorKey == "${escapedKey}"`,
    journal: "PUR",
    requiresApproval: false,
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: mem.accountCode ? { byCode: mem.accountCode } : { byRole: "default_expense" },
        amount: "amountUntaxedMinor",
        label: mem.accountName ?? "Learned vendor expense",
      },
      {
        side: "C",
        account: { byRole: "ap_control" },
        amount: "amountTotalMinor",
        label: "Trade Payables",
      },
    ],
  });

  mem.promotedPostingRuleId = rule._id as mongoose.Types.ObjectId;
  mem.autoApprovePattern = true;
  await mem.save();

  await CodingMemory.updateMany(
    { tenantId, partnerKey: mem.partnerKey, descriptionHash: "*", accountId: mem.accountId },
    { $set: { autoApprovePattern: true, promotedPostingRuleId: rule._id } },
  );

  return { codingMemory: mem.toObject(), postingRule: rule.toObject() };
}
