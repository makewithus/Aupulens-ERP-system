import type mongoose from "mongoose";
import Counter from "@/models/shared/Counter";
import DocumentPrefix from "@/models/sales/DocumentPrefix";
import { SALES_DOCUMENT_TYPE, DOCUMENT_PREFIX_KIND } from "@/lib/constants/statuses";
import { DEFAULT_PREFIX_BY_DOCUMENT_TYPE } from "@/lib/sales/documentPrefixes";
import { escapeRegex } from "@/lib/utils/regex";

// Caller must have already called connectDB().

export async function getDefaultPrefix(
  tenantId: string,
  documentType: string = SALES_DOCUMENT_TYPE.INVOICE,
): Promise<string> {
  const doc = await DocumentPrefix.findOne({
    tenantId,
    documentType,
    kind: DOCUMENT_PREFIX_KIND.PREFIX,
    isDefault: true,
  }).lean();
  if (doc) return (doc as any).value;
  // No DocumentPrefix row has been seeded for this tenant/documentType yet
  // (ensureDefaultPrefixes only runs when the Document Settings page is
  // visited) — fall back to the same per-document-type default it would
  // have seeded, instead of a generic "DOC-" that only ever matched INVOICE.
  return DEFAULT_PREFIX_BY_DOCUMENT_TYPE[documentType] || "DOC-";
}

/**
 * Atomically reserves the next sequence number for a (tenantId, prefix) pair.
 * Uses MongoDB's atomic findOneAndUpdate $inc — no read-then-write gap, so
 * concurrent requests for the same prefix never collide.
 */
export async function getNextSequence(
  tenantId: string,
  prefix: string,
  session: mongoose.ClientSession | null = null,
): Promise<number> {
  const key = `invoice:${prefix}`;
  const counter = await Counter.findOneAndUpdate(
    { tenantId, key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, ...(session ? { session } : {}) },
  );
  return counter!.seq;
}

/**
 * Atomically reserves the next number of any counter `key`, never below `floor + 1`. Seeding a new counter from the
 * existing count (C-12 POs, C-46 journals) keeps the current numbering; afterwards numbers are never reused.
 */
export async function getNextSequenceAtLeast(
  tenantId: string,
  key: string,
  floor: number,
  session: mongoose.ClientSession | null = null,
): Promise<number> {
  const counter = await Counter.findOneAndUpdate(
    { tenantId, key },
    [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ["$seq", 0] }, floor] }, 1] } } }],
    { upsert: true, new: true, ...(session ? { session } : {}) },
  );
  return counter!.seq;
}

/**
 * NUM-10 (Phase 2): next free document name `${prefix}${seq}` (zero-padded) for `field` on `model`, from an atomic
 * counter seeded from the highest number already used with that prefix in this tenant. Replaces `count + 1`, which
 * reused numbers after a delete (blocking creation where the name is unique) and collided under concurrency.
 * shortcut: the seed sorts names as strings, so it assumes numbers stay within `pad` digits; the skip loop still
 * guarantees a free name beyond that.
 */
export async function nextDocumentName(model: any, tenantId: string, field: string, prefix: string, pad: number): Promise<string> {
  const last: any = await model
    .findOne({ tenantId, [field]: { $regex: `^${escapeRegex(prefix)}\\d+$` } })
    .sort({ [field]: -1 })
    .select(field)
    .lean();
  const lastName = last ? String(field.split(".").reduce((v: any, k) => v?.[k], last) ?? "") : "";
  const floor = Number(lastName.slice(prefix.length)) || 0;
  let name: string;
  do {
    name = `${prefix}${String(await getNextSequenceAtLeast(tenantId, `name:${model.modelName}:${field}:${prefix}`, floor)).padStart(pad, "0")}`;
  } while (await model.exists({ tenantId, [field]: name }));
  return name;
}

export async function generateInvoiceNumber(
  tenantId: string,
  prefix?: string,
): Promise<{ number: string; prefix: string; seq: number }> {
  const resolvedPrefix = prefix && prefix.trim() ? prefix : await getDefaultPrefix(tenantId);
  const seq = await getNextSequence(tenantId, resolvedPrefix);
  const number = `${resolvedPrefix}${String(seq).padStart(4, "0")}`;
  return { number, prefix: resolvedPrefix, seq };
}
