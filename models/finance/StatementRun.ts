import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * §62.5.1 `statement_runs` (D17(4)(5)): a generated Schedule III statement set (balance sheet and
 * profit and loss) for a tenant, period and layout, with the template, mapping and pack versions,
 * the ledger revision it read, exact paise and presented values per line, lineage (accounts per
 * leaf), rounding log and validation results. DRAFT on demand; FINAL only by a person.
 */
export const STATEMENT_RUN_UNITS = ["rupees", "hundreds", "thousands", "lakhs", "crores"] as const;
export type StatementRunUnit = (typeof STATEMENT_RUN_UNITS)[number];

export type RunLine = {
  lineId: string;
  label: string;
  parent: string | null;
  level: number;
  kind: string;
  formula?: string;
  memo?: boolean;
  amountMinor: number | null;
  presented: number | null;
  /** SOCE rows: exact and presented amount per equity column. */
  cells?: Record<string, number>;
  presentedCells?: Record<string, number>;
  /** §62.1.7 comparative: the same line for the same period a year earlier, under the run's mapping version. */
  previous?: { amountMinor: number | null; presented: number | null; cells?: Record<string, number>; presentedCells?: Record<string, number> };
  accounts?: Array<{ accountId: string; code: string; name: string; classId: string | null; amountMinor: number; reclass?: string; partyIds?: string[] }>;
};
/** §62.1.6 note of a run (`statements/notes.ts`): ledger rows in exact paise, person text from the facts, approval by a person (S3-V-015). */
export type RunNote = {
  noteId: string;
  title: string;
  kind: string;
  applicable: boolean;
  /** A person must give text or answers in the run's facts before the note can be approved. */
  needsInput: boolean;
  text?: string | null;
  columns?: string[];
  rows?: Array<{ label: string; accountId?: string; values: Record<string, number> }>;
  totalMinor?: number;
  thresholdMinor?: number;
  questionnaire?: Array<{ id: string; label: string; answer: string | null }>;
  ratios?: Array<{ id: string; label: string; current: number | null; previous: number | null; changePercent: number | null; explanation: string | null }>;
  approvedBy: string | null;
  approvedAt: Date | null;
};
export type RunValidation = { id: string; status: "pass" | "fail" | "warn"; message: string; accountIds?: string[]; blocksFinal?: boolean };
/** Reporting-date facts a person gives for a run (stored so regeneration is identical); `previous` is for the comparative column. */
export type RunFactsBase = {
  /** accountId → current portion in paise (due within 12 months) of a split-by-maturity balance. */
  currentPortions?: Record<string, number>;
  /** accountId → why a wrong-side balance stands (COA-AD-V04). */
  explanations?: Record<string, string>;
  /** Ind AS 33 / AS 20 weighted average equity shares; EPS is shown only when given. */
  weightedAverageShares?: number;
  dilutedWeightedAverageShares?: number;
};
/** Notes facts (current year only): person-written note texts, questionnaire answers, ratio explanations, MSME and disputed parties. */
export type RunNoteFacts = {
  disclosures?: Record<string, string>;
  questionnaire?: Record<string, string>;
  ratioExplanations?: Record<string, string>;
  msmePartyIds?: string[];
  disputedPartyIds?: string[];
};
export type RunFacts = RunFactsBase & RunNoteFacts & { previous?: RunFactsBase };

export interface IStatementRun extends Document {
  tenantId: string;
  entityId: string;
  layoutId: string;
  period: { from: string; to: string };
  packId: string;
  packVersion: number;
  accountingStandard: string;
  statutory: boolean;
  templates: Array<{ templateId: string; version: number }>;
  mappingVersion: number;
  unit: StatementRunUnit;
  facts: RunFacts;
  /**
   * The previous-year column: its period, the mapping version in force at its end and, when that differs from
   * the run's, the note of lines reclassified (as previously reported → as now presented, §62.1.7, COA-AD-V05).
   */
  comparative: {
    period: { from: string; to: string };
    mappingVersionAtPeriodEnd: number;
    reclassificationNote: null | { fromMappingVersion: number; toMappingVersion: number; lines: Array<{ templateId: string; lineId: string; label: string; asReportedMinor: number | null; reclassifiedMinor: number | null }> };
  };
  ledgerRevision: string;
  source: string;
  statements: Array<{ templateId: string; statement: "BS" | "PL" | "CF" | "SOCE"; columns?: Array<{ id: string; label: string }>; lines: RunLine[] }>;
  roundingLog: Array<{ templateId: string; column?: "previous"; totalLineId: string; leafLineId: string; adjustmentUnits: number }>;
  validations: RunValidation[];
  notes: RunNote[];
  valuesHash: string;
  /** FAILED (AC-GT-D-03, spec VALIDATION_FAILED): a validation failed at generation; it can never be FINAL. */
  status: "DRAFT" | "FAILED" | "FINAL";
  createdBy: string;
  finalizedBy?: string | null;
  finalizedAt?: Date | null;
  createdAt: Date;
}

const StatementRunSchema = new Schema<IStatementRun>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, required: true },
    layoutId: { type: String, required: true },
    period: { from: { type: String, required: true }, to: { type: String, required: true } },
    packId: { type: String, required: true },
    packVersion: { type: Number, required: true },
    accountingStandard: { type: String, required: true },
    statutory: { type: Boolean, required: true },
    templates: { type: [{ _id: false, templateId: String, version: Number }], required: true },
    mappingVersion: { type: Number, required: true, min: 0 },
    unit: { type: String, enum: STATEMENT_RUN_UNITS, required: true },
    facts: { type: Schema.Types.Mixed, default: {} },
    comparative: { type: Schema.Types.Mixed, required: true },
    ledgerRevision: { type: String, required: true },
    source: { type: String, required: true },
    statements: { type: Schema.Types.Mixed, required: true },
    roundingLog: { type: Schema.Types.Mixed, default: [] },
    validations: { type: Schema.Types.Mixed, default: [] },
    notes: { type: Schema.Types.Mixed, default: [] },
    valuesHash: { type: String, required: true },
    status: { type: String, enum: ["DRAFT", "FAILED", "FINAL"], required: true, default: "DRAFT" },
    createdBy: { type: String, required: true },
    finalizedBy: { type: String, default: null },
    finalizedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "statement_runs" },
);

StatementRunSchema.index({ tenantId: 1, entityId: 1, "period.to": -1, "period.from": 1, layoutId: 1 });

const StatementRun: Model<IStatementRun> =
  (mongoose.models.StatementRun as Model<IStatementRun>) ||
  mongoose.model<IStatementRun>("StatementRun", StatementRunSchema);

export default StatementRun;
