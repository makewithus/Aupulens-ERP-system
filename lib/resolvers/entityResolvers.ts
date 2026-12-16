import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import ResolverAlias from "@/models/ai/ResolverAlias";
import { redactPii } from "@/lib/compliance/audit";
import type {
  CandidateOption,
  Resolution,
  SlotSpec,
} from "@/lib/commands/types";
import { resolveMoney } from "./money";
import { resolveDate } from "./date";

/**
 * PRD §70 / FTG §70 DAA-02: Deterministic 5-rung entity & value resolvers.
 * Ladder: 1. context -> 2. identifier -> 3. exact -> 4. alias -> 5. fuzzy (>=0.97 & >=0.15 margin).
 * Enforces GT-DA-02 ambiguity prompts ("Which Sharma?") and GT-DA-04 ACCOUNT_IS_GROUP refusal.
 */

const AUTO_FUZZY_MIN = 0.97;
const AUTO_FUZZY_MARGIN = 0.15;
const CANDIDATE_MIN_SCORE = 0.4;

const LEGAL_SUFFIX_RE = /\b(pvt\.?|private|ltd\.?|limited|llp|inc\.?|corp\.?)\b/gi;
const BANK_NOISE_RE = /\b(bank|account|a\/c|ac|current|savings|treasury|primary)\b/gi;
const ACCOUNT_NOISE_RE = /\b(account|a\/c|ac|ledger)\b/gi;

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function stripPattern(s: string, re: RegExp): string {
  return normalizeText(s.replace(re, " "));
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  const clean = s.replace(/\s+/g, "");
  if (clean.length < 2) {
    if (clean.length === 1) out.add(clean);
    return out;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

function diceScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  for (const x of ba) {
    if (bb.has(x)) overlap += 1;
  }
  return (2 * overlap) / (ba.size + bb.size);
}

function tokenSimilarity(queryNorm: string, targetNorm: string): number {
  if (!queryNorm || !targetNorm) return 0;
  if (queryNorm === targetNorm) return 1;
  const qTokens = queryNorm.split(" ").filter(Boolean);
  const tTokens = targetNorm.split(" ").filter(Boolean);
  const qInT = qTokens.filter((qt) => tTokens.some((tt) => tt === qt || tt.startsWith(qt))).length;
  const recall = qTokens.length > 0 ? qInT / qTokens.length : 0;
  const precision = tTokens.length > 0 ? qInT / tTokens.length : 0;
  const dice = diceScore(queryNorm, targetNorm);
  // Bounded strictly below AUTO_FUZZY_MIN (max ~0.89 for prefix subset unless exact match)
  const raw = 0.55 * dice + 0.30 * recall + 0.15 * precision;
  return Math.min(0.92, Number(raw.toFixed(4)));
}

function evaluateFuzzyLadder(
  slot: string,
  slotType: SlotSpec["type"],
  rawText: string,
  scoredCandidates: CandidateOption[],
): Resolution {
  const sorted = [...scoredCandidates]
    .filter((c) => c.score >= CANDIDATE_MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, 5);

  if (sorted.length === 0) {
    return {
      slot,
      type: slotType,
      status: "missing",
      rawText,
      errorCode: "ENTITY_NOT_FOUND",
      errorDetail: `No matching ${slotType.replace("_", " ")} found for "${rawText}".`,
    };
  }

  const top = sorted[0];
  const second = sorted[1];
  const margin = second ? top.score - second.score : 1;

  if (top.score >= AUTO_FUZZY_MIN && margin >= AUTO_FUZZY_MARGIN) {
    return {
      slot,
      type: slotType,
      status: "resolved",
      rawText,
      targetId: top.id,
      value: top.id,
      label: top.label,
      score: top.score,
      rung: "fuzzy",
    };
  }

  return {
    slot,
    type: slotType,
    status: "ambiguous",
    rawText,
    candidates: sorted,
    score: top.score,
    rung: "fuzzy",
  };
}

async function resolveFromAlias(
  tenantId: string,
  slotType: string,
  rawQuery: string,
): Promise<{ hit?: { targetId: string; targetLabel?: string }; ambiguousTargets?: string[] }> {
  const aliasNorm = normalizeText(rawQuery);
  if (!aliasNorm) return {};
  const rows = await ResolverAlias.find({
    tenantId,
    slotType,
    aliasNorm,
    disabledReason: { $ne: "ambiguous" },
  })
    .limit(5)
    .lean<Array<{ targetId: string; targetLabel?: string }>>();
  if (rows.length === 0) return {};
  const distinctIds = Array.from(new Set(rows.map((r) => String(r.targetId))));
  if (distinctIds.length === 1) {
    return { hit: { targetId: distinctIds[0], targetLabel: rows[0].targetLabel } };
  }
  // If two distinct targets exist on active alias rows, treat as ambiguous & disable auto-resolve
  await ResolverAlias.updateMany(
    { tenantId, slotType, aliasNorm },
    { $set: { disabledReason: "ambiguous" } },
  ).catch(() => {});
  return { ambiguousTargets: distinctIds };
}

/** Save a confirmed alias while guarding against two different targets claiming the same shorthand. */
export async function confirmResolverAlias(input: {
  tenantId: string;
  slotType: string;
  alias: string;
  targetId: string;
  targetLabel?: string;
  confirmedBy: string;
}): Promise<{ saved: boolean; ambiguousDisabled?: boolean }> {
  const aliasClean = redactPii(input.alias).trim();
  const aliasNorm = normalizeText(aliasClean);
  if (!aliasNorm || !input.targetId) return { saved: false };

  const existingOther = await ResolverAlias.find({
    tenantId: input.tenantId,
    slotType: input.slotType,
    aliasNorm,
    targetId: { $ne: String(input.targetId) },
  })
    .select("targetId")
    .lean();

  if (existingOther.length > 0) {
    await ResolverAlias.updateMany(
      { tenantId: input.tenantId, slotType: input.slotType, aliasNorm },
      { $set: { disabledReason: "ambiguous" } },
    );
    return { saved: false, ambiguousDisabled: true };
  }

  await ResolverAlias.findOneAndUpdate(
    {
      tenantId: input.tenantId,
      slotType: input.slotType,
      aliasNorm,
      targetId: String(input.targetId),
    },
    {
      $set: {
        alias: aliasClean,
        targetLabel: input.targetLabel,
        confirmedBy: input.confirmedBy,
        confirmedAt: new Date(),
      },
      $unset: { disabledReason: 1 },
    },
    { upsert: true, new: true },
  );
  return { saved: true };
}

/** A picked id counts only when it is one of the records this slot may hold (F35). */
function resolveChoice(
  slot: string,
  type: SlotSpec["type"],
  raw: string,
  targetId: string,
  allowed: Array<{ id: string; label: string }>,
): Resolution {
  const hit = allowed.find((c) => c.id === targetId);
  if (!hit) {
    return {
      slot,
      type,
      status: "invalid",
      rawText: raw || null,
      errorCode: "INVALID_CHOICE",
      errorDetail: `That choice is not a valid ${type.replace("_", " ")} for "${slot}".`,
    };
  }
  return { slot, type, status: "resolved", rawText: raw || hit.label, targetId: hit.id, value: hit.id, label: hit.label, score: 1, rung: "identifier" };
}

export async function resolveParty(
  tenantId: string,
  rawQuery: string | null | undefined,
  opts?: { slot?: string; partyRole?: string; screenContext?: Record<string, unknown>; targetId?: string },
): Promise<Resolution> {
  const slot = opts?.slot ?? "party";
  const raw = typeof rawQuery === "string" ? rawQuery.trim() : "";

  // Rung 1: Context pronoun or empty with active screen party
  const isContextPronoun = /^(?:them|this\s+party|same\s+(?:vendor|customer|party)|that\s+(?:vendor|customer))$/i.test(raw);
  if (!opts?.targetId && (!raw || isContextPronoun) && opts?.screenContext?.partyId && mongoose.isValidObjectId(String(opts.screenContext.partyId))) {
    const p = await Party.findOne({ _id: opts.screenContext.partyId, tenantId, mergedInto: { $exists: false } })
      .select("_id displayName legalName")
      .lean<{ _id: unknown; displayName?: string; legalName?: string } | null>();
    if (p) {
      return {
        slot,
        type: "party",
        status: "resolved",
        rawText: raw || String(p.displayName || p.legalName),
        targetId: String(p._id),
        value: String(p._id),
        label: String(p.displayName || p.legalName),
        score: 1,
        rung: "context",
      };
    }
  }

  if (!raw && !opts?.targetId) {
    return { slot, type: "party", status: "missing", rawText: null };
  }

  // Load tenant parties (merged filtered out) + optional role mapping
  const allParties = await Party.find({
    tenantId,
    $or: [{ mergedInto: { $exists: false } }, { mergedInto: null }],
  })
    .select("_id displayName legalName nameNorm gstins tags")
    .lean<Array<{ _id: unknown; displayName: string; legalName: string; nameNorm: string; gstins?: Array<{ gstin: string }>; tags?: string[] }>>();

  let candidateParties = allParties;
  if (opts?.partyRole && allParties.length > 0) {
    const partyIds = allParties.map((p) => p._id);
    const roles = await PartyRole.find({ tenantId, partyId: { $in: partyIds }, status: { $ne: "blocked" } })
      .select("partyId role")
      .lean<Array<{ partyId: unknown; role: string }>>();
    if (roles.length > 0) {
      const rolesByParty = new Map<string, Set<string>>();
      for (const r of roles) {
        const pid = String(r.partyId);
        const set = rolesByParty.get(pid) ?? new Set<string>();
        set.add(r.role);
        rolesByParty.set(pid, set);
      }
      candidateParties = allParties.filter((p) => {
        const set = rolesByParty.get(String(p._id));
        // If party has explicit role rows, enforce requested role; parties with 0 role rows stay eligible
        return !set || set.has(opts.partyRole!);
      });
    }
  }

  const labelOf = (p: { displayName?: string; legalName?: string }) => String(p.displayName || p.legalName || "Party");

  if (opts?.targetId) {
    return resolveChoice(slot, "party", raw, opts.targetId, candidateParties.map((p) => ({ id: String(p._id), label: labelOf(p) })));
  }

  // Rung 2: Identifier (GSTIN exact match)
  const upperRaw = raw.toUpperCase().replace(/\s+/g, "");
  if (/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(upperRaw)) {
    const gstHit = candidateParties.filter((p) => (p.gstins ?? []).some((g) => g.gstin?.toUpperCase() === upperRaw));
    if (gstHit.length === 1) {
      return {
        slot,
        type: "party",
        status: "resolved",
        rawText: raw,
        targetId: String(gstHit[0]._id),
        value: String(gstHit[0]._id),
        label: labelOf(gstHit[0]),
        score: 1,
        rung: "identifier",
      };
    }
  }

  // Rung 3: Exact (nameNorm or displayName / legalName exact normalized, or exact corporate-legal-suffix-stripped match)
  const normQuery = normalizeText(raw);
  const legalStrippedQuery = stripPattern(raw, LEGAL_SUFFIX_RE);
  const exactHits = candidateParties.filter((p) => {
    const nDisplay = normalizeText(p.displayName ?? "");
    const nLegal = normalizeText(p.legalName ?? "");
    const sDisplay = stripPattern(p.displayName ?? "", LEGAL_SUFFIX_RE);
    return (
      p.nameNorm === normQuery ||
      nDisplay === normQuery ||
      nLegal === normQuery ||
      (legalStrippedQuery.length >= 3 && sDisplay === legalStrippedQuery && nDisplay === legalStrippedQuery)
    );
  });

  if (exactHits.length === 1) {
    return {
      slot,
      type: "party",
      status: "resolved",
      rawText: raw,
      targetId: String(exactHits[0]._id),
      value: String(exactHits[0]._id),
      label: labelOf(exactHits[0]),
      score: 1,
      rung: "exact",
    };
  }
  if (exactHits.length > 1) {
    return {
      slot,
      type: "party",
      status: "ambiguous",
      rawText: raw,
      rung: "exact",
      candidates: exactHits.slice(0, 5).map((p) => ({ id: String(p._id), label: labelOf(p), score: 1 })),
    };
  }

  // Rung 4: Confirmed Tenant Alias (`resolver_aliases`)
  const aliasRes = await resolveFromAlias(tenantId, "party", raw);
  if (aliasRes.hit) {
    const p = candidateParties.find((x) => String(x._id) === aliasRes.hit!.targetId);
    if (p) {
      return {
        slot,
        type: "party",
        status: "resolved",
        rawText: raw,
        targetId: String(p._id),
        value: String(p._id),
        label: labelOf(p),
        score: 1,
        rung: "alias",
      };
    }
  }

  // Rung 5: Fuzzy (`>=0.97` top & `>=0.15` gap; otherwise ambiguous candidates e.g. GT-DA-02 "Which Sharma?")
  const scored: CandidateOption[] = candidateParties.map((p) => {
    const s1 = tokenSimilarity(normQuery, normalizeText(p.displayName ?? ""));
    const s2 = tokenSimilarity(normQuery, normalizeText(p.legalName ?? ""));
    return {
      id: String(p._id),
      label: labelOf(p),
      score: Math.max(s1, s2),
      meta: { gstin: p.gstins?.[0]?.gstin },
    };
  });

  return evaluateFuzzyLadder(slot, "party", raw, scored);
}

function isBankAccountDoc(a: Record<string, any>): boolean {
  return (
    a.accountClass === "bank" ||
    a.accountClass === "cash" ||
    a.controlRole === "BANK" ||
    a.account_type === "asset_cash"
  );
}

function isControlAccountDoc(a: Record<string, any>): boolean {
  return (
    ["AR", "AP", "TAX", "INVENTORY"].includes(String(a.controlRole ?? "")) ||
    ["trade_receivable", "trade_payable", "gst_input", "gst_output", "tds_payable", "tds_receivable", "inventory"].includes(
      String(a.accountClass ?? ""),
    )
  );
}

export async function resolveAccount(
  tenantId: string,
  rawQuery: string | null | undefined,
  opts?: {
    slot?: string;
    bankOnly?: boolean;
    disallowControl?: boolean;
    screenContext?: Record<string, unknown>;
    targetId?: string;
  },
): Promise<Resolution> {
  const slot = opts?.slot ?? (opts?.bankOnly ? "bank" : "account");
  const slotType = opts?.bankOnly ? "bank_account" : "account";
  const raw = typeof rawQuery === "string" ? rawQuery.trim() : "";

  const isAllowed = (a: Record<string, any>) =>
    (!opts?.bankOnly || isBankAccountDoc(a)) && (!opts?.disallowControl || !isControlAccountDoc(a));

  if (!raw && !opts?.targetId && opts?.screenContext?.accountId && mongoose.isValidObjectId(String(opts.screenContext.accountId))) {
    const ctxAcc = await Account.findOne({ _id: opts.screenContext.accountId, tenantId })
      .select("_id code accountCode name accountName accountClass isPosting controlRole account_type")
      .lean<Record<string, any> | null>();
    if (ctxAcc && isAllowed(ctxAcc)) {
      if (ctxAcc.isPosting === false || ctxAcc.accountClass === "group") {
        return {
          slot,
          type: slotType,
          status: "invalid",
          rawText: String(ctxAcc.accountName || ctxAcc.name),
          errorCode: "ACCOUNT_IS_GROUP",
          errorDetail: `Account "${ctxAcc.accountName || ctxAcc.name}" is a group header and cannot accept postings.`,
        };
      }
      return {
        slot,
        type: slotType,
        status: "resolved",
        rawText: String(ctxAcc.accountName || ctxAcc.name),
        targetId: String(ctxAcc._id),
        value: String(ctxAcc._id),
        label: String(ctxAcc.accountName || ctxAcc.name || ctxAcc.code),
        score: 1,
        rung: "context",
      };
    }
  }

  if (!raw && !opts?.targetId) {
    return { slot, type: slotType, status: "missing", rawText: null };
  }

  const allAccounts = await Account.find({
    tenantId,
    isActive: { $ne: false },
    status: { $ne: "archived" },
  })
    .select("_id code accountCode name accountName accountClass element controlRole account_type isPosting isSystemSeeded")
    .lean<Array<Record<string, any>>>();

  const labelOf = (a: Record<string, any>) => String(a.accountName || a.name || a.code || "Account");
  const normQuery = normalizeText(raw);

  if (opts?.targetId) {
    const choices = allAccounts.filter((a) => a.isPosting !== false && a.accountClass !== "group" && isAllowed(a));
    return resolveChoice(slot, slotType, raw, opts.targetId, choices.map((a) => ({ id: String(a._id), label: labelOf(a) })));
  }

  // Rung 2 & Exact Group Guard (GT-DA-04): Check direct code OR exact name against ALL accounts including headers!
  const directIdentifier = allAccounts.filter(
    (a) =>
      (a.code && normalizeText(String(a.code)) === normQuery) ||
      (a.accountCode && normalizeText(String(a.accountCode)) === normQuery),
  );
  if (directIdentifier.length === 1) {
    const a = directIdentifier[0];
    if (a.isPosting === false || a.accountClass === "group") {
      return {
        slot,
        type: slotType,
        status: "invalid",
        rawText: raw,
        errorCode: "ACCOUNT_IS_GROUP",
        errorDetail: `Account "${labelOf(a)}" (${a.code ?? ""}) is a group header and cannot accept postings.`,
      };
    }
    if (!isAllowed(a)) {
      return {
        slot,
        type: slotType,
        status: "invalid",
        rawText: raw,
        errorCode: "ACCOUNT_NOT_ALLOWED",
        errorDetail: `Account "${labelOf(a)}" (${a.code ?? ""}) cannot be used as the ${slotType.replace("_", " ")} here.`,
      };
    }
    return {
      slot,
      type: slotType,
      status: "resolved",
      rawText: raw,
      targetId: String(a._id),
      value: String(a._id),
      label: labelOf(a),
      score: 1,
      rung: "identifier",
    };
  }

  const exactAll = allAccounts.filter(
    (a) => normalizeText(String(a.accountName || "")) === normQuery || normalizeText(String(a.name || "")) === normQuery,
  );
  const groupHit = exactAll.find((a) => a.isPosting === false || a.accountClass === "group");
  if (groupHit && exactAll.length === 1) {
    return {
      slot,
      type: slotType,
      status: "invalid",
      rawText: raw,
      errorCode: "ACCOUNT_IS_GROUP",
      errorDetail: `Account "${labelOf(groupHit)}" is a group header and cannot accept postings.`,
    };
  }

  // Filter to posting-allowed non-group accounts (excluding system placeholders if real bank accounts exist)
  let postingAccounts = allAccounts.filter((a) => a.isPosting !== false && a.accountClass !== "group");
  if (opts?.bankOnly) {
    const realBanks = postingAccounts.filter((a) => isBankAccountDoc(a) && !a.isSystemSeeded);
    postingAccounts = realBanks.length > 0 ? realBanks : postingAccounts.filter(isBankAccountDoc);
  }
  if (opts?.disallowControl) {
    postingAccounts = postingAccounts.filter((a) => !isControlAccountDoc(a));
  }

  const exactPosting = postingAccounts.filter(
    (a) => normalizeText(String(a.accountName || "")) === normQuery || normalizeText(String(a.name || "")) === normQuery,
  );
  if (exactPosting.length === 1) {
    return {
      slot,
      type: slotType,
      status: "resolved",
      rawText: raw,
      targetId: String(exactPosting[0]._id),
      value: String(exactPosting[0]._id),
      label: labelOf(exactPosting[0]),
      score: 1,
      rung: "exact",
    };
  }

  // Unique bank/account stem match ("HDFC" -> "HDFC Bank" when only 1 HDFC bank exists)
  const noiseRe = opts?.bankOnly ? BANK_NOISE_RE : ACCOUNT_NOISE_RE;
  const stemQuery = stripPattern(raw, noiseRe);
  if (stemQuery.length >= 2) {
    const stemHits = postingAccounts.filter((a) => {
      const stemName = stripPattern(labelOf(a), noiseRe);
      if (!stemName) return false;
      if (stemName === stemQuery) return true;
      // For banks only (e.g. "HDFC" -> "HDFC Primary Treasury Account"), allow unique token-leading stem match
      if (opts?.bankOnly) {
        const tokens = stemName.split(" ");
        return tokens[0] === stemQuery;
      }
      return false;
    });
    if (stemHits.length === 1) {
      return {
        slot,
        type: slotType,
        status: "resolved",
        rawText: raw,
        targetId: String(stemHits[0]._id),
        value: String(stemHits[0]._id),
        label: labelOf(stemHits[0]),
        score: 0.98,
        rung: "exact",
      };
    }
    if (stemHits.length > 1) {
      return {
        slot,
        type: slotType,
        status: "ambiguous",
        rawText: raw,
        rung: "exact",
        candidates: stemHits.slice(0, 5).map((a) => ({ id: String(a._id), label: labelOf(a), score: 0.9 })),
      };
    }
  }

  // Rung 4: Confirmed Tenant Alias
  const aliasRes = await resolveFromAlias(tenantId, slotType, raw);
  if (aliasRes.hit) {
    const a = postingAccounts.find((x) => String(x._id) === aliasRes.hit!.targetId);
    if (a) {
      return {
        slot,
        type: slotType,
        status: "resolved",
        rawText: raw,
        targetId: String(a._id),
        value: String(a._id),
        label: labelOf(a),
        score: 1,
        rung: "alias",
      };
    }
  }

  // Rung 5: Fuzzy (`>=0.97` & `>=0.15` gap)
  const scored: CandidateOption[] = postingAccounts.map((a) => ({
    id: String(a._id),
    label: labelOf(a),
    score: tokenSimilarity(normQuery, normalizeText(labelOf(a))),
    meta: { code: a.code, accountClass: a.accountClass },
  }));

  return evaluateFuzzyLadder(slot, slotType, raw, scored);
}

/** Resolve all slots on a matched IntentFrame command into typed `Resolution` records. */
export async function resolveCommandSlots(input: {
  tenantId: string;
  slotSpecs: SlotSpec[];
  extractedSlots: Array<{ name: string; text: string | null; targetId?: string }>;
  screenContext?: Record<string, unknown>;
  now?: Date;
}): Promise<Record<string, Resolution>> {
  const byName = new Map(input.extractedSlots.map((s) => [s.name, s.text]));
  const targetByName = new Map(input.extractedSlots.map((s) => [s.name, s.targetId]));
  const out: Record<string, Resolution> = {};

  for (const spec of input.slotSpecs) {
    const raw = byName.get(spec.name) ?? spec.defaultText ?? null;

    if (spec.type === "money") {
      if (!raw) {
        out[spec.name] = { slot: spec.name, type: "money", status: "missing", rawText: null };
        continue;
      }
      const parsed = resolveMoney(raw);
      if ("amountMinor" in parsed) {
        out[spec.name] = {
          slot: spec.name,
          type: "money",
          status: "resolved",
          rawText: raw,
          value: parsed.amountMinor,
          label: `₹${(parsed.amountMinor / 100).toLocaleString("en-IN")}`,
          score: 1,
          rung: "exact",
        };
      } else {
        out[spec.name] = {
          slot: spec.name,
          type: "money",
          status: "invalid",
          rawText: raw,
          errorCode: parsed.errorCode,
          errorDetail: parsed.errorDetail,
        };
      }
      continue;
    }

    if (spec.type === "date" || spec.type === "period") {
      const resolved = resolveDate(raw ?? "today", input.now ?? new Date());
      if ("isoDate" in resolved) {
        out[spec.name] = {
          slot: spec.name,
          type: spec.type,
          status: "resolved",
          rawText: raw ?? "today",
          value: spec.type === "period" && resolved.period ? resolved.period : resolved.isoDate,
          label: spec.type === "period" && resolved.period ? resolved.period.label : resolved.isoDate,
          score: 1,
          rung: "exact",
        };
      } else {
        out[spec.name] = {
          slot: spec.name,
          type: spec.type,
          status: "invalid",
          rawText: raw,
          errorCode: resolved.errorCode,
          errorDetail: resolved.errorDetail,
        };
      }
      continue;
    }

    if (spec.type === "party") {
      out[spec.name] = await resolveParty(input.tenantId, raw, {
        slot: spec.name,
        partyRole: spec.filter?.partyRole,
        screenContext: input.screenContext,
        targetId: targetByName.get(spec.name),
      });
      continue;
    }

    if (spec.type === "bank_account" || spec.type === "account") {
      out[spec.name] = await resolveAccount(input.tenantId, raw, {
        slot: spec.name,
        bankOnly: spec.type === "bank_account" || spec.filter?.bankOnly,
        disallowControl: spec.filter?.disallowControl,
        screenContext: input.screenContext,
        targetId: targetByName.get(spec.name),
      });
      continue;
    }

    // text, tax_words, selector, quantity, etc.
    if (!raw || !raw.trim()) {
      out[spec.name] = { slot: spec.name, type: spec.type, status: "missing", rawText: null };
    } else {
      out[spec.name] = {
        slot: spec.name,
        type: spec.type,
        status: "resolved",
        rawText: raw.trim(),
        value: raw.trim(),
        label: raw.trim(),
        score: 1,
        rung: "exact",
      };
    }
  }

  return out;
}

