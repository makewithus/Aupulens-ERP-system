/** What the New screen and its server share (JRN-05, JRN-07). Client-safe: no models here. */
import { journalDifference } from "@/lib/finance/journalForm";

export const MONEY_KINDS = ["payment_made", "payment_received", "bank_transfer"] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];
export type EntryKind = MoneyKind | "journal";
export const ENTRY_KINDS: Array<[EntryKind, string]> = [["payment_made", "Payment made"], ["payment_received", "Payment received"], ["bank_transfer", "Bank transfer"], ["journal", "Journal"]];
export type MoneyParty = "vendor" | "employee" | "customer" | "account";

export interface MoneyPreview {
  lines: Array<{ accountName: string; debitMinor: number; creditMinor: number; partyName?: string }>;
  /** Debit positive, in rupees. */
  balances: Array<{ name: string; beforeMinor: number; afterMinor: number }>;
  /** In the payment's currency, oldest first. */
  items: Array<{ id: string; number: string; date: string; dueMinor: number; appliedMinor: number }>;
  advanceMinor: number;
  currencyId: string;
  otherCurrencies: string[];
  partyName: string;
  problems: string[];
  warnings: string[];
}

/** Spreads the money over the open amounts in the order given. */
export function applyOldestFirst(dues: number[], amountMinor: number): number[] {
  let left = amountMinor;
  return dues.map((due) => {
    const take = Math.min(due, left);
    left -= take;
    return take;
  });
}

/** Typed money to paise; null when it is not an amount with at most two decimals. */
export function typedMinor(value: string): number | null {
  const clean = value.replace(/[,\s₹]/g, "");
  return /^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(clean) ? Math.round(Number(clean) * 100) : null;
}

export type MoneyPrefill = {
  kind: MoneyKind;
  party?: { type: MoneyParty; id: string };
  bankAccountId: string;
  toAccountId?: string;
  amountMinor: number;
  date?: string;
  reference?: string;
  /** The saved draft journal this entry replaces. */
  replacesJournalId?: string;
};
export type DocumentOffer = { kind: MoneyKind; party?: { type: MoneyParty; id: string }; bankAccountId: string; toAccountId?: string; amountMinor: number } | { refund: "vendor" | "customer" };

const DUES: Record<string, Exclude<MoneyParty, "account">> = { trade_payable: "vendor", employee_payable: "employee", trade_receivable: "customer" };

/** JRN-07: the document a journal of only bank and party lines really is; null when it is something else or not finished. */
export function documentOffer(lines: Array<{ accountId: string; accountClass?: unknown; partnerId?: string; debit?: unknown; credit?: unknown }>): DocumentOffer | null {
  const used = lines.map((l) => ({ ...l, cls: String(l.accountClass ?? ""), minor: journalDifference([l]) })).filter((l) => l.accountId || l.minor);
  if (used.length < 2 || used.some((l) => !l.accountId || !l.minor) || used.reduce((s, l) => s + l.minor, 0)) return null;
  const banks = used.filter((l) => l.cls === "bank" || l.cls === "cash");
  const dues = used.filter((l) => DUES[l.cls]);
  if (banks.length + dues.length !== used.length) return null;
  if (!dues.length) {
    const [from, to] = [...banks].sort((a, b) => a.minor - b.minor);
    return banks.length === 2 && from.accountId !== to.accountId ? { kind: "bank_transfer", bankAccountId: from.accountId, toAccountId: to.accountId, amountMinor: to.minor } : null;
  }
  const bank = banks[0];
  const type = DUES[dues[0].cls];
  const id = dues[0].partnerId;
  if (banks.length !== 1 || !id || dues.some((l) => l.partnerId !== id || DUES[l.cls] !== type || l.minor > 0 === bank.minor > 0)) return null;
  const amountMinor = Math.abs(bank.minor);
  const party = { type, id };
  if (type === "customer") return bank.minor > 0 ? { kind: "payment_received", party, bankAccountId: bank.accountId, amountMinor } : { refund: "customer" };
  if (bank.minor < 0) return { kind: "payment_made", party, bankAccountId: bank.accountId, amountMinor };
  return type === "vendor" ? { refund: "vendor" } : null;
}
