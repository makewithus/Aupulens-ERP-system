/**
 * Server data for the Connect screen v2 (INT-11, §64.9/§64.11): the catalogue for the tenant's country pack with
 * account suggestions from the chart (account roles, else a unique name match on the COA template's accounts),
 * per-connection health computed only here (the screen shows these numbers as they come, AC-INT-11b), and raw
 * events with their canonical events and linked journals. Read-only. Server only.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import Connection, { type ConnectionSettings } from "@/models/shared/Connection";
import RawEvent, { RAW_EVENT_STATUSES, type RawEventStatus } from "@/models/shared/RawEvent";
import ReconRun from "@/models/shared/ReconRun";
import { findRoleAccount, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { connectorCatalog } from "@/lib/integrations/registry";
import { getConnectConnector } from "./connectors";

export type AccountSetting = Exclude<keyof ConnectionSettings, "defaultTaxCodes">;
const GATEWAY_SETTINGS: AccountSetting[] = ["clearingAccountId", "feeAccountId", "inTransitAccountId", "disputeAccountId", "bankAccountId"];

/** Which account settings a connector posts with (the same split as `liveGaps`): a statement is one bank account. */
export function accountSettingsFor(connectorId: string, category: string): AccountSetting[] {
  if (connectorId === "bank_statement") return ["bankAccountId"];
  return category === "finance" ? GATEWAY_SETTINGS : [];
}

/** Connectors whose manifest lists the country (or "*"); old-registry ones without a manifest count as "*". */
export function catalogueFor(country: string) {
  return connectorCatalog().flatMap((c) => {
    const manifest = getConnectConnector(c.id)?.manifest;
    const countries: string[] = manifest?.countries ?? ["*"];
    if (!countries.includes("*") && !countries.includes(country)) return [];
    return [{ ...c, countries, fileUpload: !!manifest?.ingress.file, accountSettings: accountSettingsFor(c.id, c.category) }];
  });
}

const ROLE_HINTS: Partial<Record<AccountSetting, AccountRoleId[]>> = { bankAccountId: ["bank"], feeAccountId: ["bank_charges", "default_expense"] };
// The COA template names these (e.g. in.coa.saas 113710 "Payment gateway clearing"); no account role exists for them.
const NAME_HINTS: Partial<Record<AccountSetting, RegExp>> = { clearingAccountId: /clearing/i, inTransitAccountId: /in[\s-]?transit/i, disputeAccountId: /dispute|chargeback/i };

export type AccountOption = { id: string; code: string; name: string };

/** Active accounts for the wizard's pickers plus one suggestion per setting (null when none is certain). */
export async function accountSuggestions(tenantId: string) {
  const rows = await Account.find({ tenantId, isActive: { $ne: false } }, "code name accountName").sort({ code: 1 }).lean<Array<{ _id: unknown; code?: string; name?: string; accountName?: string }>>();
  const accounts: AccountOption[] = rows.map((a) => ({ id: String(a._id), code: a.code ?? "", name: a.accountName || a.name || "" }));
  const suggestions: Record<AccountSetting, string | null> = { clearingAccountId: null, feeAccountId: null, inTransitAccountId: null, disputeAccountId: null, bankAccountId: null };
  for (const [key, roles] of Object.entries(ROLE_HINTS) as Array<[AccountSetting, AccountRoleId[]]>) {
    for (const role of roles) {
      const hit = await findRoleAccount(tenantId, role).catch(() => null); // a mis-set role is no suggestion, not an error
      if (hit) { suggestions[key] = String(hit._id); break; }
    }
  }
  for (const [key, re] of Object.entries(NAME_HINTS) as Array<[AccountSetting, RegExp]>) {
    const hits = accounts.filter((a) => re.test(a.name));
    if (hits.length === 1) suggestions[key] = hits[0].id;
  }
  return { accounts, suggestions };
}

export type ConnectionHealth = {
  connectionId: string;
  received24h: number;
  posted24h: number;
  parked: number;
  dead: number;
  /** Debit-positive paise of the clearing account over all posted journals; null when no clearing account is set. */
  clearingBalanceMinor: number | null;
  oldestOpenPayout: { key: string; since: string } | null;
  lastGapFillAt: string | null;
  tokenExpiresAt: string | null;
};

const DAY_MS = 86_400_000;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** §64.9 monitoring numbers for every connection of the tenant. */
export async function connectionHealth(tenantId: string, now = new Date()): Promise<ConnectionHealth[]> {
  const conns = await Connection.find({ tenantId }, "settings lastGapFillAt oauthExpiresAt").sort({ createdAt: -1 }).lean();
  if (!conns.length) return [];
  const ids = conns.map((c) => c._id);
  const clearingIds = [...new Set(conns.map((c) => c.settings?.clearingAccountId).filter(Boolean).map(String))].map((id) => new mongoose.Types.ObjectId(id));
  const byConnStatus = { $group: { _id: { c: "$connectionId", s: "$status" }, n: { $sum: 1 } } };
  const [recent, stuck, open, clearing] = await Promise.all([
    RawEvent.aggregate<{ _id: { c: unknown; s: string }; n: number }>([{ $match: { tenantId, connectionId: { $in: ids }, receivedAt: { $gte: new Date(+now - DAY_MS) } } }, byConnStatus]),
    RawEvent.aggregate<{ _id: { c: unknown; s: string }; n: number }>([{ $match: { tenantId, connectionId: { $in: ids }, status: { $in: ["parked", "dead"] } } }, byConnStatus]),
    ReconRun.aggregate<{ _id: unknown; key: string; since: Date }>([
      { $match: { tenantId, connectionId: { $in: ids }, check: "payout_closure", status: { $ne: "pass" } } },
      { $sort: { createdAt: 1 } },
      { $group: { _id: "$connectionId", key: { $first: "$key" }, since: { $first: "$createdAt" } } },
    ]),
    clearingIds.length
      ? JournalEntry.aggregate<{ _id: unknown; minor: number }>([
          { $match: { tenantId, status: "posted", "lineIds.accountId": { $in: clearingIds } } },
          { $unwind: "$lineIds" },
          { $match: { "lineIds.accountId": { $in: clearingIds } } },
          // lines hold rupees; each is rounded to paise before summing so the total is exact
          { $group: { _id: "$lineIds.accountId", minor: { $sum: { $subtract: [{ $round: [{ $multiply: [{ $ifNull: ["$lineIds.debit", 0] }, 100] }, 0] }, { $round: [{ $multiply: [{ $ifNull: ["$lineIds.credit", 0] }, 100] }, 0] }] } } } },
        ])
      : Promise.resolve([]),
  ]);
  const count = (rows: Array<{ _id: { c: unknown; s: string }; n: number }>, c: unknown, s?: string) =>
    rows.filter((r) => String(r._id.c) === String(c) && (!s || r._id.s === s)).reduce((t, r) => t + r.n, 0);
  return conns.map((c) => {
    const clearingId = c.settings?.clearingAccountId ? String(c.settings.clearingAccountId) : null;
    const payout = open.find((o) => String(o._id) === String(c._id));
    return {
      connectionId: String(c._id),
      received24h: count(recent, c._id),
      posted24h: count(recent, c._id, "posted"),
      parked: count(stuck, c._id, "parked"),
      dead: count(stuck, c._id, "dead"),
      clearingBalanceMinor: clearingId ? (clearing.find((b) => String(b._id) === clearingId)?.minor ?? 0) : null,
      oldestOpenPayout: payout ? { key: payout.key, since: new Date(payout.since).toISOString() } : null,
      lastGapFillAt: iso(c.lastGapFillAt),
      tokenExpiresAt: iso(c.oauthExpiresAt),
    };
  });
}

export const EVENTS_MAX = 200;

/** Newest raw events (no bodies) with their canonical events and each canonical event's journals. */
export async function eventsWithJournals(tenantId: string, q: { connectionId?: string; status?: RawEventStatus; limit?: number }) {
  const filter: Record<string, unknown> = { tenantId };
  if (q.connectionId) filter.connectionId = new mongoose.Types.ObjectId(q.connectionId);
  if (q.status && (RAW_EVENT_STATUSES as readonly string[]).includes(q.status)) filter.status = q.status;
  const raws = await RawEvent.find(filter, "connectionId provider eventType objectType objectId origin status attempts lastError receivedAt")
    .sort({ receivedAt: -1 }).limit(Math.min(Math.max(q.limit ?? 50, 1), EVENTS_MAX)).lean();
  const canon = raws.length
    ? await CanonicalEvent.find({ tenantId, rawEventId: { $in: raws.map((r) => r._id) } }, "rawEventId type state amountMinor currency journalIds note occurredAt").lean()
    : [];
  const journalIds = canon.flatMap((c) => c.journalIds ?? []);
  const journals = journalIds.length
    ? await JournalEntry.find({ tenantId, _id: { $in: journalIds } }, "name status date").lean<Array<{ _id: unknown; name: string; status: string; date?: Date }>>()
    : [];
  const jById = new Map(journals.map((j) => [String(j._id), { _id: String(j._id), name: j.name, status: j.status, date: iso(j.date) }]));
  return raws.map((r) => ({
    ...r,
    _id: String(r._id),
    connectionId: String(r.connectionId),
    canonical: canon.filter((c) => String(c.rawEventId) === String(r._id)).map((c) => ({
      _id: String(c._id), type: c.type, state: c.state, amountMinor: c.amountMinor, currency: c.currency, note: c.note,
      journals: (c.journalIds ?? []).map((id) => jById.get(String(id))).filter(Boolean),
    })),
  }));
}
