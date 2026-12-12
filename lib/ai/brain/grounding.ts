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
const PROSE = new Set("you your yours we our the this that these those there here have has are is was were and but for with from by of in on at to as it its all any no not none some total overall currently current across only out which most orders order purchase value values status statuses breakdown summary vendor vendors supplier suppliers amount amounts count open opportunities opportunity deals deal pipeline stage stages cash receivables payables customers customer invoices invoice inventory stock products product low unlinked ledger posted net difference position minus".split(" "));

function isGrounded(reply: string, evidence: string, english: boolean, derived: number[] = []) {
  const known = [...allOf(evidence), ...derived];
  if (allOf(reply).some((n) => !near(n, known))) return false;
  if (!english) return true; // capitals mean names only in English ("Aapke paas…"); figures are still checked above
  const lower = evidence.toLowerCase();
  const names: string[] = reply.match(/\b[A-Z][a-z]{2,}\b/g) ?? [];
  return names.every((w) => PROSE.has(w.toLowerCase()) || lower.includes(w.toLowerCase()));
}

/** Rupee amounts in Indian digit grouping, however the model wrote them: ₹112,200,000 becomes ₹11,22,00,000, and ₹-107,500 becomes -₹1,07,500. */
export const indianMoney = (reply: string) => reply.replace(/₹\s?([-−]\s?)?(\d+(?:,\d+)*(?:\.\d+)?)/g, (_all, minus, amount) => `${minus ? "-" : ""}${currency(Number(amount.replace(/,/g, "")))}`);

type Work = { tool: string; result: unknown }[];
type Result = { entity?: string; total?: number; sum?: number; note?: string; disclosure?: string; rows?: Record<string, unknown>[] };
const readsOf = (work: Work) => work.filter((w) => !(w.result as { proposedStep?: number })?.proposedStep);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Reported beside receivables and payables, never added to them: a reply may state these, but not derive anything from them. */
const REPORTED_APART = new Set(["financeInvoiceReceivables", "ledgerReceivables", "ledgerPayables"]);

/** Money the model may fairly work out itself: a column's total, the average a sum covers, and the sum or difference of two headline figures. */
function derivedMoney(reads: Work) {
  const headline: number[] = [];
  const averages: number[] = [];
  for (const { result } of reads) {
    const { rows = [], sum, total } = (result ?? {}) as Result;
    if (isNumber(sum)) headline.push(sum);
    if (isNumber(sum) && total) averages.push(sum / total);
    const columns = new Map<string, number>();
    for (const row of rows) for (const [key, value] of Object.entries(row)) if (isNumber(value) && !REPORTED_APART.has(key)) columns.set(key, (columns.get(key) ?? 0) + value);
    headline.push(...columns.values());
  }
  return [...headline, ...averages, ...headline.flatMap((a, i) => headline.slice(i + 1).flatMap((b) => [a + b, a - b, b - a]))];
}

/**
 * PLT-11 figure check (CM03 p. 15): a turn that used an Aupulens module tool must take every number it states
 * from the results (or the user/conversation, or a total/difference of them), counts and quantities included.
 * shortcut: older lookup tools keep the money-only check below; widen the set as their replies are pinned in tests.
 */
export const FIGURE_CHECKED_TOOLS = new Set(["get_stock", "get_open_orders", "get_party_360", "get_employee", "get_project_status", "search_index"]);

/** INV-0042, PO/2026/0001, QUO-000001: a document number is a record, so it must come from somewhere. */
const RECORD_NUMBER = /\b(?!(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|FY)\b)[A-Z]{2,5}[-/]\d[\w/-]*/g;

/**
 * Does a lookup turn's reply state only amounts and record numbers that the results, the user or the conversation
 * supplied, or that follow directly from them? Summary-only turns have their own, stricter check in groundedReply.
 * shortcut: names and counts aren't compared because prose and derived counts ("3 of them overdue") read like facts, extend if Preview shows invented names.
 */
export function lookupReplyGrounded(reply: string, work: Work, sources: string[]) {
  const reads = readsOf(work);
  if (!reads.length || reads.every((r) => SUMMARY_REPLY_TOOLS.has(r.tool))) return true;
  const text = [...sources, JSON.stringify(reads.map((r) => r.result))].join(" ");
  const lower = text.toLowerCase();
  if ([...reply.matchAll(RECORD_NUMBER)].some(([number]) => !lower.includes(number.toLowerCase()))) return false;
  const known = allOf(text);
  const { money, plain } = figures(reply);
  // Small numbers stay allowed: they are too often prose ("2 of them", "3 steps"), as in hasUnsourcedFigures.
  const checked = reads.some((r) => FIGURE_CHECKED_TOOLS.has(r.tool)) ? [...money, ...plain.filter((n) => n >= 10)] : money;
  const unknown = checked.filter((n) => !near(n, known));
  if (!unknown.length) return true;
  // Tighter than `near`: with this many combinations a wide margin would let almost any figure through.
  const derived = derivedMoney(reads);
  return unknown.every((n) => derived.some((d) => Math.abs(d - n) <= Math.max(1, Math.abs(d) * 0.0005)));
}

/** Receivables minus payables, the one sum a summary turn may state. Cash, ledger and Finance invoice figures stay out: they are never combined with these. */
function netPosition(reads: Work) {
  const row = (reads.findLast((r) => r.tool === "finance_position")?.result as Result | undefined)?.rows?.[0];
  return isNumber(row?.receivables) && isNumber(row?.payables) ? [Math.abs(row.receivables - row.payables)] : [];
}

/** A fallback built from the reads that worked has to say which ones didn't. A tool that worked on a later try doesn't count. */
function failureNote(reads: Work) {
  const latest = new Map(reads.map((r) => [r.tool, r.result as { error?: string }]));
  const failed = [...latest].filter(([, result]) => result?.error).map(([tool]) => tool.replaceAll("_", " "));
  return failed.length ? `\n\nI couldn't read ${failed.join(", ")}, so that part is missing.` : "";
}

/** Adds what a result says must accompany it, unless the reply already has it word for word. */
function withDisclosures(reply: string, reads: Work) {
  const missing = [...new Set(reads.flatMap((r) => (r.result as Result | undefined)?.disclosure ?? []))].filter((d) => !reply.includes(d));
  return missing.length ? `${reply}\n\n${missing.join("\n")}` : reply;
}

/** The records as stored, for when the model's wording can't be trusted. Link ids are left out: users see names. */
function recordsReply(reads: Work) {
  const parts = reads.flatMap(({ result }) => {
    const { entity, total, sum, rows = [], note } = (result ?? {}) as Result;
    if (!entity) return [];
    const lines = rows.map((row) => `- ${Object.entries(row).filter(([k, v]) => k !== "id" && !k.endsWith("Id") && (typeof v === "string" || isNumber(v))).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
    return [[`${entity.replaceAll("_", " ")}: ${total ?? rows.length} record(s)${total !== 0 && isNumber(sum) ? `, total ${currency(sum)}` : ""}`, ...(note ? [note] : []), ...lines].join("\n")];
  });
  return parts.length ? `I couldn't confirm my summary against your records, so here is what they show:\n\n${parts.join("\n\n")}${failureNote(reads)}` : UNVERIFIED_REPLY;
}

/** A turn answered only by summary tools must state only what they returned, otherwise the tools' own wording replaces the reply. A lookup turn that fails lookupReplyGrounded shows the records themselves. */
export function groundedReply(reply: string, work: Work, question: string, sources: string[] = [question]) {
  const reads = readsOf(work);
  if (!reads.length) return reply;
  if (!reads.every((r) => SUMMARY_REPLY_TOOLS.has(r.tool))) return withDisclosures(lookupReplyGrounded(reply, work, sources) ? reply : recordsReply(reads), reads);
  // B18: with nothing in stock the figures must be stated exactly, so the model's wording can't drop one or imply health.
  const stock = reads.length === 1 && reads[0].tool === "inventory_summary" ? (reads[0].result as { rows?: Record<string, unknown>[] })?.rows?.[0] : undefined;
  if (stock && !stock.productCount) return summaryReply("inventory_summary", stock);
  if (isGrounded(reply, `${question} ${JSON.stringify(reads.map((r) => r.result))}`, detectLanguage(question).kind === "english", netPosition(reads))) return reply;
  const latest = new Map(reads.map((r) => [r.tool, (r.result as { rows?: Record<string, unknown>[] })?.rows?.[0]]));
  const replies = [...latest].flatMap(([tool, row]) => (row ? [summaryReply(tool, row)] : []));
  return replies.length ? `${replies.join("\n\n")}${failureNote(reads)}` : UNVERIFIED_REPLY;
}
