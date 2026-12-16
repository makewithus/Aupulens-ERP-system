import { parseMoney } from "@/lib/parse/money";

/**
 * PRD §70 DAA-02: Deterministic Indian money resolver (`₹60k`, `Rs 1.5L`, `1.2Cr`, `₹60,000`).
 * Never uses floating-point rupee rounding; returns exact integer minor units (paise).
 */

export interface ResolvedMoney {
  ok: true;
  amountMinor: number;
  normalizedMajor: number;
  raw: string;
}

export interface MoneyResolutionError {
  ok: false;
  errorCode: "INVALID_MONEY" | "NON_POSITIVE_MONEY";
  errorDetail: string;
}

const SUFFIX_MULTIPLIERS: Array<[RegExp, bigint]> = [
  [/^(.*?)(?:\s*)(cr|crores?|Cr\.?)$/i, BigInt(10_000_000)],
  [/^(.*?)(?:\s*)(lac|lacs|lakh|lakhs|L)$/i, BigInt(100_000)],
  [/^(.*?)(?:\s*)(k|K)$/i, BigInt(1_000)],
];

const ZERO = BigInt(0);
const HUNDRED = BigInt(100);

function scaleDecimalToMinor(numStr: string, multiplier: bigint): bigint | null {
  const clean = numStr.replace(/,/g, "").trim();
  const m = clean.match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const intPart = BigInt(m[1]);
  const fracDigits = m[2] ?? "";
  const scale = BigInt(10 ** fracDigits.length);
  const fracNum = fracDigits ? BigInt(fracDigits) : ZERO;
  // Exact integer math: ((int * scale + frac) * multiplier * 100) / scale
  const numerator = (intPart * scale + fracNum) * multiplier * HUNDRED;
  return numerator / scale;
}

export function resolveMoney(input: string | number | null | undefined): ResolvedMoney | MoneyResolutionError {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      return { ok: false, errorCode: "INVALID_MONEY", errorDetail: "Amount is not finite." };
    }
    if (input <= 0) {
      return { ok: false, errorCode: "NON_POSITIVE_MONEY", errorDetail: "Amount must be positive." };
    }
    const minor = Math.round(input * 100);
    return { ok: true, amountMinor: minor, normalizedMajor: minor / 100, raw: String(input) };
  }

  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) {
    return { ok: false, errorCode: "INVALID_MONEY", errorDetail: "Money text is empty." };
  }

  let s = raw
    .replace(/\u00a0|\u202f/g, " ")
    .replace(/^(?:₹|rs\.?|inr)\s*/i, "")
    .replace(/\s*(?:rupees?|inr|rs\.?|-|\/-)$/i, "")
    .trim();

  for (const [re, mult] of SUFFIX_MULTIPLIERS) {
    const m = s.match(re);
    if (m?.[1]) {
      const scaled = scaleDecimalToMinor(m[1], mult);
      if (scaled !== null) {
        if (scaled <= ZERO) {
          return { ok: false, errorCode: "NON_POSITIVE_MONEY", errorDetail: "Amount must be greater than zero." };
        }
        if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { ok: false, errorCode: "INVALID_MONEY", errorDetail: "Amount exceeds safe precision." };
        }
        const amountMinor = Number(scaled);
        return { ok: true, amountMinor, normalizedMajor: amountMinor / 100, raw };
      }
    }
  }

  try {
    const parsed = parseMoney(s);
    if (!parsed) {
      return { ok: false, errorCode: "INVALID_MONEY", errorDetail: `Could not parse money from "${raw}".` };
    }
    if (parsed.minor <= ZERO) {
      return { ok: false, errorCode: "NON_POSITIVE_MONEY", errorDetail: "Amount must be positive." };
    }
    if (parsed.minor > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { ok: false, errorCode: "INVALID_MONEY", errorDetail: "Amount exceeds safe precision." };
    }
    const amountMinor = Number(parsed.minor);
    return { ok: true, amountMinor, normalizedMajor: amountMinor / 100, raw };
  } catch {
    return { ok: false, errorCode: "INVALID_MONEY", errorDetail: `Invalid money format "${raw}".` };
  }
}

