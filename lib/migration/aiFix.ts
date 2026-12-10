import MigrationBatch from "@/models/admin/MigrationBatch";
import MigrationJob from "@/models/admin/MigrationJob";
import MigrationRecord from "@/models/admin/MigrationRecord";
import { getEntitySchema } from "@/lib/migration/entitySchemas";
import { toCanonicalRecord } from "@/lib/migration/validation";
import { resolveTenantAiSettings, callClaudeForTenant } from "@/lib/ai/tenantAi";
import { deterministicMapping } from "@/lib/migration/deterministicMapping";
import { migrationErrorsContainDuplicate } from "@/lib/migration/duplicateResolution";
import { isDateFormat, parseDate, type DateFormat } from "@/lib/parse/date";

function sourceColumnFor(mapping: Record<string, string>, field: string) {
  return mapping[field];
}

function setMappedSource(sourceData: Record<string, unknown>, mapping: Record<string, string>, field: string, value: unknown) {
  const column = sourceColumnFor(mapping, field);
  if (column) sourceData[column] = value;
}

function normalizeHeader(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function firstNonEmptySourceValue(sourceData: Record<string, unknown>, candidates: string[]) {
  const wanted = new Set(candidates.map(normalizeHeader));
  for (const [key, value] of Object.entries(sourceData)) {
    if (!wanted.has(normalizeHeader(key))) continue;
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

function numberFromText(value: unknown) {
  const parsed = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function mergeDeterministicMapping(entityType: string, sourceData: Record<string, unknown>, mapping: Record<string, string>) {
  const schema = getEntitySchema(entityType);
  if (!schema) return mapping;
  const merged = {
    ...deterministicMapping(schema, Object.keys(sourceData)),
    ...mapping,
  };

  for (const field of schema.fields) {
    if (!field.required) continue;
    const currentValue = toCanonicalRecord(schema, sourceData, merged)[field.key];
    if (currentValue) continue;

    const betterColumn = findSourceColumn(sourceData, [field.key, field.label, ...field.aliases]);
    if (betterColumn) merged[field.key] = betterColumn;
  }

  return merged;
}

function jsonStable(value: unknown) {
  return JSON.stringify(value, Object.keys(value as Record<string, unknown>).sort());
}

const PAYMENT_RECEIPT_TYPES = new Set([
  "receipt",
  "payment",
  "customer receipt",
  "inbound",
  "inbound receipt",
  "cleared",
  "paid",
  "posted",
  "received",
  "reconciled",
  "bank transfer",
  "banktransfer",
  "upi",
  "cash",
  "cheque",
  "check",
  "neft",
  "rtgs",
  "imps",
  "card",
  "online",
]);

function findSourceColumn(sourceData: Record<string, unknown>, candidates: string[]) {
  const wanted = new Set(candidates.map(normalizeHeader));
  for (const key of Object.keys(sourceData)) {
    if (wanted.has(normalizeHeader(key))) return key;
  }
  return "";
}

function repairKnownStaleMapping(entityType: string, sourceData: Record<string, unknown>, mapping: Record<string, string>) {
  if (entityType !== "payment") return mapping;
  const next = { ...mapping };
  const current = toCanonicalRecord(getEntitySchema(entityType)!, sourceData, next);
  const type = current.type.trim().toLowerCase();
  const paymentMethodColumn = findSourceColumn(sourceData, ["payment_method", "payment method", "paymentmethod", "mode"]);
  if (paymentMethodColumn && (!type || !PAYMENT_RECEIPT_TYPES.has(type))) {
    next.type = paymentMethodColumn;
  }

  const partyColumn = findSourceColumn(sourceData, ["customer_id", "customer id", "customerid", "customer"]);
  if (partyColumn && !current.partyName) next.partyName = partyColumn;

  const amountColumn = findSourceColumn(sourceData, ["amount_inr", "amount inr", "amountinr", "amount"]);
  if (amountColumn && !current.amount) next.amount = amountColumn;

  const dateColumn = findSourceColumn(sourceData, ["receipt_date", "receipt date", "receiptdate", "payment_date", "payment date", "paymentdate"]);
  if (dateColumn && !current.date) next.date = dateColumn;

  const sourceColumn = findSourceColumn(sourceData, ["receipt_id", "receipt id", "receiptid", "payment_id", "payment id", "paymentid"]);
  if (sourceColumn && !current.sourceId) next.sourceId = sourceColumn;

  return next;
}

function hasRevalidatableSystemError(errors: unknown) {
  return Array.isArray(errors)
    && errors.some((error: any) => /is required but empty|Pre-migration write check failed|Product type must be one of|Vendor outbound payment migration|Missing reference: Sales invoice|Missing account code .* for journal|Journal account code .* is not available/i.test(String(error?.message || "")));
}

/**
 * Dates must never be guessed or rewritten with `new Date(text)` or day/month
 * clamping (MIG-01). Validate against the batch's declared format and leave
 * unparseable dates untouched for explicit user review.
 */
function repairDateValue(value: unknown, dateFormat?: DateFormat | null): string | null {
  const text = String(value ?? "").trim();
  if (!text || !isDateFormat(dateFormat)) return null;
  try {
    return parseDate(text, dateFormat).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

export function deterministicMigrationRepair(
  entityType: string,
  sourceData: Record<string, unknown>,
  mapping: Record<string, string>,
  dateFormat?: DateFormat | null,
) {
  const schema = getEntitySchema(entityType);
  if (!schema) return sourceData;

  const repaired = { ...sourceData };

  for (const field of schema.fields) {
    if (!field.required) continue;
    const canonical = toCanonicalRecord(schema, repaired, mapping);
    if (canonical[field.key]) continue;

    const fallback = firstNonEmptySourceValue(repaired, [field.key, field.label, ...field.aliases]);
    if (fallback) {
      setMappedSource(repaired, mapping, field.key, fallback);
      continue;
    }

    if (field.key === "number") {
      const sourceId = canonical.sourceId || firstNonEmptySourceValue(repaired, ["sourceId", "source id", "externalId", "external id", "legacyId", "legacy id", "id"]);
      if (sourceId) setMappedSource(repaired, mapping, field.key, sourceId);
    }
  }

  for (const field of schema.fields) {
    if (field.validate !== "date") continue;
    const current = toCanonicalRecord(schema, repaired, mapping)[field.key];
    if (!current) continue;
    const repairedDate = repairDateValue(current, dateFormat);
    if (repairedDate && repairedDate !== String(current).trim()) {
      setMappedSource(repaired, mapping, field.key, repairedDate);
    }
  }

  if (entityType === "product") {
    const canonical = toCanonicalRecord(schema, repaired, mapping);
    const stock = numberFromText(canonical.stockQuantity);
    const salesPrice = numberFromText(canonical.salesPrice);
    const cost = numberFromText(canonical.cost);
    if (stock !== null && stock < 0) setMappedSource(repaired, mapping, "stockQuantity", 0);
    if (salesPrice !== null && salesPrice < 0) setMappedSource(repaired, mapping, "salesPrice", 0);
    if (cost !== null && cost < 0) setMappedSource(repaired, mapping, "cost", 0);
    
    if (canonical.type) {
      const typeLower = String(canonical.type).toLowerCase().trim();
      const validTypes = ["consu", "service", "combo"];
      if (!validTypes.includes(typeLower)) {
        if (["consumable", "hardware", "accessory", "goods", "item", "equipment", "printing", "product"].includes(typeLower)) {
          setMappedSource(repaired, mapping, "type", "consu");
        } else if (typeLower === "services") {
          setMappedSource(repaired, mapping, "type", "service");
        }
      }
    }
  }

  return repaired;
}

async function aiRepair(
  tenantId: string,
  record: any,
  job: any,
  sourceData: Record<string, unknown>,
): Promise<{ sourceData: Record<string, unknown>; aiUsed: boolean }> {
  const schema = getEntitySchema(record.entityType);
  if (!schema) return { sourceData, aiUsed: false };

  try {
    const { tier, aiSettings } = await resolveTenantAiSettings(tenantId);
    const prompt = `Fix this ERP migration row so it can pass validation.

Entity: ${record.entityType}
Allowed source columns: ${JSON.stringify(Object.keys(sourceData))}
Target mapping: ${JSON.stringify(job.mapping || {})}
Target fields: ${JSON.stringify(schema.fields.map((field) => ({ key: field.key, label: field.label, required: field.required, validate: field.validate })))}
Current source row: ${JSON.stringify(sourceData)}
Errors: ${JSON.stringify(record.errors || [])}

Return ONLY a JSON object containing corrected values for the same source column names. Do not include unmapped target field keys. Do not include markdown.`;

    const result = await callClaudeForTenant(tenantId, tier, aiSettings, prompt, {
      systemPrompt: "You repair ERP migration spreadsheet rows. Return raw JSON only. Use only existing source column names. Do not invent missing references, emails, phone numbers, product SKUs, invoice numbers, or business amounts.",
      maxTokens: 700,
      feature: "data_migration",
    });
    if (!("text" in result)) return { sourceData, aiUsed: false };

    const jsonMatch = result.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { sourceData, aiUsed: false };
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const allowed = new Set(Object.keys(sourceData));
    const repaired = { ...sourceData };
    for (const [key, value] of Object.entries(parsed)) {
      if (allowed.has(key)) repaired[key] = value;
    }
    return { sourceData: repaired, aiUsed: true };
  } catch {
    return { sourceData, aiUsed: false };
  }
}

async function aiRepairWithTimeout(
  tenantId: string,
  record: any,
  job: any,
  sourceData: Record<string, unknown>,
) {
  return Promise.race([
    aiRepair(tenantId, record, job, sourceData),
    new Promise<{ sourceData: Record<string, unknown>; aiUsed: boolean }>((resolve) => {
      setTimeout(() => resolve({ sourceData, aiUsed: false }), 6000);
    }),
  ]);
}

export async function fixMigrationRecordWithAi(batchId: string, tenantId: string, recordId: string) {
  const record = await MigrationRecord.findOne({ _id: recordId, batchId, tenantId });
  if (!record) return { fixed: false, aiUsed: false, message: "Record not found." };
  if (migrationErrorsContainDuplicate(record.errors)) {
    return {
      fixed: false,
      aiUsed: false,
      message: "This row is a duplicate decision, not a field repair. Use Merge / Update, Force Create, or Skip in the duplicate review panel.",
    };
  }

  const [batch, job] = await Promise.all([
    MigrationBatch.findOne({ _id: batchId, tenantId }),
    MigrationJob.findOne({ _id: record.jobId, batchId, tenantId }),
  ]);
  if (!batch || !job) return { fixed: false, aiUsed: false, message: "Migration job not found." };

  const sourceData = { ...(record.sourceData || {}) };
  const originalMapping = (job.mapping || {}) as Record<string, string>;
  const mapping = repairKnownStaleMapping(record.entityType, sourceData, mergeDeterministicMapping(record.entityType, sourceData, originalMapping));
  const mappingChanged = jsonStable(mapping) !== jsonStable(originalMapping);
  const deterministic = deterministicMigrationRepair(record.entityType, sourceData, mapping, batch.dateFormat);
  const deterministicChanged = jsonStable(deterministic) !== jsonStable(sourceData);
  const hasStaleSystemError = hasRevalidatableSystemError(record.errors);
  const aiResult = deterministicChanged
    ? { sourceData: deterministic, aiUsed: false }
    : hasStaleSystemError
      ? { sourceData, aiUsed: false }
      : await aiRepairWithTimeout(tenantId, record, job, sourceData);
  const repaired = deterministicMigrationRepair(record.entityType, aiResult.sourceData, mapping, batch.dateFormat);
  const repairedChanged = jsonStable(repaired) !== jsonStable(sourceData) || mappingChanged;

  if (!repairedChanged && !hasStaleSystemError) {
    const currentError = Array.isArray(record.errors)
      ? String(record.errors.find((error: any) => String(error?.message || "").trim())?.message || "").trim()
      : "";
    return {
      fixed: false,
      aiUsed: aiResult.aiUsed,
      message: currentError
        ? `No safe automatic correction was found. ${currentError} Edit the source value or resolve the referenced record, then validate again.`
        : "No safe automatic correction was found. Edit the highlighted source value, then validate again.",
    };
  }

  record.sourceData = repaired;
  record.status = "pending";
  record.errors = [] as any;
  record.warnings = [] as any;
  record.duplicateAction = undefined;
  record.duplicateTargetId = undefined;
  record.duplicateReason = undefined;
  record.duplicateFields = [];
  await record.save();

  batch.status = "validating";
  batch.progress = 1;
  if (mappingChanged) {
    job.mapping = mapping as any;
    await job.save();
  }
  await batch.save();

  return { fixed: true, aiUsed: aiResult.aiUsed, message: aiResult.aiUsed ? "AI fixed the row and queued it for validation." : "Auto-fix applied and queued the row for validation." };
}

export async function fastFixMigrationRecord(batchId: string, tenantId: string, recordId: string) {
  const record = await MigrationRecord.findOne({ _id: recordId, batchId, tenantId });
  if (!record) return { fixed: false, changed: false, message: "Record not found." };
  if (migrationErrorsContainDuplicate(record.errors)) {
    return {
      fixed: false,
      changed: false,
      message: "This row is a duplicate decision, not a field repair. Use the duplicate review panel.",
    };
  }

  const [batch, job] = await Promise.all([
    MigrationBatch.findOne({ _id: batchId, tenantId }),
    MigrationJob.findOne({ _id: record.jobId, batchId, tenantId }),
  ]);
  if (!batch || !job) return { fixed: false, changed: false, message: "Migration job not found." };

  const sourceData = { ...(record.sourceData || {}) };
  const originalMapping = (job.mapping || {}) as Record<string, string>;
  const mapping = repairKnownStaleMapping(record.entityType, sourceData, mergeDeterministicMapping(record.entityType, sourceData, originalMapping));
  const repaired = deterministicMigrationRepair(record.entityType, sourceData, mapping, batch.dateFormat);
  const changed = jsonStable(repaired) !== jsonStable(sourceData) || jsonStable(mapping) !== jsonStable(originalMapping);
  const hasStaleSystemError = hasRevalidatableSystemError(record.errors);
  if (!changed && !hasStaleSystemError) return { fixed: false, changed: false, message: "No automatic repair was available for this row." };

  record.sourceData = repaired;
  record.status = "pending";
  record.errors = [] as any;
  record.warnings = [] as any;
  record.duplicateAction = undefined;
  record.duplicateTargetId = undefined;
  record.duplicateReason = undefined;
  record.duplicateFields = [];
  await record.save();

  batch.status = "validating";
  batch.progress = 1;
  job.mapping = mapping as any;
  await job.save();
  await batch.save();

  return { fixed: true, changed, message: changed ? "Auto-fix applied and queued the row for validation." : "Row queued for revalidation." };
}
