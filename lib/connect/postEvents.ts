/**
 * INT-04 posting bridge (PRD §64.6/§64.8, D20). The worker hands it a raw event's canonical events; in one
 * transaction it stores each in `canonical_events` (unique tenant + idempotency key `<provider>:<object>:<type>`)
 * and posts the rule's journal through `createPostedJournalEntry`, then checks it still holds the raw event's
 * lease before committing. So a duplicate delivery or a second event about the same object finds the stored
 * event and posts nothing (AC-INT-04a), and a worker that lost its lease aborts instead of double-posting.
 *
 *  - occurredAt before the connection's `cutoverAt`: linked in `external_ids` only, never posted (§64.6 Cutover).
 *  - shadow: the journal is computed into `proposal` and parked; no ledger write (§64.8).
 *  - test / live: posts when every account resolves and the currency is the pack's; else parked with a note.
 *  - INT-06 matching inputs: a payment naming an invoice of this workspace (key 1, `fields.invoiceRef`) credits
 *    Trade receivables of its customer; a bank line with a posted payout's UTR and amount posts J4 with the
 *    payout connection's accounts; anything else follows the unmatched rule.
 *  - a reversing type (refund.failed, payout.failed) reverses the posted event it names; if that event is not
 *    posted yet the processor throws, so the worker retries with backoff (out-of-order delivery, §64.8).
 * `reverseCanonicalEvents` is the person's undo by event id or by connection and date range (§64.11).
 * Server only.
 */
import mongoose from "mongoose";
import RawEvent from "@/models/shared/RawEvent";
import CanonicalEvent, { type CanonicalState, type ICanonicalEvent, type ProposalLine } from "@/models/shared/CanonicalEvent";
import ExternalId from "@/models/shared/ExternalId";
import Connection, { type ConnectionMode, type ConnectionSettings } from "@/models/shared/Connection";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { createPostedJournalEntry, reverseJournal, type PostingTx } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { findRoleAccount, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { getPack } from "@/lib/country-packs/loader";
import type { CanonicalEvent as Canonical } from "./canonical";
import { idempotencyKey, POSTING_TYPES, ruleAmounts, ruleFor, type PostingRule, type ReversalRule } from "./postingRules";

export type PostingConnection = { _id: unknown; tenantId: string; mode: ConnectionMode; cutoverAt?: Date | null; settings?: ConnectionSettings };
export type BridgeOutcome = { status: "posted" | "parked" | "normalized"; canonicalIds: string[] };

export class LeaseLostError extends Error {
  constructor(rawEventId: unknown) {
    super(`Lease on raw event ${String(rawEventId)} was lost; nothing committed.`);
  }
}

/** States that are final: a later event with the same key never posts again. */
const SETTLED: CanonicalState[] = ["posted", "reversed"];
const toMajor = (minor: number) => minor / 100;

type Decision = { state: CanonicalState; journalIds?: unknown[]; ruleVersion?: number | null; note?: string | null; proposal?: ProposalLine[] };

async function resolveAccount(ref: string, conn: PostingConnection, session: mongoose.ClientSession | null): Promise<string | null> {
  const [kind, key] = ref.split(".");
  if (kind === "conn") {
    const id = conn.settings?.[key as keyof ConnectionSettings];
    return id ? String(id) : null;
  }
  const acc = await findRoleAccount(conn.tenantId, key as AccountRoleId, { session }).catch(() => null); // ambiguous role → unresolved, parked
  return acc ? String(acc._id) : null;
}

type Match = { fields: Record<string, boolean>; accountsConn?: PostingConnection; invoice?: { _id: unknown; customerId: unknown; number: string } };

/** What a rule's `when` and `party` need: key-1 invoice for a payment, the payout a bank line pays in. */
async function matchFor(c: Canonical, conn: PostingConnection, session: mongoose.ClientSession | null): Promise<Match> {
  const tenantId = conn.tenantId;
  if (c.type === "payment.captured") {
    const ref = c.fields.invoiceRef;
    const invoice = typeof ref === "string" && mongoose.isValidObjectId(ref)
      ? await SalesInvoice.findOne({ _id: ref, tenantId }, "customerId number").session(session).lean<Match["invoice"]>()
      : null;
    return { fields: { invoiceMatched: Boolean(invoice) }, invoice: invoice ?? undefined };
  }
  if (c.type === "bank.line" && c.fields.utr) {
    const payout = await CanonicalEvent.findOne({ tenantId, type: "payout.paid", state: "posted", "payload.utr": c.fields.utr, amountMinor: c.amountMinor, currency: c.currency }, "connectionId").session(session).lean<{ connectionId: unknown }>();
    const accountsConn = payout ? await Connection.findOne({ _id: payout.connectionId, tenantId }, "tenantId mode cutoverAt settings").session(session).lean<PostingConnection>() : null;
    return { fields: { payoutMatched: Boolean(accountsConn) }, accountsConn: accountsConn ?? undefined };
  }
  return { fields: {} };
}

async function decidePosting(c: Canonical, rule: PostingRule, conn: PostingConnection, match: Match, rawEventId: unknown, tx: PostingTx | null): Promise<Decision> {
  const session = tx?.session ?? null;
  const lines = ruleAmounts(rule, c);
  if (!lines?.length) return { state: "parked", ruleVersion: rule.version, note: "The event has no usable amount for its posting rule." };
  const accountsConn = match.accountsConn ?? conn;
  const proposal: ProposalLine[] = [];
  for (const l of lines) {
    let account: string = l.account;
    let accountId = await resolveAccount(l.account, accountsConn, session);
    if (!accountId && l.fallback) accountId = await resolveAccount((account = l.fallback), accountsConn, session);
    proposal.push({ side: l.side, account, accountId, amountMinor: l.amountMinor });
  }
  if (conn.mode === "shadow") return { state: "parked", ruleVersion: rule.version, note: "shadow: proposal only, no journal", proposal };
  const missing = proposal.filter((p) => !p.accountId).map((p) => p.account);
  if (missing.length) return { state: "parked", ruleVersion: rule.version, note: `Set these accounts first: ${[...new Set(missing)].join(", ")}`, proposal };
  const baseCurrency = (await getPack(conn.tenantId)).pack.presentation.currency;
  if (c.currency !== baseCurrency) return { state: "parked", ruleVersion: rule.version, note: `Currency ${c.currency} is not the books' ${baseCurrency}; foreign-currency posting is not built yet.`, proposal };

  const date = new Date(c.occurredAt);
  await assertTransactionNotLocked(conn.tenantId, "banking", date);
  const label = `${c.source.provider} ${c.type} ${c.source.objectId}`;
  const journal = await createPostedJournalEntry({
    tenantId: conn.tenantId,
    voucherType: "journal",
    origin: "banking",
    header: { date, journalType: "bank", ref: label },
    lineIds: proposal.map((p, i) => ({
      accountId: p.accountId, label, debit: p.side === "Dr" ? toMajor(p.amountMinor) : 0, credit: p.side === "Cr" ? toMajor(p.amountMinor) : 0,
      ...(lines[i].party === "invoice" && match.invoice ? { partnerId: match.invoice.customerId, sourceDocument: match.invoice.number, sourceId: match.invoice._id } : {}),
    })),
    rawEventId: rawEventId as mongoose.Types.ObjectId,
    providerObjectId: c.source.objectId,
    ruleVersion: rule.version,
  }, tx);
  return { state: "posted", journalIds: [journal._id], ruleVersion: rule.version, note: null, proposal };
}

async function decideReversal(c: Canonical, rule: ReversalRule, conn: PostingConnection, rawEventId: unknown, tx: PostingTx | null): Promise<Decision> {
  const session = tx?.session ?? null;
  const target = await CanonicalEvent.findOne({ tenantId: conn.tenantId, idempotencyKey: idempotencyKey({ type: rule.reverses, source: c.source }) }).session(session).lean<ICanonicalEvent & { _id: unknown }>();
  if (target?.state === "reversed") return { state: "posted", ruleVersion: rule.version, note: `${rule.reverses} was already reversed.` };
  if (target?.state !== "posted") throw new Error(`${c.type} for ${c.source.objectId} arrived before its ${rule.reverses} was posted; retrying.`);
  if (conn.mode === "shadow") return { state: "parked", ruleVersion: rule.version, note: `shadow: would reverse ${target.idempotencyKey}` };
  const date = new Date(c.occurredAt);
  await assertTransactionNotLocked(conn.tenantId, "banking", date);
  const reversals = [];
  for (const id of target.journalIds) {
    const r = await reverseJournal(conn.tenantId, id, { date, ref: `${c.source.provider} ${c.type} ${c.source.objectId}`, extra: { rawEventId: rawEventId as mongoose.Types.ObjectId, providerObjectId: c.source.objectId, ruleVersion: rule.version } }, tx);
    if (r) reversals.push(r._id);
  }
  await CanonicalEvent.updateOne({ _id: target._id, tenantId: conn.tenantId }, { $set: { state: "reversed" } }, { session });
  return { state: "posted", journalIds: reversals, ruleVersion: rule.version, note: null };
}

async function decide(c: Canonical, conn: PostingConnection, rawEventId: unknown, tx: PostingTx | null): Promise<Decision> {
  const match = await matchFor(c, conn, tx?.session ?? null);
  const rule = ruleFor({ type: c.type, fields: { ...c.fields, ...match.fields } });
  if (!rule) return POSTING_TYPES.has(c.type) ? { state: "parked", note: `No posting rule matches this ${c.type}.` } : { state: "pending" };
  return "reverses" in rule ? decideReversal(c, rule, conn, rawEventId, tx) : decidePosting(c, rule, conn, match, rawEventId, tx);
}

/** Stores and posts one raw event's canonical events; see the file comment. `owner` is the worker's lease. */
export async function postCanonicalEvents(input: { rawEventId: unknown; owner?: string; conn: PostingConnection; events: Canonical[] }): Promise<BridgeOutcome> {
  const { conn, rawEventId } = input;
  const tenantId = conn.tenantId;
  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const ids: string[] = [];
    const states: CanonicalState[] = [];
    for (const c of input.events) {
      const key = idempotencyKey(c);
      const existing = await CanonicalEvent.findOne({ tenantId, idempotencyKey: key }, "state").session(session).lean<{ _id: unknown; state: CanonicalState }>();
      if (existing && SETTLED.includes(existing.state)) {
        ids.push(String(existing._id));
        states.push("posted");
        continue;
      }
      if (conn.cutoverAt && new Date(c.occurredAt) < conn.cutoverAt) {
        await ExternalId.updateOne(
          { tenantId, connectionId: conn._id, objectType: c.source.objectType, externalId: c.source.objectId },
          { $setOnInsert: { model: "pre_cutover", recordId: null } },
          { upsert: true, session },
        );
        continue;
      }
      const d = await decide(c, conn, rawEventId, tx);
      const doc = await CanonicalEvent.findOneAndUpdate(
        { tenantId, idempotencyKey: key },
        {
          $set: { rawEventId, occurredAt: new Date(c.occurredAt), amountMinor: c.amountMinor, currency: c.currency, payload: c.fields, state: d.state, journalIds: d.journalIds ?? [], ruleVersion: d.ruleVersion ?? null, note: d.note ?? null, proposal: d.proposal ?? [] },
          $setOnInsert: { entityId: c.entityId, connectionId: conn._id, type: c.type, source: c.source },
        },
        { upsert: true, new: true, session, runValidators: true },
      ).lean<{ _id: unknown }>();
      ids.push(String(doc!._id));
      states.push(d.state);
    }
    // Lease check last, as a real write: a worker that took the lease meanwhile makes this abort (or conflict).
    if (input.owner) {
      const held = await RawEvent.updateOne({ _id: rawEventId, leaseOwner: input.owner }, { $set: { leaseOwner: input.owner, updatedAt: new Date() } }, { session });
      if (held.matchedCount !== 1) throw new LeaseLostError(rawEventId);
    }
    const status = states.includes("parked") ? "parked" : states.includes("posted") ? "posted" : "normalized";
    return { status, canonicalIds: ids };
  });
}

export type ReverseScope = { ids: string[] } | { connectionId: string; from: Date; to: Date };
export const REVERSE_MAX = 500;

/** A person reverses posted canonical events (by id, or a connection and date range) through the posting engine. */
export async function reverseCanonicalEvents(tenantId: string, scope: ReverseScope, actor: { userId?: string } = {}) {
  const filter: Record<string, unknown> = { tenantId, state: "posted", "journalIds.0": { $exists: true } };
  if ("ids" in scope) filter._id = { $in: scope.ids.filter((id) => mongoose.isValidObjectId(id)) };
  else Object.assign(filter, { connectionId: scope.connectionId, occurredAt: { $gte: scope.from, $lte: scope.to } });
  const events = await CanonicalEvent.find(filter, "_id").sort({ occurredAt: 1 }).limit(REVERSE_MAX + 1).lean<Array<{ _id: unknown }>>();
  if (events.length > REVERSE_MAX) return { reversed: [], tooMany: true as const };
  const reversed: string[] = [];
  for (const { _id } of events) {
    const done = await runFinancialTransaction(async (tx) => {
      const session = tx?.session ?? null;
      const ev = await CanonicalEvent.findOne({ _id, tenantId, state: "posted" }).session(session).lean<ICanonicalEvent & { _id: unknown }>();
      if (!ev) return false;
      for (const id of ev.journalIds) {
        await reverseJournal(tenantId, id, { date: new Date(), ref: `Reverse ${ev.idempotencyKey}`, createdBy: actor.userId, extra: { rawEventId: ev.rawEventId, providerObjectId: ev.source.objectId, ruleVersion: ev.ruleVersion ?? undefined } }, tx);
      }
      await CanonicalEvent.updateOne({ _id, tenantId, state: "posted" }, { $set: { state: "reversed" } }, { session });
      return true;
    });
    if (done) reversed.push(String(_id));
  }
  return { reversed, tooMany: false as const };
}
