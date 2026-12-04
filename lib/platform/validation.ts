/**
 * Pure request query & enum validation helpers for Global Admin API routes.
 */

export const INVALID_PARAM = Symbol("INVALID_PARAM");

/**
 * Parses a positive integer parameter clamped to `[1, max]`, falling back on empty or non-finite inputs.
 */
export function parsePositiveInt(
  raw: string | null | undefined,
  fallback: number,
  max = 500,
): number {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(n)));
}

/**
 * Validates an optional string enum query parameter against an allowed list.
 * Returns `undefined` when omitted/empty, or `INVALID_PARAM` when outside the allowlist.
 */
export function parseEnumParam<T extends string>(
  raw: string | null | undefined,
  allowed: readonly T[],
  options?: { lowercase?: boolean },
): T | undefined | typeof INVALID_PARAM {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = options?.lowercase ? raw.trim().toLowerCase() : raw.trim();
  if ((allowed as readonly string[]).includes(normalized)) {
    return normalized as T;
  }
  return INVALID_PARAM;
}

/**
 * Parses an optional date query parameter, returning `INVALID_PARAM` if invalid.
 */
export function parseOptionalDateParam(
  raw: string | null | undefined,
): Date | undefined | typeof INVALID_PARAM {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const date = new Date(raw.trim());
  if (Number.isNaN(date.getTime())) {
    return INVALID_PARAM;
  }
  return date;
}

