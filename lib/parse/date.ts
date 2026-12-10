/**
 * Date text parsing with a declared format (§65 MIG-02 / MIG-01). There is no
 * guessing: the caller declares the file's format, an invalid or missing date
 * throws, and nothing ever falls back to today.
 *
 * A strict ISO YYYY-MM-DD value is accepted under any declared format, because
 * that is how typed spreadsheet date cells reach us (sourceAdapters) and it
 * cannot be misread.
 */

export const DATE_FORMATS = ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD", "YYYYMMDD"] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export function isDateFormat(value: unknown): value is DateFormat {
  return typeof value === "string" && (DATE_FORMATS as readonly string[]).includes(value);
}

export class DateParseError extends Error {
  constructor(public readonly input: string, reason: string) {
    super(input ? `"${input}" is not a valid date: ${reason}.` : `Date is missing: ${reason}.`);
    this.name = "DateParseError";
  }
}

const ISO_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DMY_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;
const TALLY_RE = /^(\d{4})(\d{2})(\d{2})$/;

function parts(text: string, format: DateFormat): [number, number, number] | null {
  const iso = text.match(ISO_RE);
  if (iso) return [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  if (format === "YYYYMMDD") {
    const m = text.match(TALLY_RE);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }
  if (format === "DD/MM/YYYY" || format === "MM/DD/YYYY") {
    const m = text.match(DMY_RE);
    if (!m) return null;
    return format === "DD/MM/YYYY"
      ? [Number(m[3]), Number(m[2]), Number(m[1])]
      : [Number(m[3]), Number(m[1]), Number(m[2])];
  }
  return null;
}

/** Parse to a UTC-midnight Date of that calendar day; throws DateParseError. */
export function parseDate(input: unknown, format: DateFormat | null | undefined): Date {
  const text = input === null || input === undefined ? "" : String(input).trim();
  if (!isDateFormat(format)) throw new DateParseError(text, "no date format was declared for this file");
  if (!text) throw new DateParseError(text, "a value is required");
  const p = parts(text, format);
  if (!p) throw new DateParseError(text, `expected ${format}`);
  const [year, month, day] = p;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new DateParseError(text, `no such calendar day in ${format}`);
  }
  return date;
}
