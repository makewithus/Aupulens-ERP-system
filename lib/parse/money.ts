/**
 * Money text parsing (§65 MIG-02). Amounts become integer minor units (paise)
 * as BigInt; never a float. Debit-positive: a "Cr" suffix, brackets or a
 * leading minus make the value negative.
 *
 * Accepted: Indian (1,18,000.00) or Western (118,000.00) grouping or none, at
 * most 2 decimals, an optional leading ₹ / Rs / Rs. / INR / $ / € / £, an
 * optional trailing Dr / Cr, and one negative marker (brackets or minus).
 * Anything else is rejected, never guessed.
 */

export type DrCr = "Dr" | "Cr";

export interface ParsedMoney {
  /** Signed minor units (paise); debit / positive is > 0. */
  minor: bigint;
  /** The Dr/Cr suffix the source carried, if any. */
  drCr: DrCr | null;
}

export class MoneyParseError extends Error {
  constructor(public readonly input: string, reason: string) {
    super(`"${input}" is not a valid amount: ${reason}.`);
    this.name = "MoneyParseError";
  }
}

// BigInt() calls, not literals: tsconfig targets below ES2020.
const ZERO = BigInt(0);
const HUNDRED = BigInt(100);
const INT64_MAX = BigInt("9223372036854775807");
const SYMBOL_RE = /^(?:₹|rs\.?|inr|\$|€|£)\s*/i;
const DRCR_RE = /\s*(dr|cr)\.?$/i;
// Indian (1,18,000), Western (118,000) or plain digits, then up to 2 decimals.
const BODY_RE = /^(\d{1,3}(?:,\d{2})*,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/** Parse one amount. Blank gives null; anything unreadable throws MoneyParseError. */
export function parseMoney(input: unknown): ParsedMoney | null {
  if (input === null || input === undefined) return null;
  const original = String(input);
  let s = original.replace(/[  ]/g, " ").trim();
  if (!s) return null;

  let drCr: DrCr | null = null;
  const drCrMatch = s.match(DRCR_RE);
  if (drCrMatch) {
    drCr = drCrMatch[1].toLowerCase() === "dr" ? "Dr" : "Cr";
    s = s.slice(0, drCrMatch.index).trim();
  }

  let negative = false;
  const bracket = s.match(/^\((.*)\)$/);
  if (bracket) {
    negative = true;
    s = bracket[1].trim();
  }
  // One minus is allowed, before or after the currency symbol.
  for (let pass = 0; pass < 2; pass += 1) {
    if (s.startsWith("-")) {
      if (negative) throw new MoneyParseError(original, "more than one negative marker");
      negative = true;
      s = s.slice(1).trim();
    }
    if (pass === 0) s = s.replace(SYMBOL_RE, "");
  }
  if (negative && drCr) throw new MoneyParseError(original, "a negative marker together with Dr/Cr is ambiguous");

  const body = s.match(BODY_RE);
  if (!body) throw new MoneyParseError(original, "expected digits with Indian or Western grouping and at most 2 decimals");

  const minorAbs = BigInt(body[1].replace(/,/g, "")) * HUNDRED + BigInt((body[2] ?? "").padEnd(2, "0"));
  if (minorAbs > INT64_MAX) throw new MoneyParseError(original, "exceeds the 64-bit minor-unit range");
  return { minor: negative || drCr === "Cr" ? -minorAbs : minorAbs, drCr };
}

/** Rupees as a JS number for legacy float fields; exact while |minor| < 2^53. */
export function minorToMajor(minor: bigint): number {
  return Number(minor) / 100;
}

export interface FormatMinorOptions {
  grouping?: "indian" | "western" | "none";
  symbol?: boolean;
  /** How a negative (credit) value is written; "drcr" always writes Dr or Cr. */
  negative?: "minus" | "brackets" | "drcr";
}

function group(int: string, grouping: FormatMinorOptions["grouping"]): string {
  if (grouping === "none" || int.length <= 3) return int;
  if (grouping === "western") return int.replace(/\B(?=(\d{3})+$)/g, ",");
  return `${int.slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ",")},${int.slice(-3)}`;
}

/** Write minor units as text that parseMoney reads back to the same value. */
export function formatMinor(minor: bigint, opts: FormatMinorOptions = {}): string {
  const negative = minor < ZERO;
  const abs = negative ? -minor : minor;
  const text = `${opts.symbol ? "₹" : ""}${group((abs / HUNDRED).toString(), opts.grouping ?? "indian")}.${(abs % HUNDRED).toString().padStart(2, "0")}`;
  if (opts.negative === "drcr") return `${text} ${negative ? "Cr" : "Dr"}`;
  if (!negative) return text;
  return opts.negative === "brackets" ? `(${text})` : `-${text}`;
}
