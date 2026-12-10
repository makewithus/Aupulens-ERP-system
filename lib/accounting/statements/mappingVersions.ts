/**
 * §62.5.2 POST /v1/mappings/{layoutId}/versions (D17(3)): mapping versions store overrides only, on
 * top of the registry mapping (version 0). Proposing returns the statement effect; a change that moves
 * more than `AccountingSettings.journals.mappingMaterialityMinor` paise (default 0) waits for a
 * different finance/admin user (CP-P5). One pending version per layout at a time.
 */
import AccountingSettings from "@/models/finance/AccountingSettings";
import MappingVersion, { type IMappingVersion } from "@/models/finance/MappingVersion";
import { TEMPLATE_LAYOUT_IDS, type TemplateLayoutId } from "@/lib/accounting/classes/registry";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { fiscalYearStartDay, isDay } from "./periods";
import { Schedule3Error, loadScheduleInputs } from "./scheduleInputs";
import { fillTemplate, leafFor, templatesForLayout } from "./templates";

/** Entity scope is the tenant until journals carry an entity dimension (D17(6)). */
export const tenantEntityId = (tenantId: string) => tenantId;

export function assertLayout(layoutId: string): TemplateLayoutId {
  if (!TEMPLATE_LAYOUT_IDS.includes(layoutId as TemplateLayoutId)) {
    throw new Schedule3Error("UNKNOWN_LAYOUT", 404, `Unknown layout "${layoutId}". Use ${TEMPLATE_LAYOUT_IDS.join(" or ")}.`);
  }
  return layoutId as TemplateLayoutId;
}

/** Overrides of the latest approved version in force on `day` (empty = registry mapping). */
export async function overridesInForce(tenantId: string, layoutId: TemplateLayoutId, day: string): Promise<{ version: number; overrides: Map<string, string> }> {
  const v = await MappingVersion.findOne({ tenantId, entityId: tenantEntityId(tenantId), layoutId, status: "approved", effectiveFrom: { $lte: day } })
    .sort({ effectiveFrom: -1, version: -1 })
    .lean<IMappingVersion | null>();
  return { version: v?.version ?? 0, overrides: new Map((v?.overrides ?? []).map((o) => [o.accountId, o.lineId])) };
}

export async function listMappingVersions(tenantId: string, layoutId: string) {
  return MappingVersion.find({ tenantId, entityId: tenantEntityId(tenantId), layoutId: assertLayout(layoutId) }).sort({ version: -1 }).lean();
}

export async function proposeMappingChange(input: {
  tenantId: string;
  layoutId: string;
  changes: Array<{ accountId: string; lineId: string | null }>;
  reason: string;
  effectiveFrom?: string;
  userId: string;
}) {
  const { tenantId, userId } = input;
  const layoutId = assertLayout(input.layoutId);
  const entityId = tenantEntityId(tenantId);
  const reason = String(input.reason ?? "").trim();
  if (!reason) throw new Schedule3Error("REASON_REQUIRED", 400, "A reason is required for a mapping change.");
  const today = dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
  const effectiveFrom = input.effectiveFrom ?? today;
  if (!isDay(effectiveFrom)) throw new Schedule3Error("INVALID_DATE", 400, "effectiveFrom must be a date as YYYY-MM-DD.");
  if (!Array.isArray(input.changes) || input.changes.length === 0) throw new Schedule3Error("NO_CHANGES", 400, "List at least one account to move.");
  if (await MappingVersion.exists({ tenantId, entityId, layoutId, status: "pending" })) {
    throw new Schedule3Error("PENDING_VERSION", 409, "A mapping change for this layout is waiting for approval; approve or reject it first.");
  }

  const inputs = await loadScheduleInputs(tenantId, { from: fiscalYearStartDay(today), to: today });
  const byId = new Map(inputs.placements.map((p) => [p.accountId, p]));
  const templates = templatesForLayout(layoutId);
  const latest = await MappingVersion.findOne({ tenantId, entityId, layoutId }).sort({ version: -1 }).lean<IMappingVersion | null>();
  const lastApproved = await MappingVersion.findOne({ tenantId, entityId, layoutId, status: "approved" }).sort({ version: -1 }).lean<IMappingVersion | null>();
  const before = new Map((lastApproved?.overrides ?? []).map((o) => [o.accountId, o.lineId]));
  const after = new Map(before);
  const changes: IMappingVersion["changes"] = [];
  let movedMinor = 0;

  for (const c of input.changes) {
    const p = byId.get(String(c?.accountId));
    if (!p) throw new Schedule3Error("ACCOUNT_NOT_FOUND", 404, `Account ${String(c?.accountId)} not found.`);
    const template = p.element === "INCOME" || p.element === "EXPENSE" ? templates.PL : templates.BS;
    const defaultLeaf = leafFor(template, p);
    const fromLineId = before.get(p.accountId) ?? defaultLeaf;
    let toLineId = c.lineId ?? defaultLeaf;
    if (c.lineId) {
      const line = template.lines.find((l) => l.line_id === c.lineId);
      // A cash-flow leaf moves only the account's cash flow line (e.g. interest income → interest received).
      const cfLine = templates.CF.lines.find((l) => l.line_id === c.lineId && l.kind === "LEAF" && !l.cfSource);
      if (!cfLine && (!line || line.kind !== "LEAF" || line.unmapped || line.unclosedProfit)) {
        throw new Schedule3Error("INVALID_LINE", 422, `${c.lineId} is not a leaf line of ${template.templateId} or ${templates.CF.templateId} that accounts can be mapped to.`);
      }
      toLineId = c.lineId;
    }
    if (toLineId === defaultLeaf) after.delete(p.accountId);
    else after.set(p.accountId, toLineId!);
    if (toLineId === fromLineId) continue;
    changes.push({ accountId: p.accountId, fromLineId, toLineId });
    movedMinor += Math.abs((template.statement === "BS" ? inputs.bs : inputs.pl).get(p.accountId) ?? 0);
  }
  if (changes.length === 0) throw new Schedule3Error("NO_CHANGES", 400, "Every listed account is already on that line.");

  const statementEffect: IMappingVersion["statementEffect"] = [];
  for (const template of [templates.BS, templates.PL]) {
    const balances = template.statement === "BS" ? inputs.bs : inputs.pl;
    const was = fillTemplate({ template, placements: inputs.placements, balances, overrides: before }).lines;
    const now = fillTemplate({ template, placements: inputs.placements, balances, overrides: after }).lines;
    now.forEach((l, i) => {
      if (l.amountMinor !== was[i].amountMinor) statementEffect.push({ templateId: template.templateId, lineId: l.line_id, beforeMinor: was[i].amountMinor ?? 0, afterMinor: l.amountMinor ?? 0 });
    });
  }

  const settings = await AccountingSettings.findOne({ tenantId }, "journals.mappingMaterialityMinor").lean<{ journals?: { mappingMaterialityMinor?: number } }>();
  const materialityMinor = Math.max(0, Number(settings?.journals?.mappingMaterialityMinor ?? 0));
  const needsApproval = movedMinor > materialityMinor;
  const doc = await MappingVersion.create({
    tenantId,
    entityId,
    layoutId,
    version: (latest?.version ?? 0) + 1,
    status: needsApproval ? "pending" : "approved",
    effectiveFrom,
    overrides: [...after].map(([accountId, lineId]) => ({ accountId, lineId })),
    changes,
    statementEffect,
    movedMinor,
    materialityMinor,
    reason,
    changedBy: userId,
    ...(needsApproval ? {} : { decidedAt: new Date() }),
  });
  return { version: doc.toObject(), needsApproval };
}

export async function decideMappingVersion(input: { tenantId: string; layoutId: string; version: number; userId: string; decision: "approved" | "rejected" }) {
  const layoutId = assertLayout(input.layoutId);
  const filter = { tenantId: input.tenantId, entityId: tenantEntityId(input.tenantId), layoutId, version: Number(input.version) };
  const v = await MappingVersion.findOne(filter).lean<IMappingVersion | null>();
  if (!v) throw new Schedule3Error("VERSION_NOT_FOUND", 404, `Mapping version ${input.version} not found.`);
  if (v.status !== "pending") throw new Schedule3Error("NOT_PENDING", 409, `Mapping version ${v.version} is already ${v.status}.`);
  if (v.changedBy === input.userId) throw new Schedule3Error("SAME_USER", 409, "The person who proposed a mapping change cannot approve or reject it.");
  const updated = await MappingVersion.findOneAndUpdate(
    { ...filter, status: "pending" },
    { $set: { status: input.decision, decidedBy: input.userId, decidedAt: new Date() } },
    { new: true },
  ).lean();
  if (!updated) throw new Schedule3Error("NOT_PENDING", 409, `Mapping version ${v.version} was decided by someone else.`);
  return updated;
}
