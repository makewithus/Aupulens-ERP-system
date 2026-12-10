/**
 * §64.6 Smart GL posting rules (INT-04, D20): declarative and versioned, keyed by canonical type. A connector
 * never chooses accounts: a line names a connection setting (`conn.<setting>`) or an account role
 * (`role.<role>`, `lib/accounting/accountRoles.ts`). Changing a rule means a new `version`, which every journal
 * it posts carries (`ruleVersion`, AC-INT-04b). Pure: no models, no I/O.
 *
 * A type with no rule here (payment.failed, bank.line, order.*, message.*, …) posts nothing: its canonical
 * event stays `pending` for its consumer (dunning, matching §64.7, the sales kernel).
 *
 * shortcut: rules are code constants with pack "*", not the `posting_rules` collection keyed by country pack;
 * move them when a second pack needs different accounts (§64.6) or INT-06 confirms Razorpay's fee/tax split.
 */
import type { CanonicalEvent, CanonicalType } from "./canonical";
import type { AccountRoleId } from "@/lib/accounting/accountRoles";
import type { ConnectionSettings } from "@/models/shared/Connection";

export type AccountRef = `conn.${Exclude<keyof ConnectionSettings, "defaultTaxCodes">}` | `role.${AccountRoleId}`;
/** `amount` is the event's amountMinor; `tax` its fields.taxMinor (0 when absent). */
export type AmountExpr = "amount" | "tax" | "amount - tax";
/**
 * `fallback`: used when `account` does not resolve. `party: "invoice"`: the line splits into one line per matched invoice
 * (its customer and source, INT-08), any rest going to customer advances of the payer; `party: "payer"`: the line
 * carries the payer resolved by key 3 when there is one.
 */
export type RuleLine = { side: "Dr" | "Cr"; account: AccountRef; amount: AmountExpr; fallback?: AccountRef; party?: "invoice" | "payer" };
export type PostingRule = { eventType: CanonicalType; pack: "*"; version: number; when?: { field: string; equals: string }; lines: RuleLine[] };
/** A type that undoes the posted event of `reverses` for the same provider object (a failed refund or payout). */
export type ReversalRule = { eventType: CanonicalType; pack: "*"; version: number; reverses: CanonicalType };

const CLEARING = "conn.clearingAccountId" as const;

export const POSTING_RULES: readonly PostingRule[] = [
  // Keys 1-3 (§64.7, INT-08): the payment matched open invoices → Trade receivables per invoice (J1); the receipt is
  // allocated onto those invoices in the same transaction (F26). v2: split per invoice, rest to the payer's advances.
  { eventType: "payment.captured", pack: "*", version: 2, when: { field: "invoiceMatched", equals: "true" }, lines: [{ side: "Dr", account: CLEARING, amount: "amount" }, { side: "Cr", account: "role.ar_control", amount: "amount", party: "invoice" }] },
  // Unmatched receipt → customer advances (§64.6 variants), of the payer when key 3 resolved one (v2).
  { eventType: "payment.captured", pack: "*", version: 2, lines: [{ side: "Dr", account: CLEARING, amount: "amount" }, { side: "Cr", account: "role.customer_advance", amount: "amount", party: "payer" }] },
  // Razorpay's fee includes GST (recon row fee 2,360 = 2,000 + tax 360; AC-INT-06c still needs a live recon file).
  // Input GST waits in "pending 2B" until GSTR-2B (§64.6); a chart without that account uses IGST input credit.
  { eventType: "fee.charged", pack: "*", version: 2, lines: [{ side: "Dr", account: "conn.feeAccountId", amount: "amount - tax" }, { side: "Dr", account: "role.gst_input_pending_2b", fallback: "role.gst_input_igst", amount: "tax" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "refund.created", pack: "*", version: 1, lines: [{ side: "Dr", account: "role.customer_advance", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "dispute.opened", pack: "*", version: 1, lines: [{ side: "Dr", account: "conn.disputeAccountId", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "dispute.closed", pack: "*", version: 1, when: { field: "outcome", equals: "won" }, lines: [{ side: "Dr", account: CLEARING, amount: "amount" }, { side: "Cr", account: "conn.disputeAccountId", amount: "amount" }] },
  // shortcut: a lost dispute goes to the default expense role; add a chargeback-loss role when the CA names the account.
  { eventType: "dispute.closed", pack: "*", version: 1, when: { field: "outcome", equals: "lost" }, lines: [{ side: "Dr", account: "role.default_expense", amount: "amount" }, { side: "Cr", account: "conn.disputeAccountId", amount: "amount" }] },
  { eventType: "payout.paid", pack: "*", version: 1, lines: [{ side: "Dr", account: "conn.inTransitAccountId", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  // J4: a bank line matched to a posted payout (same UTR and amount) moves cash in transit to the bank; `conn` is the
  // payout's connection. An unmatched bank line posts nothing and waits for matching (§64.7, INT-08).
  { eventType: "bank.line", pack: "*", version: 1, when: { field: "payoutMatched", equals: "true" }, lines: [{ side: "Dr", account: "conn.bankAccountId", amount: "amount" }, { side: "Cr", account: "conn.inTransitAccountId", amount: "amount" }] },
];

export const REVERSAL_RULES: readonly ReversalRule[] = [
  { eventType: "refund.failed", pack: "*", version: 1, reverses: "refund.created" },
  { eventType: "payout.failed", pack: "*", version: 1, reverses: "payout.paid" },
];

/** Types that post only once matched; unmatched they stay pending for matching, never parked. */
const WAIT_FOR_MATCH = new Set<CanonicalType>(["bank.line"]);
/** Types some rule posts; such an event with no matching rule is parked, never silently skipped. */
export const POSTING_TYPES = new Set<CanonicalType>([...POSTING_RULES, ...REVERSAL_RULES].map((r) => r.eventType).filter((t) => !WAIT_FOR_MATCH.has(t)));

export const idempotencyKey = (e: Pick<CanonicalEvent, "type" | "source">) => `${e.source.provider}:${e.source.objectId}:${e.type}`;

export function ruleFor(e: Pick<CanonicalEvent, "type" | "fields">): PostingRule | ReversalRule | null {
  return REVERSAL_RULES.find((r) => r.eventType === e.type)
    ?? POSTING_RULES.find((r) => r.eventType === e.type && (!r.when || String(e.fields?.[r.when.field] ?? "") === r.when.equals))
    ?? null;
}

/** The rule's lines in minor units; zero lines dropped. Null when the amounts are unusable (no amount, tax above amount). */
export function ruleAmounts(rule: PostingRule, e: Pick<CanonicalEvent, "amountMinor" | "fields">): Array<RuleLine & { amountMinor: number }> | null {
  const amount = e.amountMinor;
  const tax = Number(e.fields?.taxMinor ?? 0);
  if (amount === null || !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(tax) || tax < 0 || tax > amount) return null;
  const value: Record<AmountExpr, number> = { amount, tax, "amount - tax": amount - tax };
  return rule.lines.map((l) => ({ ...l, amountMinor: value[l.amount] })).filter((l) => l.amountMinor > 0);
}
