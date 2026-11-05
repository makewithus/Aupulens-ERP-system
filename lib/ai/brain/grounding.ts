import { detectLanguage } from "@/lib/ai/language/detect";
import { currency } from "@/lib/ai/erpQuery";
import { summaryReply, SUMMARY_REPLY_TOOLS } from "./summaryReplies";

/**
 * Keeps a Brain reply tied to what the tools returned. The model words the answer; it never gets to be the source of a
 * figure, a name or a status. Falling back is always safe here: the fallback is built from the tool's own row.
 */
export const UNVERIFIED_REPLY = "I couldn't verify that from your ERP records, so I won't give an estimate. Please try again or check the module's screen.";

const MONEY = /(?:₹|\brs\.?|\binr)\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|l)?\b|\b([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?)\b/gi;
const SCALE = (unit = "") => (/^cr/i.test(unit) ? 1e7 : /^l/i.test(unit) ? 1e5 : 1);
const num = (s: string) => Number(s.replace(/,/g, ""));

function figures(text: string) {
  const money = [...text.matchAll(MONEY)].map((m) => num(m[1] ?? m[3]) * SCALE(m[2] ?? m[4]));
  const plain = (text.replace(MONEY, " ").match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(num);
  return { money, plain };
}

/** ₹11.22 Cr is 11,22,00,000 only to two decimals, so a rounded figure counts as the same figure. */
const near = (value: number, evidence: number[]) => evidence.some((n) => Math.abs(n - value) <= Math.max(0.01, Math.abs(n) * 0.006));

const allOf = (text: string) => {
  const { money, plain } = figures(text);
  return [...money, ...plain];
};

/** A money amount or a number of 10 or more that neither the user nor the conversation supplied. Small numbers are too often prose. */
export function hasUnsourcedFigures(reply: string, sources: string[]) {
  const evidence = sources.flatMap(allOf);
  const { money, plain } = figures(reply);
  return [...money, ...plain.filter((n) => n >= 10)].some((n) => !near(n, evidence));
}

// Words that start sentences or name the record type. Anything else capitalised must come from the tool's output.
const PROSE = new Set("you your yours we our the this that these those there here have has are is was were and but for with from by of in on at to as it its all any no not none some total overall currently current across only out which most orders order purchase value values status statuses breakdown summary vendor vendors supplier suppliers amount amounts count open opportunities opportunity deals deal pipeline stage stages cash receivables payables customers customer invoices invoice inventory stock products product low unlinked ledger posted".split(" "));

function isGrounded(reply: string, evidence: string, english: boolean) {
  const known = allOf(evidence);
  if (allOf(reply).some((n) => !near(n, known))) return false;
  if (!english) return true; // capitals mean names only in English ("Aapke paas…"); figures are still checked above
  const lower = evidence.toLowerCase();
  const names: string[] = reply.match(/\b[A-Z][a-z]{2,}\b/g) ?? [];
  return names.every((w) => PROSE.has(w.toLowerCase()) || lower.includes(w.toLowerCase()));
}

/** Rupee amounts in Indian digit grouping, however the model wrote them: ₹112,200,000 becomes ₹11,22,00,000. */
export const indianMoney = (reply: string) => reply.replace(/₹\s?(\d+(?:,\d+)*(?:\.\d+)?)/g, (_all, amount) => currency(Number(amount.replace(/,/g, ""))));

/**
 * A turn answered only by summary tools must state only what they returned, otherwise the tools' own wording replaces
 * the reply. Turns using record lookups pass through: there the model may legitimately total or compare rows.
 * shortcut: lookup turns aren't checked, extend once lookups carry totals the reply can be compared with.
 */
export function groundedReply(reply: string, work: { tool: string; result: unknown }[], question: string) {
  const reads = work.filter((w) => !(w.result as { proposedStep?: number })?.proposedStep);
  if (!reads.length || !reads.every((r) => SUMMARY_REPLY_TOOLS.has(r.tool))) return reply;
  // B18: with nothing in stock the figures must be stated exactly, so the model's wording can't drop one or imply health.
  const stock = reads.length === 1 && reads[0].tool === "inventory_summary" ? (reads[0].result as { rows?: Record<string, unknown>[] })?.rows?.[0] : undefined;
  if (stock && !stock.productCount) return summaryReply("inventory_summary", stock);
  if (isGrounded(reply, `${question} ${JSON.stringify(reads.map((r) => r.result))}`, detectLanguage(question).kind === "english")) return reply;
  const latest = new Map(reads.map((r) => [r.tool, (r.result as { rows?: Record<string, unknown>[] })?.rows?.[0]]));
  const replies = [...latest].flatMap(([tool, row]) => (row ? [summaryReply(tool, row)] : []));
  return replies.length ? replies.join("\n\n") : UNVERIFIED_REPLY;
}
