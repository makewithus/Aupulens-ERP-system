/**
 * §62.1.6 Schedule III notes for a statement run (template `packs/in/templates/IN-S3-NOTES.json`, Verify):
 * applicability per note, ledger-filled notes (ageing from open items at the period end, movements,
 * breakdowns with the other-expenses disclosure threshold from classificationRules), person-written notes
 * (texts in the run's facts) and the additional regulatory information (questionnaire + ratios).
 * Validations: S3-V-006 ageing notes equal their statement lines, S3-V-010 questionnaire complete,
 * S3-V-011 ratio changes above the threshold explained, S3-V-015 every applicable note approved by a person.
 * Pure: the run loads the inputs (`statementRuns.ts`).
 * shortcut: notes carry the current year in exact paise only (ratios carry both years); add previous-year
 * note columns and run-unit rounding when the notes screen is built.
 */
import type { RunFacts, RunNote, RunValidation } from "@/models/finance/StatementRun";
import { getAccountClass, isAccountClassId, type TemplateLayoutId } from "@/lib/accounting/classes/registry";
import { classificationRules } from "@/lib/accounting/classes/classificationRules";
import { listNoteTemplates } from "./templates";
import type { FilledLine } from "./templates";
import { daysBetween, itemsForEntry, type OpenItem } from "./openItems";
import type { Placement } from "./placement";

export type NotesTemplate = ReturnType<typeof listNoteTemplates>[number];
export type NoteDef = NotesTemplate["notes"][number] & { classes?: string[]; subtypes?: string[]; ageing?: "receivables" | "payables"; person?: boolean; msme?: boolean; threshold?: boolean };

export const notesTemplate = (packId = "IN"): NotesTemplate => {
  const t = listNoteTemplates().find((x) => x.packId === packId);
  if (!t) throw new Error(`No notes template for pack ${packId}.`);
  return t;
};

export type NotesInput = {
  layoutId: TemplateLayoutId;
  to: string;
  standard: string;
  placements: Array<Pick<Placement, "accountId" | "code" | "name" | "classId" | "element">>;
  /** accountId → stored subtype, for notes that select by subtype (ROU). */
  subtypes: Map<string, string>;
  /** Debit-positive paise: closing at `to`, movement in the period, opening at the period start. */
  bs: Map<string, number>;
  pl: Map<string, number>;
  opening: Map<string, number>;
  journals: Array<Array<{ accountId: string; minor: number }>>;
  bsLines: FilledLine[];
  plLines: FilledLine[];
  pyBsLines: FilledLine[];
  pyPlLines: FilledLine[];
  openItems: OpenItem[];
  facts: RunFacts;
};

const normalSign = (classId: string | null) => (classId && isAccountClassId(classId) && getAccountClass(classId).normalBalance === "CREDIT" ? -1 : 1);
const classesOf = (d: NoteDef) => new Set(d.classes ?? []);

/** Accounts a note covers: by class, plus any stored subtype it names. */
function accountsFor(d: NoteDef, input: NotesInput) {
  const cls = classesOf(d);
  return input.placements.filter((p) => (p.classId && cls.has(p.classId)) || (d.subtypes ?? []).includes(input.subtypes.get(p.accountId) ?? ""));
}

/** Line formulas of ratios: line ids joined by + and -. */
function evalLines(formula: string, lines: FilledLine[]): number {
  let total = 0;
  for (const m of formula.matchAll(/([+-])?\s*([A-Za-z0-9.]+)/g)) total += (m[1] === "-" ? -1 : 1) * (lines.find((l) => l.line_id === m[2])?.amountMinor ?? 0);
  return total;
}

const ratio = (num: number, den: number, percent?: boolean) => (den === 0 ? null : Math.round(((num / den) * (percent ? 100 : 1)) * 100) / 100);

/** Entries of the run's balance sheet lines for a note's classes, not the reclassified ones (those sit on their own lines). */
function lineEntries(classes: Set<string>, lines: FilledLine[]) {
  return lines.flatMap((l) => (l.accounts ?? []).filter((a) => a.classId && classes.has(a.classId) && !a.reclass).map((a) => ({ ...a, lineId: l.line_id })));
}

export function buildNotes(input: NotesInput, packId = "IN"): { notes: RunNote[]; validations: RunValidation[] } {
  const tpl = notesTemplate(packId);
  const facts = input.facts;
  const text = (id: string) => facts.disclosures?.[id] ?? null;
  const nonZero = (m: Map<string, number>, accounts: Array<{ accountId: string }>) => accounts.some((a) => (m.get(a.accountId) ?? 0) !== 0);
  const plTotal = (classes: string[]) => input.placements.filter((p) => p.classId && classes.includes(p.classId)).reduce((s, p) => s + (input.pl.get(p.accountId) ?? 0), 0);
  const notes: RunNote[] = [];
  const ageingProblems: string[] = [];
  let msmeDueMinor = 0;
  const msmeParties = new Set(facts.msmePartyIds ?? []);
  const disputed = new Set(facts.disputedPartyIds ?? []);

  const applies = (d: NoteDef): boolean => {
    const a = d.applies as { always?: boolean; balance?: string[]; pl?: string[]; standard?: string; namePattern?: string; subtypes?: string[]; given?: boolean; msme?: boolean; csr?: boolean };
    if (a.standard && a.standard !== input.standard) return false;
    if (a.always) return true;
    if (a.given) return Boolean(text(d.id));
    if (a.msme) return msmeDueMinor !== 0 || msmeParties.size > 0;
    if (a.csr) {
      const equity = -input.placements.filter((p) => p.element && ["EQUITY", "INCOME", "EXPENSE"].includes(p.element)).reduce((s, p) => s + (input.bs.get(p.accountId) ?? 0), 0);
      const turnover = -plTotal(["revenue"]);
      const profit = -input.placements.filter((p) => p.element === "INCOME" || p.element === "EXPENSE").reduce((s, p) => s + (input.pl.get(p.accountId) ?? 0), 0);
      return equity >= tpl.csr.netWorthMinor || turnover >= tpl.csr.turnoverMinor || profit >= tpl.csr.netProfitMinor;
    }
    const re = a.namePattern ? new RegExp(a.namePattern, "i") : null;
    const bal = input.placements.filter((p) => ((p.classId && a.balance?.includes(p.classId)) || (a.subtypes ?? []).includes(input.subtypes.get(p.accountId) ?? "")) && (!re || re.test(p.name)));
    if (nonZero(input.bs, bal)) return true;
    return Boolean(a.pl && nonZero(input.pl, input.placements.filter((p) => p.classId && a.pl!.includes(p.classId))));
  };

  // Ageing notes first: the MSME note and its applicability read the trade payables split.
  const defs = (tpl.notes as NoteDef[]).slice().sort((x, y) => Number(y.kind === "ageing") - Number(x.kind === "ageing"));
  for (const d of defs) {
    const base: RunNote = { noteId: d.id, title: d.title, kind: d.kind, applicable: false, needsInput: false, approvedBy: null, approvedAt: null };
    if (!applies(d)) {
      notes.push(base);
      continue;
    }
    const note: RunNote = { ...base, applicable: true };
    if (d.kind === "person" || d.person) {
      note.text = text(d.id);
      note.needsInput = !note.text;
    }
    if (d.kind === "ageing") {
      const buckets = tpl.ageing[d.ageing!];
      const columns = d.msme ? ["msme", "others", "disputed_msme", "disputed_others"] : ["undisputed", "disputed"];
      const rows = buckets.map((b) => ({ label: b.label, values: Object.fromEntries(columns.map((c) => [c, 0])) as Record<string, number> }));
      const entries = lineEntries(classesOf(d), input.bsLines);
      let noteTotal = 0;
      for (const e of entries) {
        const n = normalSign(e.classId);
        const onMsmeLine = tpl.msmeLines.includes(e.lineId);
        for (const i of itemsForEntry(input.openItems, e)) {
          const days = daysBetween(i.day, input.to);
          const at = buckets.findIndex((b) => b.maxDays === null || days <= b.maxDays);
          const isDisputed = Boolean(i.partyId && disputed.has(i.partyId));
          const isMsme = onMsmeLine || Boolean(i.partyId && msmeParties.has(i.partyId));
          const col = d.msme ? `${isDisputed ? "disputed_" : ""}${isMsme ? "msme" : "others"}` : isDisputed ? "disputed" : "undisputed";
          rows[at].values[col] += i.openMinor * n;
          noteTotal += i.openMinor * n;
          if (d.msme && isMsme) msmeDueMinor += i.openMinor * n;
        }
      }
      const lineTotal = entries.reduce((s, e) => s + e.amountMinor, 0);
      if (noteTotal !== lineTotal) ageingProblems.push(`${d.id} ${d.title}: ageing ${noteTotal / 100} differs from the statement lines ${lineTotal / 100}.`);
      Object.assign(note, { columns, rows, totalMinor: noteTotal });
    } else if (d.kind === "movement") {
      const columns = ["opening", "additions", "deductions", "other", "closing"];
      const legs = new Map<string, { up: number; down: number }>();
      for (const j of input.journals) for (const l of j) {
        const m = legs.get(l.accountId) ?? { up: 0, down: 0 };
        if (l.minor > 0) m.up += l.minor;
        else m.down -= l.minor;
        legs.set(l.accountId, m);
      }
      const rows = accountsFor(d, input).flatMap((p) => {
        const n = normalSign(p.classId);
        const opening = (input.opening.get(p.accountId) ?? 0) * n;
        const closing = (input.bs.get(p.accountId) ?? 0) * n;
        const m = legs.get(p.accountId) ?? { up: 0, down: 0 };
        const [additions, deductions] = n === 1 ? [m.up, m.down] : [m.down, m.up];
        // "other" is what the period journals do not explain (the year-end close, which runs keep out of period journals).
        const values = { opening, additions, deductions, other: closing - opening - additions + deductions, closing };
        return Object.values(values).some((v) => v !== 0) ? [{ label: `${p.code} ${p.name}`, accountId: p.accountId, values }] : [];
      });
      Object.assign(note, { columns, rows, totalMinor: rows.reduce((s, r) => s + r.values.closing, 0) });
    } else if (d.kind === "breakdown") {
      const rows: Array<{ label: string; accountId?: string; values: { amount: number } }> = accountsFor(d, input)
        .map((p) => ({ label: `${p.code} ${p.name}`, accountId: p.accountId, values: { amount: (input.pl.get(p.accountId) ?? 0) * normalSign(p.classId) } }))
        .filter((r) => r.values.amount !== 0)
        .sort((x, y) => x.label.localeCompare(y.label));
      let shown = rows;
      if (d.threshold) {
        // §62.3.4: items above the disclosure threshold (classificationRules, Verify) shown separately, the rest as miscellaneous.
        const rule = classificationRules(packId).disclosure.otherExpensesItem;
        const limit = Math.max(Math.round((-plTotal(["revenue"]) * rule.revenuePercent) / 100), rule.floorMinor);
        shown = rows.filter((r) => Math.abs(r.values.amount) > limit);
        const misc = rows.filter((r) => Math.abs(r.values.amount) <= limit).reduce((s, r) => s + r.values.amount, 0);
        if (misc) shown.push({ label: "Miscellaneous expenses", values: { amount: misc } });
        note.thresholdMinor = limit;
      }
      Object.assign(note, { columns: ["amount"], rows: shown, totalMinor: rows.reduce((s, r) => s + r.values.amount, 0) });
    } else if (d.kind === "msme") {
      Object.assign(note, { columns: ["amount"], rows: [{ label: "Principal amount due to micro and small enterprises at the period end", values: { amount: msmeDueMinor } }], totalMinor: msmeDueMinor });
    } else if (d.kind === "regulatory") {
      const answers = facts.questionnaire ?? {};
      note.questionnaire = tpl.questionnaire.map((q) => ({ id: q.id, label: q.label, answer: answers[q.id] ?? null }));
      const defsR = (tpl.ratios as Record<string, Array<{ id: string; label: string; num: string; den: string; percent?: boolean }>>)[input.layoutId] ?? [];
      note.ratios = defsR.map((r) => {
        const current = ratio(evalLines(r.num, [...input.bsLines, ...input.plLines]), evalLines(r.den, [...input.bsLines, ...input.plLines]), r.percent);
        const previous = ratio(evalLines(r.num, [...input.pyBsLines, ...input.pyPlLines]), evalLines(r.den, [...input.pyBsLines, ...input.pyPlLines]), r.percent);
        const changePercent = current !== null && previous ? Math.round(((current - previous) / Math.abs(previous)) * 10_000) / 100 : null;
        return { id: r.id, label: r.label, current, previous, changePercent, explanation: facts.ratioExplanations?.[r.id] ?? null };
      });
      note.needsInput = note.questionnaire.some((q) => !q.answer);
    }
    notes.push(note);
  }
  notes.sort((x, y) => x.noteId.localeCompare(y.noteId));

  const regulatory = notes.find((n) => n.kind === "regulatory" && n.applicable);
  const unanswered = (regulatory?.questionnaire ?? []).filter((q) => !q.answer).map((q) => q.id);
  const unexplained = (regulatory?.ratios ?? []).filter((r) => r.changePercent !== null && Math.abs(r.changePercent) > tpl.ratioChangePercent && !r.explanation).map((r) => r.id);
  const validations: RunValidation[] = [
    ageingProblems.length ? { id: "S3-V-006", status: "fail", message: ageingProblems.join(" ") } : { id: "S3-V-006", status: "pass", message: "Every ageing note equals its statement lines." },
    unanswered.length
      ? { id: "S3-V-010", status: "warn", blocksFinal: true, message: `The regulatory questionnaire has ${unanswered.length} unanswered item(s): ${unanswered.join(", ")}. Answer each (nil where not applicable) in the run's facts.` }
      : { id: "S3-V-010", status: "pass", message: "The regulatory questionnaire is complete." },
    unexplained.length
      ? { id: "S3-V-011", status: "warn", blocksFinal: true, message: `Ratio(s) changed by more than ${tpl.ratioChangePercent}% with no explanation: ${unexplained.join(", ")}.` }
      : { id: "S3-V-011", status: "pass", message: `Every ratio change above ${tpl.ratioChangePercent}% is explained.` },
    disclosureValidation(notes),
  ];
  return { notes, validations };
}

/** S3-V-015: every applicable note approved by a person (recomputed when a note is approved). */
export function disclosureValidation(notes: RunNote[]): RunValidation {
  const pending = notes.filter((n) => n.applicable && !n.approvedBy);
  if (!pending.length) return { id: "S3-V-015", status: "pass", message: "Every required disclosure is approved." };
  const input = pending.filter((n) => n.needsInput).map((n) => n.noteId);
  return {
    id: "S3-V-015", status: "warn", blocksFinal: true,
    message: `${pending.length} required disclosure(s) await approval: ${pending.map((n) => n.noteId).join(", ")}.${input.length ? ` ${input.join(", ")} need text or answers in the run's facts first.` : ""}`,
  };
}
