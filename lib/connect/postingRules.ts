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
export type RuleLine = { side: "Dr" | "Cr"; account: AccountRef; amount: AmountExpr };
export type PostingRule = { eventType: CanonicalType; pack: "*"; version: number; when?: { field: string; equals: string }; lines: RuleLine[] };
/** A type that undoes the posted event of `reverses` for the same provider object (a failed refund or payout). */
export type ReversalRule = { eventType: CanonicalType; pack: "*"; version: number; reverses: CanonicalType };

const CLEARING = "conn.clearingAccountId" as const;

export const POSTING_RULES: readonly PostingRule[] = [
  // Unmatched receipt → customer advances (§64.6 variants); INT-08 matching credits the invoice's AR instead.
  { eventType: "payment.captured", pack: "*", version: 1, lines: [{ side: "Dr", account: CLEARING, amount: "amount" }, { side: "Cr", account: "role.customer_advance", amount: "amount" }] },
  // shortcut: input GST goes to IGST input credit; §64.6 wants "pending 2B" until GSTR-2B (ITC agent, CA review sheet).
  { eventType: "fee.charged", pack: "*", version: 1, lines: [{ side: "Dr", account: "conn.feeAccountId", amount: "amount - tax" }, { side: "Dr", account: "role.gst_input_igst", amount: "tax" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "refund.created", pack: "*", version: 1, lines: [{ side: "Dr", account: "role.customer_advance", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "dispute.opened", pack: "*", version: 1, lines: [{ side: "Dr", account: "conn.disputeAccountId", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
  { eventType: "dispute.closed", pack: "*", version: 1, when: { field: "outcome", equals: "won" }, lines: [{ side: "Dr", account: CLEARING, amount: "amount" }, { side: "Cr", account: "conn.disputeAccountId", amount: "amount" }] },
  // shortcut: a lost dispute goes to the default expense role; add a chargeback-loss role when the CA names the account.
  { eventType: "dispute.closed", pack: "*", version: 1, when: { field: "outcome", equals: "lost" }, lines: [{ side: "Dr", account: "role.default_expense", amount: "amount" }, { side: "Cr", account: "conn.disputeAccountId", amount: "amount" }] },
  { eventType: "payout.paid", pack: "*", version: 1, lines: [{ side: "Dr", account: "conn.inTransitAccountId", amount: "amount" }, { side: "Cr", account: CLEARING, amount: "amount" }] },
];

export const REVERSAL_RULES: readonly ReversalRule[] = [
  { eventType: "refund.failed", pack: "*", version: 1, reverses: "refund.created" },
  { eventType: "payout.failed", pack: "*", version: 1, reverses: "payout.paid" },
];

/** Types some rule posts; such an event with no matching rule is parked, never silently skipped. */
export const POSTING_TYPES = new Set<CanonicalType>([...POSTING_RULES, ...REVERSAL_RULES].map((r) => r.eventType));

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
