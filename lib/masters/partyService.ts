import crypto from "node:crypto";
import mongoose from "mongoose";
import AiActionProposal from "@/models/ai/AiActionProposal";
import Party, { type IParty, type IPartyAddress, type IPartyContact } from "@/models/shared/Party";
import PartyRole, { type IPartyRole, type PartyRoleKind, type PartyRoleStatus } from "@/models/shared/PartyRole";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import CrmAccount from "@/models/crm/Account";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Invoice from "@/models/finance/Invoice";
import { AI_ACTION_STATUS, AI_ACTION_TYPE } from "@/lib/constants/statuses";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { encrypt } from "@/lib/crypto";
import { lookupGstinCached } from "@/lib/country-packs/gsp";
import { validateGstin } from "@/lib/sales/gstinLookup";

/**
 * PLT-01 (CM03 pp. 4-5, 33, PT-1): Canonical Party Master CRUD, deterministic + fuzzy resolve(),
 * safe merge with `mergedInto`, encrypted/hashed PAN handling, and PM1/PM2 legacy backfill.
 */

const LEGAL_SUFFIX_RE = /\b(pvt|private|ltd|limited|llp|inc|incorporated|corp|corporation|co|company|and)\b/g;
const GENERIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "icloud.com",
  "rediffmail.com",
  "protonmail.com",
]);
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

let readyPromise: Promise<void> | null = null;
export async function ensureMastersReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = Promise.all([
      Party.init().catch(() => {}),
      PartyRole.init().catch(() => {}),
      AiActionProposal.init().catch(() => {}),
    ])
      .then(() => undefined)
      .catch((err) => {
        readyPromise = null;
        throw err;
      });
  }
  return readyPromise;
}

export class PartyError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PartyError";
  }
}

export function normalizePartyName(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[&.,/\\()\-]+/g, " ")
    .replace(LEGAL_SUFFIX_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenJaccard(normA: string, normB: string): number {
  const ta = new Set(normA.split(" ").filter(Boolean));
  const tb = new Set(normB.split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = new Set([...ta, ...tb]).size;
  return union === 0 ? 0 : inter / union;
}

function normalizePhone(phone?: string): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits.length >= 7 ? digits : null;
}

function extractEmailDomain(email?: string): string | null {
  if (!email) return null;
  const parts = email.trim().toLowerCase().split("@");
  return parts.length === 2 && parts[1] ? parts[1] : null;
}

export function normalizePan(pan?: string | null): string | null {
  if (!pan) return null;
  const clean = pan.trim().toUpperCase();
  if (!clean) return null;
  if (!PAN_RE.test(clean)) {
    throw new PartyError("INVALID_PAN", 422, `Invalid PAN "${pan}" (expected 10-character format AAAAA9999A).`);
  }
  return clean;
}

export function maskPan(pan?: string | null): string | undefined {
  if (!pan) return undefined;
  const clean = pan.trim().toUpperCase();
  if (clean.length !== 10) return undefined;
  return `${clean.slice(0, 2)}*****${clean.slice(7)}`;
}

export function hashPan(tenantId: string, pan: string): string {
  return crypto.createHash("sha256").update(`${tenantId}:${pan.toUpperCase()}`).digest("hex");
}

export function encryptPan(pan: string): string {
  if (process.env.ENCRYPTION_KEY) {
    return encrypt(pan);
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("ENCRYPTION_KEY must be set in production to encrypt party PAN values.");
  }
  const devKey = crypto.createHash("sha256").update(process.env.AUTH_SECRET || "aupulens-dev-pan-key").digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", devKey, iv);
  const encrypted = Buffer.concat([cipher.update(pan, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
}

async function followMergedChain(
  tenantId: string,
  party: Record<string, any> | null,
  session?: mongoose.ClientSession | null,
): Promise<Record<string, any> | null> {
  let current = party;
  const seen = new Set<string>();
  while (current?.mergedInto) {
    const nextId = String(current.mergedInto);
    if (seen.has(nextId)) break;
    seen.add(nextId);
    current = await Party.findOne({ _id: nextId, tenantId }).session(session ?? null).lean<Record<string, any>>();
  }
  return current;
}

export interface ResolvePartyInput {
  tenantId: string;
  gstin?: string;
  pan?: string;
  name: string;
  email?: string;
  phone?: string;
  actorUserId?: string;
}

export interface PartyMatchCandidate {
  partyId: string;
  legalName: string;
  displayName: string;
  confidence: number;
  matchedOn: string[];
}

export interface ResolvePartyResult {
  action: "link" | "proposal" | "create";
  confidence: number;
  match: PartyMatchCandidate | null;
  candidates: PartyMatchCandidate[];
  proposalId?: string;
  normalized: {
    gstin?: string;
    stateCode?: string;
    panMasked?: string;
    panHash?: string;
    nameNorm: string;
  };
}

export async function resolveParty(
  input: ResolvePartyInput,
  opts: { createProposal?: boolean; session?: mongoose.ClientSession | null } = {},
): Promise<ResolvePartyResult> {
  const { tenantId, name, email, phone } = input;
  if (!tenantId || !name?.trim()) {
    throw new PartyError("VALIDATION_ERROR", 422, "tenantId and name are required to resolve a party.");
  }

  let cleanGstin: string | undefined;
  let stateCode: string | undefined;
  if (input.gstin?.trim()) {
    const check = validateGstin(input.gstin);
    if (!check.ok) {
      throw new PartyError("INVALID_GSTIN", 422, check.error || "Invalid GSTIN");
    }
    cleanGstin = check.gstin;
    stateCode = cleanGstin.slice(0, 2);
  }

  const explicitPan = normalizePan(input.pan);
  const derivedPan = cleanGstin ? cleanGstin.slice(2, 12) : undefined;
  if (explicitPan && derivedPan && explicitPan !== derivedPan) {
    throw new PartyError("PAN_GSTIN_MISMATCH", 422, "Provided PAN does not match the PAN segment embedded in GSTIN.");
  }
  const effectivePan = explicitPan ?? derivedPan;
  const pHash = effectivePan ? hashPan(tenantId, effectivePan) : undefined;
  const nameNorm = normalizePartyName(name);
  const normalized = {
    ...(cleanGstin ? { gstin: cleanGstin, stateCode } : {}),
    ...(effectivePan ? { panMasked: maskPan(effectivePan), panHash: pHash } : {}),
    nameNorm,
  };

  // 1. Exact GSTIN match -> confidence 1.0, auto-link without proposal
  if (cleanGstin) {
    const byGstin = await Party.findOne({ tenantId, "gstins.gstin": cleanGstin })
      .session(opts.session ?? null)
      .lean<Record<string, any>>();
    const survivor = await followMergedChain(tenantId, byGstin, opts.session);
    if (survivor) {
      const candidate: PartyMatchCandidate = {
        partyId: String(survivor._id),
        legalName: survivor.legalName,
        displayName: survivor.displayName,
        confidence: 1.0,
        matchedOn: ["gstin"],
      };
      return { action: "link", confidence: 1.0, match: candidate, candidates: [candidate], normalized };
    }
  }

  // 2. Exact PAN match -> confidence 0.98, auto-link (same legal entity, even across state GSTINs)
  if (pHash) {
    const byPan = await Party.findOne({ tenantId, panHash: pHash })
      .session(opts.session ?? null)
      .lean<Record<string, any>>();
    const survivor = await followMergedChain(tenantId, byPan, opts.session);
    if (survivor) {
      const candidate: PartyMatchCandidate = {
        partyId: String(survivor._id),
        legalName: survivor.legalName,
        displayName: survivor.displayName,
        confidence: 0.98,
        matchedOn: ["pan"],
      };
      return { action: "link", confidence: 0.98, match: candidate, candidates: [candidate], normalized };
    }
  }

  // 3. Name + email domain + phone similarity across unmerged tenant parties
  const activeParties = await Party.find(
    { tenantId, mergedInto: { $exists: false } },
    "legalName displayName nameNorm gstins panHash emailPrimary phonePrimary",
  )
    .session(opts.session ?? null)
    .limit(500)
    .lean<Array<Record<string, any>>>();

  const inEmail = email?.trim().toLowerCase() || null;
  const inDomain = extractEmailDomain(inEmail ?? undefined);
  const inPhone = normalizePhone(phone);

  const candidates: PartyMatchCandidate[] = [];
  for (const row of activeParties) {
    // Disjoint PANs never merge automatically or score high.
    if (pHash && row.panHash && row.panHash !== pHash) continue;

    const scoreLegal = tokenJaccard(nameNorm, row.nameNorm || normalizePartyName(row.legalName));
    const scoreDisplay = row.displayName
      ? tokenJaccard(nameNorm, normalizePartyName(row.displayName))
      : 0;
    const nScore = Math.max(scoreLegal, scoreDisplay);

    const matchedOn: string[] = [];
    if (nScore >= 0.5) matchedOn.push("name");

    const rowEmail = row.emailPrimary ? String(row.emailPrimary).toLowerCase() : null;
    const exactEmail = Boolean(inEmail && rowEmail && inEmail === rowEmail);
    const rowDomain = extractEmailDomain(rowEmail ?? undefined);
    const sameCorpDomain = Boolean(
      !exactEmail && inDomain && rowDomain && !GENERIC_EMAIL_DOMAINS.has(inDomain) && inDomain === rowDomain,
    );
    const samePhone = Boolean(inPhone && normalizePhone(row.phonePrimary) === inPhone);

    if (exactEmail) matchedOn.push("email");
    else if (sameCorpDomain) matchedOn.push("email_domain");
    if (samePhone) matchedOn.push("phone");

    let score = 0;
    if (nScore >= 0.85 && (exactEmail || samePhone)) {
      score = Math.min(0.99, 0.7 + nScore * 0.15 + (exactEmail ? 0.12 : 0) + (samePhone ? 0.12 : 0));
    } else if (nScore > 0) {
      // Name similarity alone tops out at 0.85 so human review is triggered unless strong contact/ID matches corroborate.
      score = Math.min(
        0.95,
        nScore * 0.85 + (exactEmail ? 0.18 : sameCorpDomain ? 0.1 : 0) + (samePhone ? 0.14 : 0),
      );
    }
    score = Math.round(score * 100) / 100;

    if (score >= 0.7) {
      candidates.push({
        partyId: String(row._id),
        legalName: row.legalName,
        displayName: row.displayName,
        confidence: score,
        matchedOn,
      });
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence);
  const top = candidates[0] ?? null;

  if (top && top.confidence > 0.95) {
    return { action: "link", confidence: top.confidence, match: top, candidates, normalized };
  }

  if (top && top.confidence >= 0.7) {
    let proposalId: string | undefined;
    if (opts.createProposal !== false) {
      const userObjId =
        input.actorUserId && mongoose.Types.ObjectId.isValid(input.actorUserId)
          ? new mongoose.Types.ObjectId(input.actorUserId)
          : new mongoose.Types.ObjectId();

      const [proposal] = await AiActionProposal.create(
        [
          {
            tenantId,
            userId: userObjId,
            module: "masters",
            actionType: AI_ACTION_TYPE.FIX_DATA,
            params: {
              kind: "party_dedupe_candidate",
              incoming: {
                name,
                ...(cleanGstin ? { gstin: cleanGstin } : {}),
                ...(email ? { email } : {}),
                ...(phone ? { phone } : {}),
              },
              candidatePartyId: top.partyId,
            },
            preview: {
              confidence: top.confidence,
              matchedOn: top.matchedOn,
              candidateName: top.legalName,
              incomingName: name,
            },
            status: AI_ACTION_STATUS.PROPOSED,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        ],
        { session: opts.session ?? undefined },
      );
      proposalId = String(proposal._id);
    }

    return {
      action: "proposal",
      confidence: top.confidence,
      match: top,
      candidates,
      ...(proposalId ? { proposalId } : {}),
      normalized,
    };
  }

  return { action: "create", confidence: top?.confidence ?? 0, match: null, candidates, normalized };
}

export interface CreateOrResolvePartyInput {
  tenantId: string;
  kind?: "company" | "individual";
  legalName: string;
  displayName?: string;
  gstin?: string;
  pan?: string;
  msme?: { udyam: string; category: "micro" | "small" | "medium" };
  email?: string;
  phone?: string;
  addresses?: IPartyAddress[];
  contacts?: IPartyContact[];
  role: PartyRoleKind;
  roleStatus?: PartyRoleStatus;
  terms?: IPartyRole["terms"];
  tax?: IPartyRole["tax"];
  accounts?: IPartyRole["accounts"];
  tags?: string[];
  source?: { module: string; legacyId?: string };
  actorUserId?: string;
  enrichFromGsp?: boolean;
  createProposalOnFuzzy?: boolean;
}

export async function upsertPartyWithRole(input: CreateOrResolvePartyInput) {
  await ensureMastersReady();

  // Optionally enrich GSTIN profile before starting the DB transaction (uses 24h GSP cache).
  let gspProfile: Awaited<ReturnType<typeof lookupGstinCached>>["profile"] | null = null;
  let gstinVerified = false; // only a live GST answer verifies; offline checks and sandbox answers don't
  if (input.gstin?.trim() && input.enrichFromGsp !== false) {
    try {
      const res = await lookupGstinCached(input.tenantId, input.gstin);
      gspProfile = res.profile;
      gstinVerified = res.live === true;
    } catch (err) {
      if (err instanceof PartyError) throw err;
      // Preserve explicit validation error from validateGstin/GspValidationError
      if ((err as any)?.code === "GSTIN_INVALID") {
        throw new PartyError("INVALID_GSTIN", 422, (err as Error).message);
      }
    }
  }

  let outParty: Record<string, any> | null = null;
  let outRole: Record<string, any> | null = null;
  let outResolution: ResolvePartyResult | null = null;

  await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;

    const resolution = await resolveParty(
      {
        tenantId: input.tenantId,
        gstin: input.gstin,
        pan: input.pan,
        name: input.legalName,
        email: input.email,
        phone: input.phone,
        actorUserId: input.actorUserId,
      },
      { createProposal: input.createProposalOnFuzzy ?? true, session },
    );
    outResolution = resolution;

    let partyDoc: Record<string, any> | null = null;

    if (resolution.action === "link" && resolution.match) {
      partyDoc = await Party.findOne({ _id: resolution.match.partyId, tenantId: input.tenantId })
        .session(session)
        .lean<Record<string, any>>();

      // If linking via PAN and a new state GSTIN is provided, attach it idempotently.
      if (partyDoc && resolution.normalized.gstin) {
        const hasGstin = (partyDoc.gstins ?? []).some((g: any) => g.gstin === resolution.normalized.gstin);
        if (!hasGstin) {
          partyDoc = await Party.findOneAndUpdate(
            { _id: partyDoc._id, tenantId: input.tenantId },
            {
              $push: {
                gstins: {
                  gstin: resolution.normalized.gstin,
                  stateCode: resolution.normalized.stateCode,
                  status: gspProfile?.status === "cancelled" ? "cancelled" : "active",
                  ...(gstinVerified ? { verifiedAt: new Date() } : {}),
                },
              },
              $inc: { version: 1 },
            },
            { new: true, session },
          ).lean<Record<string, any>>();
        }
      }
    } else {
      const explicitPan = normalizePan(input.pan) ?? (resolution.normalized.gstin ? resolution.normalized.gstin.slice(2, 12) : undefined);
      const effectiveKind = input.kind ?? (gspProfile?.isCompany ? "company" : explicitPan?.[3] === "C" ? "company" : "individual");
      const gstins = resolution.normalized.gstin
        ? [
            {
              gstin: resolution.normalized.gstin,
              stateCode: resolution.normalized.stateCode!,
              status: (gspProfile?.status === "cancelled" ? "cancelled" : "active") as "active" | "cancelled",
              ...(gstinVerified ? { verifiedAt: new Date() } : {}),
            },
          ]
        : [];

      const createdArr = await Party.create(
        [
          {
            tenantId: input.tenantId,
            kind: effectiveKind,
            legalName: input.legalName.trim(),
            displayName: (input.displayName ?? input.legalName).trim(),
            nameNorm: resolution.normalized.nameNorm,
            gstins,
            ...(explicitPan
              ? {
                  panEncrypted: encryptPan(explicitPan),
                  panHash: hashPan(input.tenantId, explicitPan),
                  panMasked: maskPan(explicitPan),
                }
              : {}),
            ...(input.msme ? { msme: input.msme } : {}),
            ...(input.email ? { emailPrimary: input.email.trim().toLowerCase() } : {}),
            ...(input.phone ? { phonePrimary: input.phone.trim() } : {}),
            addresses: input.addresses ?? [],
            contacts: input.contacts ?? [],
            tags: input.tags ?? [],
            source: input.source ?? { module: "masters" },
          },
        ],
        { session: session ?? undefined },
      );
      partyDoc = createdArr[0].toObject ? createdArr[0].toObject() : createdArr[0];
    }

    if (!partyDoc) {
      throw new PartyError("PARTY_NOT_FOUND", 404, "Resolved party could not be loaded.");
    }

    const roleUpdate: Record<string, unknown> = {
      $setOnInsert: {
        tenantId: input.tenantId,
        partyId: partyDoc._id,
        role: input.role,
        status: input.roleStatus ?? "active",
        ...(input.terms ? { terms: input.terms } : {}),
        ...(input.tax ? { tax: input.tax } : {}),
        ...(input.accounts ? { accounts: input.accounts } : {}),
        ...(input.source ? { source: input.source } : {}),
      },
    };
    const roleDoc = await PartyRole.findOneAndUpdate(
      { tenantId: input.tenantId, partyId: partyDoc._id, role: input.role },
      roleUpdate,
      { upsert: true, new: true, session },
    ).lean<Record<string, any>>();

    outParty = partyDoc;
    outRole = roleDoc;
  });

  return {
    party: sanitizeParty(outParty!),
    role: outRole!,
    resolution: outResolution!,
  };
}

/**
 * The editable party fields (PATCH /api/v2/masters/parties/:id and approved `update_master`
 * proposals, PLT-10). `partyId` must already be the resolved survivor (mergedInto followed).
 */
export async function updatePartyFields(tenantId: string, partyId: unknown, body: Record<string, any>) {
  const $set: Record<string, unknown> = {};
  if (typeof body.legalName === "string" && body.legalName.trim()) {
    $set.legalName = body.legalName.trim();
    $set.nameNorm = normalizePartyName(body.legalName);
  }
  if (typeof body.displayName === "string" && body.displayName.trim()) {
    $set.displayName = body.displayName.trim();
  }
  if (typeof body.email === "string") $set.emailPrimary = body.email.trim().toLowerCase();
  if (typeof body.phone === "string") $set.phonePrimary = body.phone.trim();
  if (Array.isArray(body.tags)) $set.tags = body.tags.map(String);
  if (body.msme !== undefined) $set.msme = body.msme;

  return Party.findOneAndUpdate(
    { _id: partyId, tenantId },
    { ...(Object.keys($set).length ? { $set } : {}), $inc: { version: 1 } },
    { new: true, runValidators: true },
  ).lean();
}

export function sanitizeParty<T extends Record<string, any>>(doc: T): Omit<T, "panEncrypted" | "panHash"> {
  if (!doc || typeof doc !== "object") return doc;
  const { panEncrypted: _e, panHash: _h, ...safe } = doc;
  return safe as Omit<T, "panEncrypted" | "panHash">;
}

export async function mergeParties(input: {
  tenantId: string;
  survivorId: string;
  duplicateId: string;
}): Promise<{ survivor: ReturnType<typeof sanitizeParty>; duplicate: ReturnType<typeof sanitizeParty> }> {
  const { tenantId, survivorId, duplicateId } = input;
  if (survivorId === duplicateId) {
    throw new PartyError("INVALID_MERGE", 422, "Cannot merge a party into itself.");
  }
  await ensureMastersReady();

  let finalSurvivor: Record<string, any> | null = null;
  let finalDuplicate: Record<string, any> | null = null;

  await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;

    const survivor = await Party.findOne({ _id: survivorId, tenantId }).session(session).lean<Record<string, any>>();
    const duplicate = await Party.findOne({ _id: duplicateId, tenantId }).session(session).lean<Record<string, any>>();
    if (!survivor || !duplicate) {
      throw new PartyError("PARTY_NOT_FOUND", 404, "Survivor or duplicate party not found.");
    }
    if (survivor.mergedInto) {
      throw new PartyError("INVALID_MERGE", 409, "Survivor party has itself been merged; target root survivor instead.");
    }
    if (duplicate.mergedInto) {
      throw new PartyError("ALREADY_MERGED", 409, "Duplicate party is already merged.");
    }

    // Re-home roles cleanly without violating unique (tenantId, partyId, role).
    const dupRoles = await PartyRole.find({ tenantId, partyId: duplicate._id }).session(session).lean<IPartyRole[]>();
    for (const r of dupRoles) {
      const existsOnSurvivor = await PartyRole.findOne({
        tenantId,
        partyId: survivor._id,
        role: r.role,
      })
        .session(session)
        .lean();

      if (existsOnSurvivor) {
        await PartyRole.deleteOne({ _id: r._id, tenantId }).session(session);
      } else {
        await PartyRole.updateOne({ _id: r._id, tenantId }, { $set: { partyId: survivor._id } }).session(session);
      }
    }

    const existingGstins = new Set((survivor.gstins ?? []).map((g: any) => g.gstin));
    const newGstins = (duplicate.gstins ?? []).filter((g: any) => !existingGstins.has(g.gstin));
    const mergedTags = [...new Set([...(survivor.tags ?? []), ...(duplicate.tags ?? [])])];

    // Remove conflicting PAN/GSTIN values from duplicate before copying onto survivor so unique sparse indexes hold.
    finalDuplicate = await Party.findOneAndUpdate(
      { _id: duplicate._id, tenantId },
      {
        $set: {
          mergedInto: survivor._id,
          gstins: [],
        },
        $unset: { panHash: "", panEncrypted: "" },
        $inc: { version: 1 },
      },
      { new: true, session },
    ).lean<Record<string, any>>();

    const survivorSet: Record<string, unknown> = { tags: mergedTags };
    if (!survivor.panHash && duplicate.panHash) {
      survivorSet.panHash = duplicate.panHash;
      survivorSet.panEncrypted = duplicate.panEncrypted;
      survivorSet.panMasked = duplicate.panMasked;
    }
    if (!survivor.emailPrimary && duplicate.emailPrimary) survivorSet.emailPrimary = duplicate.emailPrimary;
    if (!survivor.phonePrimary && duplicate.phonePrimary) survivorSet.phonePrimary = duplicate.phonePrimary;

    finalSurvivor = await Party.findOneAndUpdate(
      { _id: survivor._id, tenantId },
      {
        $set: survivorSet,
        ...(newGstins.length > 0 ? { $push: { gstins: { $each: newGstins } } } : {}),
        $addToSet: {
          "legacyRefs.customerIds": { $each: duplicate.legacyRefs?.customerIds ?? [] },
          "legacyRefs.vendorIds": { $each: duplicate.legacyRefs?.vendorIds ?? [] },
          "legacyRefs.crmAccountIds": { $each: duplicate.legacyRefs?.crmAccountIds ?? [] },
          "legacyRefs.employeeIds": { $each: duplicate.legacyRefs?.employeeIds ?? [] },
        },
        $inc: { version: 1 },
      },
      { new: true, session },
    ).lean<Record<string, any>>();
  });

  return {
    survivor: sanitizeParty(finalSurvivor!),
    duplicate: sanitizeParty(finalDuplicate!),
  };
}

/**
 * PM1 + PM2 backfill helper (CM03 p. 32): dry run by default; backfills Sales customers, Admin vendors,
 * and CRM accounts into `parties` + `party_roles`, adding `vendor` to any party referenced on a PO or bill.
 */
export async function backfillLegacyParties(tenantId: string, opts: { apply?: boolean } = {}) {
  await ensureMastersReady();
  const customers = await Customer.find({ tenantId }).lean<Array<Record<string, any>>>();
  const adminVendors = await Vendor.find({ tenantId }).lean<Array<Record<string, any>>>();
  const crmAccounts = await CrmAccount.find({ tenantId }).lean<Array<Record<string, any>>>();

  const poPartnerIds = new Set(
    (await PurchaseOrder.distinct("partnerId", { tenantId })).map((id) => String(id)),
  );
  const billPartnerIds = new Set(
    (await Invoice.distinct("partnerId", { tenantId, moveType: "in_invoice" })).map((id) => String(id)),
  );

  const summary = {
    apply: Boolean(opts.apply),
    customersScanned: customers.length,
    vendorsScanned: adminVendors.length,
    crmAccountsScanned: crmAccounts.length,
    partiesCreatedOrLinked: 0,
    vendorRolesAdded: 0,
    proposalsRaised: 0,
  };

  if (!opts.apply) return summary;

  for (const c of customers) {
    const name = c.header?.name || c.header?.displayName || "Unnamed Customer";
    const isVendorType = c.header?.customerType === "vendor" || poPartnerIds.has(String(c._id)) || billPartnerIds.has(String(c._id));
    const role: PartyRoleKind = isVendorType ? "vendor" : "customer";
    const res = await upsertPartyWithRole({
      tenantId,
      kind: c.header?.is_company ? "company" : "individual",
      legalName: name,
      displayName: c.header?.displayName || name,
      gstin: c.gstin || undefined,
      pan: c.pan || undefined,
      email: c.contact_details?.email || undefined,
      phone: c.contact_details?.phone || c.contact_details?.mobile || undefined,
      role,
      source: { module: "sales", legacyId: String(c._id) },
      enrichFromGsp: false,
    });
    await Party.updateOne(
      { _id: res.party._id, tenantId },
      { $addToSet: { "legacyRefs.customerIds": String(c._id) } },
    );
    summary.partiesCreatedOrLinked += 1;
    if (res.resolution.proposalId) summary.proposalsRaised += 1;
    if (isVendorType) {
      await PartyRole.updateOne(
        { tenantId, partyId: res.party._id, role: "vendor" },
        { $setOnInsert: { tenantId, partyId: res.party._id, role: "vendor", status: "active" } },
        { upsert: true },
      );
      summary.vendorRolesAdded += 1;
    }
  }

  for (const v of adminVendors) {
    const res = await upsertPartyWithRole({
      tenantId,
      kind: "company",
      legalName: v.name,
      email: v.contactEmail || undefined,
      phone: v.phone || undefined,
      role: "vendor",
      source: { module: "admin_vendor", legacyId: String(v._id) },
      enrichFromGsp: false,
    });
    await Party.updateOne(
      { _id: res.party._id, tenantId },
      { $addToSet: { "legacyRefs.vendorIds": String(v._id) } },
    );
    summary.partiesCreatedOrLinked += 1;
    summary.vendorRolesAdded += 1;
    if (res.resolution.proposalId) summary.proposalsRaised += 1;
  }

  for (const a of crmAccounts) {
    const role: PartyRoleKind = a.type === "Vendor" ? "vendor" : a.type === "Customer" ? "customer" : "lead";
    const res = await upsertPartyWithRole({
      tenantId,
      kind: "company",
      legalName: a.company_name,
      gstin: a.tax_id && a.tax_id.length === 15 ? a.tax_id : undefined,
      pan: a.tax_id && a.tax_id.length === 10 ? a.tax_id : undefined,
      role,
      source: { module: "crm", legacyId: String(a._id) },
      enrichFromGsp: false,
    });
    await Party.updateOne(
      { _id: res.party._id, tenantId },
      { $addToSet: { "legacyRefs.crmAccountIds": String(a._id) } },
    );
    summary.partiesCreatedOrLinked += 1;
    if (res.resolution.proposalId) summary.proposalsRaised += 1;
  }

  return summary;
}

