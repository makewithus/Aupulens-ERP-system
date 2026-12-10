/**
 * §62.5.2 / §62.5.3 statement runs (D17(4)(5)(6)): generate a Schedule III balance sheet and profit
 * and loss for a tenant (entity scope = tenant), period and layout; store values, lineage, rounding and
 * validations S3-V-001 (unmapped accounts), S3-V-002 (balance sheet balances) and S3-V-005 (cash flow
 * ties, from the ACC-12 cash flow). DRAFT on demand (agents may generate); FINAL only through the
 * finalize route by a person, with no failed validation and an unchanged ledger.
 * Reporting-date reclassifications (§62.5.3 step 3, AC-COA-AD-03; `reclassify.ts`) use the run's facts:
 * current portions for split-by-maturity leaves, explanations for wrong-side balances (COA-AD-V04).
 */
import crypto from "node:crypto";
import StatementRun, { STATEMENT_RUN_UNITS, type IStatementRun, type RunFacts, type RunFactsBase, type RunLine, type RunValidation, type StatementRunUnit } from "@/models/finance/StatementRun";
import { IND_AS_ONLY_CLASSES } from "@/lib/accounting/classes/registry";
import { getPack } from "@/lib/country-packs";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { buildRows, ledgerRevision } from "./engine";
import { assertLayout, overridesInForce, tenantEntityId } from "./mappingVersions";
import { isDay } from "./periods";
import { DEFAULT_RUN_UNIT, presentLines, UNIT_STEPS } from "./rounding";
import { reportingReclassifications, type ReclassResult } from "./reclassify";
import { Schedule3Error, loadPartyBalances, loadScheduleInputs } from "./scheduleInputs";
import { fillTemplate, templatesForLayout, type FillResult } from "./templates";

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

/** Validates the person-given reporting facts of a run (trust boundary: request body). */
export function parseRunFacts(raw: unknown): RunFacts {
  const facts: RunFacts = parseFactsBase(raw, "facts");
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
  if (!declared.has(templates.BS.templateId) || !declared.has(templates.PL.templateId)) {
    throw new Schedule3Error("LAYOUT_NOT_IN_PACK", 422, `The ${resolved.pack.packId} pack has no ${layoutId} layout.`);
  }

  // shortcut: reads are separate queries, not one readConcern-snapshot session; the stored ledger revision lets finalize refuse a run whose ledger changed. Upgrade with the §37A snapshot reader.
  const [mapping, inputs] = await Promise.all([overridesInForce(tenantId, layoutId, to), loadScheduleInputs(tenantId, { from, to })]);
  const perPartyClasses = new Set((templates.BS.wrongSide ?? []).filter((r) => r.perParty).flatMap((r) => r.classes));
  const partyBalances = await loadPartyBalances(tenantId, inputs.placements.filter((p) => p.classId && perPartyClasses.has(p.classId) && inputs.bs.get(p.accountId)).map((p) => p.accountId), to);
  const reclass = reportingReclassifications({ template: templates.BS, placements: inputs.placements, balances: inputs.bs, overrides: mapping.overrides, partyBalances, currentPortions: facts.currentPortions, explanations: facts.explanations });
  const bs = fillTemplate({ template: templates.BS, placements: inputs.placements, balances: inputs.bs, overrides: mapping.overrides, splits: reclass.splits });
  const pl = fillTemplate({ template: templates.PL, placements: inputs.placements, balances: inputs.pl, overrides: mapping.overrides });
  const cfErrors = buildRows("cf", inputs.placements, [inputs.cfData], ["run"]).validations.filter((v) => v.code === "CF_NOT_RECONCILED").map((v) => v.message);

  const roundingLog: IStatementRun["roundingLog"] = [];
  const statements = [templates.BS, templates.PL].map((template, i) => {
    const filled = (i === 0 ? bs : pl).lines;
    const { presented, log } = presentLines(filled, unit);
    roundingLog.push(...log.map((e) => ({ templateId: template.templateId, ...e })));
    const lines: RunLine[] = filled.map((l) => ({
      lineId: l.line_id, label: l.label, parent: l.parent, level: l.level, kind: l.kind,
      ...(l.formula ? { formula: l.formula } : {}), ...(l.memo ? { memo: true } : {}),
      amountMinor: l.amountMinor, presented: presented.get(l.line_id) ?? null,
      ...(l.accounts ? { accounts: l.accounts } : {}),
    }));
    return { templateId: template.templateId, statement: template.statement, lines };
  });
  const validations = [...validationsFor(layoutId, bs, pl, cfErrors), ...reclassValidations(reclass)];
  const valuesHash = crypto.createHash("sha256").update(JSON.stringify({ statements, validations, roundingLog })).digest("hex");

  const doc = await StatementRun.create({
    tenantId,
    entityId: tenantEntityId(tenantId),
    layoutId,
    period: { from, to },
    packId: resolved.pack.packId,
    packVersion: resolved.selection.version,
    accountingStandard: resolved.selection.accountingStandard,
    statutory: resolved.selection.accountingStandard === LAYOUT_STANDARD[layoutId],
    templates: [templates.BS, templates.PL].map((t) => ({ templateId: t.templateId, version: t.version })),
    mappingVersion: mapping.version,
    unit,
    facts,
    ledgerRevision: inputs.ledgerRevision,
    source: inputs.source,
    statements,
    roundingLog,
    validations,
    valuesHash,
    status: "DRAFT",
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
  const failed = run.validations.filter((v) => v.status === "fail").map((v) => v.id);
  if (failed.length) throw new Schedule3Error("VALIDATION_FAILED", 422, `Fix ${failed.join(", ")} and generate again before marking FINAL.`);
  const blocking = run.validations.filter((v) => v.blocksFinal).map((v) => v.id);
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
    return {
      runId: String(run._id),
      templateId: s.templateId,
      line: { lineId: line.lineId, label: line.label, kind: line.kind, amountMinor: line.amountMinor, presented: line.presented, unit: UNIT_STEPS[run.unit].label },
      lineage: { mappingVersion: run.mappingVersion, ledgerRevision: run.ledgerRevision, source: run.source, period: run.period },
      operands,
      accounts: (line.accounts ?? []).map((a) => ({ ...a, ledgerUrl: `/api/finance/accounting/accounts/${a.accountId}/ledger?${ledgerRange}` })),
    };
  }
  throw new Schedule3Error("LINE_NOT_FOUND", 404, `Line ${lineId} is not in this run.`);
}
