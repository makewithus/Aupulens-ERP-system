/**
 * §62.5.2 / §62.5.3 statement runs (D17(4)(5)(6)): generate a Schedule III balance sheet and profit
 * and loss for a tenant (entity scope = tenant), period and layout; store values, lineage, rounding and
 * validations S3-V-001 (unmapped accounts), S3-V-002 (balance sheet balances), S3-V-004 (SOCE ties to
 * the balance sheet) and S3-V-005 (cash flow ties). Statements: BS, P&L (with EPS when the run's facts give
 * the share count), cash flow (`cashFlow.ts`) and, for Division II, SOCE (`soce.ts`). DRAFT on demand (agents may generate); FINAL only through the
 * finalize route by a person, with no failed validation and an unchanged ledger.
 * Reporting-date reclassifications (§62.5.3 step 3, AC-COA-AD-03; `reclassify.ts`) use the run's facts:
 * current portions for split-by-maturity leaves, explanations for wrong-side balances (COA-AD-V04).
 * Notes (§62.1.6, `notes.ts`) add S3-V-006/010/011/015; a person approves each applicable note (approveRunNote).
 * A run with a failed validation is stored FAILED and never becomes FINAL (AC-GT-D-03).
 */
import crypto from "node:crypto";
import Account from "@/models/finance/Account";
import StatementRun, { STATEMENT_RUN_UNITS, type IStatementRun, type RunFacts, type RunFactsBase, type RunLine, type RunValidation, type StatementRunUnit } from "@/models/finance/StatementRun";
import { IND_AS_ONLY_CLASSES } from "@/lib/accounting/classes/registry";
import { getPack } from "@/lib/country-packs";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import type { AccountRoleId } from "@/lib/accounting/accountRoles";
import { resolveRoleAccounts } from "@/lib/accounting/accountRoles";
import type { TemplateLayoutId } from "@/lib/accounting/classes/registry";
import { fillCashFlow } from "./cashFlow";
import { ledgerRevision } from "./engine";
import { assertLayout, overridesInForce, tenantEntityId } from "./mappingVersions";
import { isDay, priorYear, type DayRange } from "./periods";
import { DEFAULT_RUN_UNIT, presentLines, roundSteps, UNIT_STEPS } from "./rounding";
import { reportingReclassifications, type ReclassResult } from "./reclassify";
import { isPartyControl, itemsForEntry, loadOpenItems } from "./openItems";
import { buildNotes, disclosureValidation, notesTemplate, type NoteDef } from "./notes";
import { Schedule3Error, loadPartyBalances, loadPeriodJournals, loadScheduleInputs } from "./scheduleInputs";
import { fillSoce, type SoceLine } from "./soce";
import { fillTemplate, templatesForLayout, type FilledLine, type FillResult } from "./templates";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

function parseFactsBase(raw: unknown, path: string): RunFactsBase {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Schedule3Error("INVALID_FACTS", 400, `${path} must be an object.`);
  const r = raw as Record<string, unknown>;
  const out: RunFactsBase = {};
  const byAccount = <T>(key: string, check: (v: unknown) => v is T, what: string): Record<string, T> | undefined => {
    if (r[key] === undefined) return undefined;
    if (typeof r[key] !== "object" || r[key] === null || Array.isArray(r[key])) throw new Schedule3Error("INVALID_FACTS", 400, `${path}.${key} must map account ids to ${what}.`);
    const entries = Object.entries(r[key] as Record<string, unknown>);
    for (const [id, v] of entries) {
      if (!OBJECT_ID.test(id) || !check(v)) throw new Schedule3Error("INVALID_FACTS", 400, `${path}.${key}.${id} must be ${what} for an account id.`);
    }
    return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) as Record<string, T>;
  };
  const portions = byAccount("currentPortions", (v): v is number => Number.isSafeInteger(v) && (v as number) >= 0, "a whole number of paise, 0 or more");
  if (portions) out.currentPortions = portions;
  const explanations = byAccount("explanations", (v): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 500, "a reason of 1 to 500 characters");
  if (explanations) out.explanations = explanations;
  for (const key of ["weightedAverageShares", "dilutedWeightedAverageShares"] as const) {
    if (r[key] === undefined) continue;
    if (!Number.isSafeInteger(r[key]) || (r[key] as number) <= 0) throw new Schedule3Error("INVALID_FACTS", 400, `${path}.${key} must be a whole number of shares above 0.`);
    out[key] = r[key] as number;
  }
  return out;
}

/** Notes facts: texts keyed by note, answers by questionnaire item, explanations by ratio, party id lists. */
function parseNoteFacts(r: Record<string, unknown>, facts: RunFacts) {
  const tpl = notesTemplate();
  const texts = (key: "disclosures" | "questionnaire" | "ratioExplanations", ids: string[], max: number) => {
    if (r[key] === undefined) return;
    if (typeof r[key] !== "object" || r[key] === null || Array.isArray(r[key])) throw new Schedule3Error("INVALID_FACTS", 400, `facts.${key} must be an object.`);
    const entries = Object.entries(r[key] as Record<string, unknown>);
    for (const [id, v] of entries) {
      if (!ids.includes(id) || typeof v !== "string" || !v.trim() || v.length > max) throw new Schedule3Error("INVALID_FACTS", 400, `facts.${key}.${id} must be text of 1 to ${max} characters for one of: ${ids.join(", ")}.`);
    }
    facts[key] = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>;
  };
  texts("disclosures", tpl.notes.map((n) => n.id), 5000);
  texts("questionnaire", tpl.questionnaire.map((q) => q.id), 1000);
  texts("ratioExplanations", [...new Set(Object.values(tpl.ratios).flat().map((x) => x.id))], 1000);
  for (const key of ["msmePartyIds", "disputedPartyIds"] as const) {
    if (r[key] === undefined) continue;
    const v = r[key];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !OBJECT_ID.test(x))) throw new Schedule3Error("INVALID_FACTS", 400, `facts.${key} must be a list of party ids.`);
    facts[key] = [...new Set(v as string[])].sort();
  }
}

/** Validates the person-given reporting facts of a run (trust boundary: request body). */
export function parseRunFacts(raw: unknown): RunFacts {
  const facts: RunFacts = parseFactsBase(raw, "facts");
  if (raw && typeof raw === "object") parseNoteFacts(raw as Record<string, unknown>, facts);
  const previous = parseFactsBase((raw as Record<string, unknown> | null | undefined)?.previous, "facts.previous");
  if (Object.keys(previous).length) facts.previous = previous;
  return facts;
}

function reclassValidations(r: ReclassResult): RunValidation[] {
  const out: RunValidation[] = [];
  if (r.unexplained.length) {
    out.push({ id: "COA-AD-V04", status: "warn", blocksFinal: true, message: `${r.unexplained.length} asset or liability account(s) are on the wrong side of their normal balance with no explanation; correct them or explain them before FINAL.`, accountIds: r.unexplained });
  } else {
    const n = r.reclassified.length;
    out.push({ id: "COA-AD-V04", status: "pass", message: n || r.explained.length ? `${n} wrong-side balance(s) reclassified to the other side, ${r.explained.length} explained.` : "No balance is on the wrong side of its normal balance.", ...(n ? { accountIds: r.reclassified.map((x) => x.accountId) } : {}) });
  }
  if (r.maturityInvalid.length) {
    out.push({ id: "MATURITY-SPLIT", status: "fail", message: "A current portion is larger than the balance or names an account that is not split by maturity.", accountIds: r.maturityInvalid });
  } else if (r.maturityMissing.length) {
    out.push({ id: "MATURITY-SPLIT", status: "warn", message: `${r.maturityMissing.length} borrowing, lease or provision balance(s) have no current portion; shown on their default side.`, accountIds: r.maturityMissing });
  }
  return out;
}

const LAYOUT_STANDARD: Record<string, string> = { "IN-S3-DIV2": "IND_AS", "IN-S3-DIV1": "IGAAP" };

function validationsFor(layoutId: string, bs: FillResult, pl: FillResult, cfErrors: string[]): RunValidation[] {
  const unmapped = [...new Set([...bs.unmappedAccountIds, ...bs.unplacedAccountIds, ...pl.unplacedAccountIds])];
  const totals = bs.lines.filter((l) => l.kind === "TOTAL");
  const balanced = totals.length === 2 && totals[0].amountMinor === totals[1].amountMinor;
  const out: RunValidation[] = [
    unmapped.length
      ? { id: "S3-V-001", status: "fail", message: `${unmapped.length} account(s) with a balance are not mapped to a statement line.`, accountIds: unmapped }
      : { id: "S3-V-001", status: "pass", message: "Every account with a balance is mapped." },
    balanced
      ? { id: "S3-V-002", status: "pass", message: "Total assets equal total equity and liabilities." }
      : { id: "S3-V-002", status: "fail", message: `Total assets ${(totals[0]?.amountMinor ?? 0) / 100} differ from total equity and liabilities ${(totals[1]?.amountMinor ?? 0) / 100}.` },
    cfErrors.length
      ? { id: "S3-V-005", status: "fail", message: cfErrors.join(" ") }
      : { id: "S3-V-005", status: "pass", message: "Opening cash plus the net change equals closing cash and cash equivalents." },
  ];
  const indAsOnly = [...new Set([...bs.indAsOnlyAccountIds, ...pl.indAsOnlyAccountIds])];
  if (layoutId === "IN-S3-DIV1" && indAsOnly.length) {
    out.push({ id: "DIV1-IND-AS-ONLY", status: "warn", message: `Ind AS-only accounts (${IND_AS_ONLY_CLASSES.join(", ")}) shown on their nearest Division I lines.`, accountIds: indAsOnly });
  }
  return out;
}

type Mapping = { version: number; overrides: Map<string, string> };

/** Steps 2-5 of §62.5.3 for one period: read, reclassify, fill BS/P&L/CF/SOCE, EPS (exact paise). */
async function computeSet(tenantId: string, layoutId: TemplateLayoutId, range: DayRange, mapping: Mapping, facts: RunFactsBase) {
  const templates = templatesForLayout(layoutId);
  const [inputs, journals] = await Promise.all([loadScheduleInputs(tenantId, range), loadPeriodJournals(tenantId, range)]);
  const perPartyClasses = new Set((templates.BS.wrongSide ?? []).filter((r) => r.perParty).flatMap((r) => r.classes));
  const partyBalances = await loadPartyBalances(tenantId, inputs.placements.filter((p) => p.classId && perPartyClasses.has(p.classId) && inputs.bs.get(p.accountId)).map((p) => p.accountId), range.to);
  const reclass = reportingReclassifications({ template: templates.BS, placements: inputs.placements, balances: inputs.bs, overrides: mapping.overrides, partyBalances, currentPortions: facts.currentPortions, explanations: facts.explanations });
  const bs = fillTemplate({ template: templates.BS, placements: inputs.placements, balances: inputs.bs, overrides: mapping.overrides, splits: reclass.splits });
  const pl = fillTemplate({ template: templates.PL, placements: inputs.placements, balances: inputs.pl, overrides: mapping.overrides });
  const amountOf = (lines: FilledLine[], id: string | undefined) => (id ? lines.find((l) => l.line_id === id)?.amountMinor ?? 0 : 0);
  const profitMinor = amountOf(pl.lines, templates.PL.profitLine);
  const eps = (shares?: number) => (shares ? roundSteps(profitMinor, shares) : null);
  for (const l of pl.lines) if (l.eps) l.amountMinor = eps(l.eps === "diluted" ? facts.dilutedWeightedAverageShares ?? facts.weightedAverageShares : facts.weightedAverageShares);

  const opening = new Map([...inputs.cfData].map(([id, v]) => [id, v.openingMinor]));
  const closing = new Map([...inputs.cfData].map(([id, v]) => [id, v.closingMinor]));
  const cf = fillCashFlow({ cf: templates.CF, bs: templates.BS, pl: templates.PL, placements: inputs.placements, overrides: mapping.overrides, journals, opening, closing });
  let soce: SoceLine[] | null = null;
  if (templates.SOCE) {
    const roles = templates.SOCE.columns.flatMap((c) => c.roles ?? []) as AccountRoleId[];
    const found = await resolveRoleAccounts(tenantId, roles, { persist: false });
    const roleAccounts = new Map([...found].filter(([, a]) => a).map(([r, a]) => [r as string, String(a!._id)]));
    soce = fillSoce({ template: templates.SOCE, pl: templates.PL, placements: inputs.placements, overrides: mapping.overrides, roleAccounts, opening, journals, profitMinor, ociMinor: amountOf(pl.lines, templates.PL.ociLine) });
  }
  return { templates, inputs, reclass, bs, pl, cf, soce, profitMinor, journals };
}

function soceValidation(soce: SoceLine[] | null, bs: FillResult, template: ReturnType<typeof templatesForLayout>): RunValidation[] {
  if (!soce || !template.SOCE) return [];
  const closing = soce.find((r) => r.kind === "CLOSING")!;
  const equityTotal = bs.lines.find((l) => l.line_id === template.SOCE!.equityLine)?.amountMinor ?? null;
  const problems: string[] = [];
  if (closing.amountMinor !== equityTotal) problems.push(`SOCE closing equity ${closing.amountMinor / 100} is not balance sheet total equity ${(equityTotal ?? 0) / 100}.`);
  for (const c of template.SOCE.columns.filter((x) => x.bsLine)) {
    const bsAmount = bs.lines.find((l) => l.line_id === c.bsLine)?.amountMinor ?? 0;
    if (closing.cells[c.id] !== bsAmount) problems.push(`SOCE ${c.label} ${closing.cells[c.id] / 100} is not the balance sheet line ${c.bsLine} ${bsAmount / 100}.`);
  }
  return [problems.length ? { id: "S3-V-004", status: "fail", message: problems.join(" ") } : { id: "S3-V-004", status: "pass", message: "SOCE closing balances equal the balance sheet equity lines." }];
}

function toRunLines(filled: FilledLine[], presented: Map<string, number | null>): RunLine[] {
  return filled.map((l) => ({
    lineId: l.line_id, label: l.label, parent: l.parent, level: l.level, kind: l.kind,
    ...(l.formula ? { formula: l.formula } : {}), ...(l.memo ? { memo: true } : {}),
    amountMinor: l.amountMinor, presented: presented.get(l.line_id) ?? null,
    ...(l.accounts ? { accounts: l.accounts } : {}),
  }));
}

/** SOCE cells rounded one by one; row totals are sums of the rounded cells. */
function presentSoce(rows: SoceLine[], unit: StatementRunUnit): RunLine[] {
  const { stepMinor, decimals } = UNIT_STEPS[unit];
  return rows.map((r) => {
    const presentedCells = Object.fromEntries(Object.entries(r.cells).map(([k, v]) => [k, roundSteps(v, stepMinor) / 10 ** decimals + 0]));
    const presented = Math.round(Object.values(presentedCells).reduce((s, x) => s + x, 0) * 10 ** decimals) / 10 ** decimals + 0;
    return { lineId: r.line_id, label: r.label, parent: null, level: 0, kind: r.kind, amountMinor: r.amountMinor, presented, cells: r.cells, presentedCells };
  });
}

export async function generateStatementRun(input: { tenantId: string; layoutId: string; from: string; to: string; unit?: string; facts?: unknown; userId: string }): Promise<IStatementRun> {
  const { tenantId, from, to, userId } = input;
  const layoutId = assertLayout(input.layoutId);
  if (!isDay(from) || !isDay(to) || from > to) throw new Schedule3Error("INVALID_PERIOD", 400, "from and to must be dates as YYYY-MM-DD, from not after to.");
  const unit = (input.unit ?? DEFAULT_RUN_UNIT) as StatementRunUnit;
  if (!STATEMENT_RUN_UNITS.includes(unit)) throw new Schedule3Error("INVALID_UNIT", 400, `unit must be one of ${STATEMENT_RUN_UNITS.join(", ")}.`);
  const facts = parseRunFacts(input.facts);

  const templates = templatesForLayout(layoutId);
  const resolved = await getPack(tenantId);
  const declared = new Set(resolved.pack.statementLayouts.map((l) => l.layoutId));
  const runTemplates = [templates.BS, templates.PL, templates.CF, ...(templates.SOCE ? [templates.SOCE] : [])];
  const missing = runTemplates.filter((t) => !declared.has(t.templateId));
  if (missing.length) {
    throw new Schedule3Error("LAYOUT_NOT_IN_PACK", 422, `The ${resolved.pack.packId} pack has no ${missing.map((t) => t.templateId).join(", ")} layout.`);
  }

  // shortcut: reads are separate queries, not one readConcern-snapshot session; the stored ledger revision lets finalize refuse a run whose ledger changed. Upgrade with the §37A snapshot reader.
  const mapping = await overridesInForce(tenantId, layoutId, to);
  const cy = await computeSet(tenantId, layoutId, { from, to }, mapping, facts);
  // §62.1.7: the previous year is always shown, under this run's mapping; if the mapping in force at its end
  // was another version, the lines it moves are listed in the reclassification note.
  const pyRange = priorYear({ from, to });
  const pyMapping = await overridesInForce(tenantId, layoutId, pyRange.to);
  const py = await computeSet(tenantId, layoutId, pyRange, mapping, facts.previous ?? {});
  const asReported = pyMapping.version !== mapping.version ? await computeSet(tenantId, layoutId, pyRange, pyMapping, facts.previous ?? {}) : null;

  const roundingLog: IStatementRun["roundingLog"] = [];
  const noteLines: NonNullable<IStatementRun["comparative"]["reclassificationNote"]>["lines"] = [];
  const statements: IStatementRun["statements"] = (["bs", "pl", "cf"] as const).map((key) => {
    const template = templates[key.toUpperCase() as "BS" | "PL" | "CF"];
    const filled = key === "cf" ? cy.cf.lines : cy[key].lines;
    const pyFilled = key === "cf" ? py.cf.lines : py[key].lines;
    const { presented, log } = presentLines(filled, unit);
    const pyPresented = presentLines(pyFilled, unit);
    roundingLog.push(...log.map((e) => ({ templateId: template.templateId, ...e })), ...pyPresented.log.map((e) => ({ templateId: template.templateId, column: "previous" as const, ...e })));
    if (asReported) {
      const was = key === "cf" ? asReported.cf.lines : asReported[key].lines;
      pyFilled.forEach((l, i) => {
        if (l.amountMinor !== was[i].amountMinor) noteLines.push({ templateId: template.templateId, lineId: l.line_id, label: l.label, asReportedMinor: was[i].amountMinor, reclassifiedMinor: l.amountMinor });
      });
    }
    const lines = toRunLines(filled, presented).map((l, i) => ({ ...l, previous: { amountMinor: pyFilled[i].amountMinor, presented: pyPresented.presented.get(pyFilled[i].line_id) ?? null } }));
    return { templateId: template.templateId, statement: template.statement, lines };
  });
  if (cy.soce && py.soce && templates.SOCE) {
    const pySoce = presentSoce(py.soce, unit);
    const lines = presentSoce(cy.soce, unit).map((l, i) => ({ ...l, previous: { amountMinor: pySoce[i].amountMinor, presented: pySoce[i].presented, cells: pySoce[i].cells, presentedCells: pySoce[i].presentedCells } }));
    statements.push({ templateId: templates.SOCE.templateId, statement: "SOCE", columns: templates.SOCE.columns.map((c) => ({ id: c.id, label: c.label })), lines });
  }
  const comparative: IStatementRun["comparative"] = {
    period: pyRange,
    mappingVersionAtPeriodEnd: pyMapping.version,
    reclassificationNote: asReported ? { fromMappingVersion: pyMapping.version, toMappingVersion: mapping.version, lines: noteLines } : null,
  };
  const notesTpl = notesTemplate(resolved.pack.packId);
  const ageingClasses = new Set((notesTpl.notes as NoteDef[]).filter((d) => d.kind === "ageing").flatMap((d) => d.classes ?? []));
  const ageingAccounts = [...new Set(cy.bs.lines.flatMap((l) => (l.accounts ?? []).filter((a) => a.classId && ageingClasses.has(a.classId)).map((a) => a.accountId)))];
  const noteSubtypes = [...new Set((notesTpl.notes as NoteDef[]).flatMap((d) => d.subtypes ?? []))];
  const [openItems, subtypeDocs] = await Promise.all([
    loadOpenItems(tenantId, ageingAccounts, to),
    noteSubtypes.length ? Account.find({ tenantId, subtype: { $in: noteSubtypes } }, "subtype").lean<Array<{ _id: unknown; subtype: string }>>() : [],
  ]);
  const built = buildNotes({
    layoutId, to, standard: resolved.selection.accountingStandard, placements: cy.inputs.placements,
    subtypes: new Map(subtypeDocs.map((a) => [String(a._id), a.subtype] as [string, string])),
    bs: cy.inputs.bs, pl: cy.inputs.pl, opening: new Map([...cy.inputs.cfData].map(([id, v]) => [id, v.openingMinor])), journals: cy.journals,
    bsLines: cy.bs.lines, plLines: cy.pl.lines, pyBsLines: py.bs.lines, pyPlLines: py.pl.lines, openItems, facts,
  }, resolved.pack.packId);
  const notes = built.notes;
  const validations = [...validationsFor(layoutId, cy.bs, cy.pl, cy.cf.errors), ...soceValidation(cy.soce, cy.bs, templates), ...reclassValidations(cy.reclass), ...built.validations];
  const valuesHash = crypto.createHash("sha256").update(JSON.stringify({ statements, validations, roundingLog, comparative, notes })).digest("hex");

  const doc = await StatementRun.create({
    tenantId,
    entityId: tenantEntityId(tenantId),
    layoutId,
    period: { from, to },
    packId: resolved.pack.packId,
    packVersion: resolved.selection.version,
    accountingStandard: resolved.selection.accountingStandard,
    statutory: resolved.selection.accountingStandard === LAYOUT_STANDARD[layoutId],
    templates: [...runTemplates, notesTpl].map((t) => ({ templateId: t.templateId, version: t.version })),
    mappingVersion: mapping.version,
    unit,
    facts,
    comparative,
    ledgerRevision: cy.inputs.ledgerRevision,
    source: cy.inputs.source,
    statements,
    roundingLog,
    validations,
    notes,
    valuesHash,
    status: validations.some((v) => v.status === "fail") ? "FAILED" : "DRAFT",
    createdBy: userId,
  });
  return doc.toObject();
}

export async function getStatementRun(tenantId: string, runId: string): Promise<IStatementRun> {
  if (!/^[a-f0-9]{24}$/i.test(runId)) throw new Schedule3Error("RUN_NOT_FOUND", 404, "Statement run not found.");
  const run = await StatementRun.findOne({ _id: runId, tenantId }).lean<IStatementRun | null>();
  if (!run) throw new Schedule3Error("RUN_NOT_FOUND", 404, "Statement run not found.");
  return run;
}

export async function listStatementRuns(tenantId: string) {
  return StatementRun.find({ tenantId, entityId: tenantEntityId(tenantId) })
    .select("layoutId period unit status mappingVersion statutory validations createdBy createdAt finalizedBy finalizedAt")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
}

/** FINAL by a person (the finalize route): no failed validation and the ledger unchanged since generation. */
export async function finalizeStatementRun(input: { tenantId: string; runId: string; userId: string }) {
  const run = await getStatementRun(input.tenantId, input.runId);
  if (run.status === "FINAL") throw new Schedule3Error("ALREADY_FINAL", 409, "This statement run is already FINAL.");
  // AC-GT-D-03: a FAILED run is never finalised; the failed checks are named below.
  const failed = run.validations.filter((v) => v.status === "fail").map((v) => v.id);
  if (failed.length) throw new Schedule3Error("VALIDATION_FAILED", 422, `Fix ${failed.join(", ")} and generate again before marking FINAL.`);
  // S3-V-015 is read from the notes themselves, so a concurrent approval can never leave it stale.
  const blocking = run.validations.filter((v) => v.blocksFinal && v.id !== "S3-V-015").map((v) => v.id);
  if ((run.notes ?? []).some((n) => n.applicable && !n.approvedBy)) blocking.push("S3-V-015");
  if (blocking.length) throw new Schedule3Error("VALIDATION_BLOCKS_FINAL", 422, `${blocking.join(", ")} must be resolved (or explained in the run's facts) before marking FINAL.`);
  const now = await ledgerRevision(input.tenantId, await isLedgerV2Reports(input.tenantId));
  if (now !== run.ledgerRevision) throw new Schedule3Error("STALE_RUN", 409, "The ledger changed after this run was generated; generate it again.");
  const updated = await StatementRun.findOneAndUpdate(
    { _id: input.runId, tenantId: input.tenantId, status: "DRAFT" },
    { $set: { status: "FINAL", finalizedBy: input.userId, finalizedAt: new Date() } },
    { new: true },
  ).lean();
  if (!updated) throw new Schedule3Error("ALREADY_FINAL", 409, "This statement run is already FINAL.");
  return updated;
}

/** S3-V-015: a person approves one applicable note of a DRAFT run (its text or answers must be in the run's facts). */
export async function approveRunNote(input: { tenantId: string; runId: string; noteId: string; userId: string }) {
  const run = await getStatementRun(input.tenantId, input.runId);
  if (run.status !== "DRAFT") throw new Schedule3Error("RUN_NOT_DRAFT", 409, `Notes of a ${run.status} run cannot be approved.`);
  const note = (run.notes ?? []).find((n) => n.noteId === input.noteId && n.applicable);
  if (!note) throw new Schedule3Error("NOTE_NOT_FOUND", 404, `Note ${input.noteId} does not apply to this run.`);
  if (note.needsInput) throw new Schedule3Error("NOTE_NEEDS_INPUT", 422, `Note ${input.noteId} needs its text or answers in the run's facts; generate the run again with them.`);
  if (!note.approvedBy) {
    const res = await StatementRun.updateOne(
      { _id: input.runId, tenantId: input.tenantId, status: "DRAFT" },
      { $set: { "notes.$[n].approvedBy": input.userId, "notes.$[n].approvedAt": new Date() } },
      { arrayFilters: [{ "n.noteId": input.noteId, "n.approvedBy": null }] },
    );
    if (!res.matchedCount) throw new Schedule3Error("RUN_NOT_DRAFT", 409, "This run is no longer a DRAFT.");
  }
  const fresh = await getStatementRun(input.tenantId, input.runId);
  const validations = fresh.validations.map((v) => (v.id === "S3-V-015" ? disclosureValidation(fresh.notes) : v));
  await StatementRun.updateOne({ _id: input.runId, tenantId: input.tenantId, status: "DRAFT" }, { $set: { validations } });
  return { ...fresh, validations };
}

/** §62.5.2 trace: a line's formula operands or mapped accounts, with links to the account ledger and ACC-13 drill. */
export async function traceStatementLine(tenantId: string, runId: string, lineId: string) {
  const run = await getStatementRun(tenantId, runId);
  for (const s of run.statements) {
    const line = s.lines.find((l) => l.lineId === lineId);
    if (!line) continue;
    const operands = line.formula
      ? [...line.formula.matchAll(/([+-])?\s*(sum\(([^)]+)\)|[A-Z0-9.]+)/g)].flatMap((m) => {
          const ids = m[3]
            ? s.lines.filter((l) => l.parent === m[3] && (l.kind === "LEAF" || l.kind === "SUBTOTAL") && !l.memo && !l.formula?.includes(`sum(${m[3]})`)).map((l) => l.lineId)
            : [m[2]];
          return ids.map((id) => {
            const op = s.lines.find((l) => l.lineId === id)!;
            return { lineId: id, label: op.label, sign: m[1] === "-" ? -1 : 1, amountMinor: op.amountMinor };
          });
        })
      : [];
    const ledgerRange = s.statement === "BS" ? `to=${run.period.to}` : `from=${run.period.from}&to=${run.period.to}`;
    // AC-GT-D-04: receivable / payable control accounts trace on to their open items at the period end and each item's source document.
    const control = s.statement === "BS" ? (line.accounts ?? []).filter((a) => isPartyControl(a.classId)) : [];
    const items = control.length ? await loadOpenItems(tenantId, [...new Set(control.map((a) => a.accountId))], run.period.to) : [];
    const openItems = control.flatMap((a) =>
      itemsForEntry(items, a).map((i) => ({
        accountId: i.accountId, partyId: i.partyId, date: i.day, openMinor: i.openMinor, journalId: i.journalId,
        journalUrl: `/api/finance/journals/${i.journalId}`,
        sourceUrl: i.sourceId ? `/api/finance/sources/${i.origin ?? "manual"}/${i.sourceId}` : null,
      })),
    );
    return {
      runId: String(run._id),
      templateId: s.templateId,
      line: { lineId: line.lineId, label: line.label, kind: line.kind, amountMinor: line.amountMinor, presented: line.presented, unit: UNIT_STEPS[run.unit].label },
      lineage: { mappingVersion: run.mappingVersion, ledgerRevision: run.ledgerRevision, source: run.source, period: run.period },
      operands,
      accounts: (line.accounts ?? []).map((a) => ({ ...a, ledgerUrl: `/api/finance/accounting/accounts/${a.accountId}/ledger?${ledgerRange}` })),
      ...(control.length ? { openItems } : {}),
    };
  }
  throw new Schedule3Error("LINE_NOT_FOUND", 404, `Line ${lineId} is not in this run.`);
}
