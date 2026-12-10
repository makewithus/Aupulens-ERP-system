/**
 * Connect screen v2 (INT-11) client-safe helpers. Health tiles show the `/api/integrations/health` values exactly
 * (AC-INT-11b): counts as the integer the API sent, money from paise, dates as IST days; nothing is computed here.
 */
import { formatBusinessDate } from "@/lib/accounting/reportDate";
import { money } from "@/components/finance/statements/shared";

export type ConnectionHealth = {
  connectionId: string;
  received24h: number;
  posted24h: number;
  parked: number;
  dead: number;
  clearingBalanceMinor: number | null;
  oldestOpenPayout: { key: string; since: string } | null;
  lastGapFillAt: string | null;
  tokenExpiresAt: string | null;
};

const day = (iso: string | null) => (iso ? formatBusinessDate(new Date(iso)) : "--");

export function healthTiles(h: ConnectionHealth): Array<{ key: keyof ConnectionHealth; label: string; value: string }> {
  return [
    { key: "received24h", label: "Received 24h", value: String(h.received24h) },
    { key: "posted24h", label: "Posted 24h", value: String(h.posted24h) },
    { key: "parked", label: "Parked", value: String(h.parked) },
    { key: "dead", label: "Dead", value: String(h.dead) },
    { key: "clearingBalanceMinor", label: "Clearing balance", value: h.clearingBalanceMinor === null ? "--" : money(h.clearingBalanceMinor) },
    { key: "oldestOpenPayout", label: "Oldest open payout", value: h.oldestOpenPayout ? `${h.oldestOpenPayout.key} · ${day(h.oldestOpenPayout.since)}` : "--" },
    { key: "lastGapFillAt", label: "Last gap fill", value: day(h.lastGapFillAt) },
    { key: "tokenExpiresAt", label: "Token expiry", value: day(h.tokenExpiresAt) },
  ];
}

/** The catalogue is screen 1; the wizard adds these, so connecting Razorpay in test mode is 4 screens (AC-INT-11a). */
export const WIZARD_STEPS = ["Credentials", "Accounts and cutover", "Review"] as const;
export const SETUP_SCREENS = 1 + WIZARD_STEPS.length;

export const CONNECTION_MODES = ["test", "shadow", "live", "paused"] as const;
export const REPLAYABLE = ["dead", "failed", "parked", "ignored"];

export const SETTING_LABELS: Record<string, string> = {
  clearingAccountId: "Gateway clearing",
  feeAccountId: "Gateway fees",
  inTransitAccountId: "Payouts in transit",
  disputeAccountId: "Disputes",
  bankAccountId: "Bank account",
};
