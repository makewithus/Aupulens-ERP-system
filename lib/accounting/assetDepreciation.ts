/**
 * §61.14 COR-09 / COR-14: what the ledger already holds for one fixed asset. Depreciation is tied to the asset's id
 * (`source.docId`), never its name, so two assets with one name stay apart and a reversed entry stops counting.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Asset, { type IAsset } from "@/models/finance/Asset";
import AiSchedule from "@/models/ai/AiSchedule";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { escapeRegex } from "@/lib/utils/regex";
import { BUSINESS_TIMEZONE, businessDate, toDateEndInTimeZone } from "@/lib/accounting/reportDate";

export const ASSET_DEPRECIATION_EVENT = "asset.depreciation";

export const depreciationSource = (asset: { _id: unknown; name: string }) =>
  ({ eventType: ASSET_DEPRECIATION_EVENT, module: "finance", docId: String(asset._id), docNumber: asset.name });

/**
 * Unique per asset, month and attempt: two postings at once build the same name, so the second hits the unique index.
 * Take it before reading the history: an entry posted in between is then either in the history or holds this name.
 */
export async function depreciationEntryName(tenantId: string, asset: { _id: unknown; name: string }, date: Date) {
  const baseName = `DEP/${asset.name}/${businessDate(date).slice(0, 7)}/${String(asset._id).slice(-6)}`;
  const attempts = await JournalEntry.countDocuments({ tenantId, "header.name": { $regex: new RegExp(`^${escapeRegex(baseName)}(?:/|$)`) } });
  return attempts ? `${baseName}/${attempts + 1}` : baseName;
}

type AssetFacts = Pick<IAsset, "name" | "originalValue" | "openingAccumulatedDepreciation" | "accounts"> & { _id: unknown };

export interface AssetDepreciationHistory {
  /** Opening plus every posted, unreversed depreciation entry, whatever the method (rupees). */
  accumulated: number;
  /** Business months (YYYY-MM) that already hold an entry, posted or waiting as a linked draft. */
  months: Set<string>;
}

export async function assetDepreciationHistory(tenantId: string, asset: AssetFacts): Promise<AssetDepreciationHistory> {
  const id = String(asset._id);
  const [schedules, sameName] = await Promise.all([
    AiSchedule.find({ tenantId, "sourceRef.model": "Asset", "sourceRef.id": id }).select("periods.journalEntryId").lean(),
    Asset.countDocuments({ tenantId, name: asset.name }),
  ]);
  const linked = schedules.flatMap((s) => (s.periods ?? []).map((p) => p.journalEntryId).filter(Boolean));
  const entries = await JournalEntry.find({
    tenantId,
    status: { $in: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.DRAFT] },
    isReversed: { $ne: true },
    reversedEntryId: null,
    $or: [
      { "source.docId": id, "source.eventType": ASSET_DEPRECIATION_EVENT },
      ...(linked.length ? [{ _id: { $in: linked } }] : []),
      // shortcut: entries posted before the id was stored carry only the name; two assets with one name can't be told apart, so they are left out.
      ...(sameName === 1 ? [{ origin: "depreciation", "header.ref": asset.name, "source.docId": { $exists: false } }] : []),
    ],
  }).select("status header.date lineIds.debit").lean();

  let accumulated = Number(asset.openingAccumulatedDepreciation) || 0;
  const months = new Set<string>();
  for (const e of entries) {
    months.add(businessDate(e.header.date).slice(0, 7));
    if (e.status === DOCUMENT_STATUS.POSTED) accumulated += (e.lineIds ?? []).reduce((s, l) => s + (Number(l.debit) || 0), 0);
  }
  return { accumulated: Math.round(accumulated * 100) / 100, months };
}

/** Cost standing on the asset's account at the end of that day. Depreciation credited straight to the account (old AI-10 schedules) is not a loss of cost. */
async function bookedCost(tenantId: string, accounts: IAsset["accounts"], asOf: Date): Promise<number> {
  const assetAccountId = new mongoose.Types.ObjectId(String(accounts.assetAccountId));
  const [row] = await JournalEntry.aggregate<{ net: number }>([
    { $match: {
      tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": assetAccountId,
      "header.date": { $lte: toDateEndInTimeZone(new Date(`${businessDate(asOf)}T00:00:00.000Z`), BUSINESS_TIMEZONE) },
      lineIds: { $not: { $elemMatch: { accountId: new mongoose.Types.ObjectId(String(accounts.depreciationAccountId)), debit: { $gt: 0 } } } },
    } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": assetAccountId } },
    { $group: { _id: null, net: { $sum: { $subtract: ["$lineIds.debit", "$lineIds.credit"] } } } },
  ]);
  return Math.round((row?.net ?? 0) * 100) / 100;
}

export interface DepreciationRefusal { status: 409 | 422; body: { error: string; code: "DEPRECIATION_DUPLICATE" | "ASSET_COST_NOT_BOOKED" } }

/** Why this asset can't take a depreciation entry dated `date`, or null. Used by the Fixed assets screen and the AI schedule. */
export async function depreciationRefusal(tenantId: string, asset: AssetFacts, date: Date, history?: AssetDepreciationHistory): Promise<DepreciationRefusal | null> {
  const month = businessDate(date).slice(0, 7);
  const { months } = history ?? (await assetDepreciationHistory(tenantId, asset));
  if (months.has(month)) {
    return { status: 409, body: { error: `Depreciation for ${month} has already been posted or drafted for ${asset.name}.`, code: "DEPRECIATION_DUPLICATE" } };
  }
  // shortcut: checks the account's whole balance, so one unbooked asset can lean on another's cost on the same account; needs a cost journal link on the asset.
  if ((await bookedCost(tenantId, asset.accounts, date)) + 0.005 < Number(asset.originalValue || 0)) {
    const account = await Account.findOne({ _id: asset.accounts.assetAccountId, tenantId }).select("name accountName").lean<{ name?: string; accountName?: string }>();
    return { status: 422, body: {
      error: `The cost of ${asset.name} is not booked on ${account?.name || account?.accountName || "its asset account"} by this date. Post its purchase bill or opening balance first, then post depreciation.`,
      code: "ASSET_COST_NOT_BOOKED",
    } };
  }
  return null;
}
