import mongoose from "mongoose";
import connectDB from "@/lib/db";
import ChatHistory, {
  type ConversationalEntity,
  MAX_RECENT_ENTITIES,
  boundRecentEntities,
} from "@/models/ai/ChatHistory";
import type { BrainScope, ReadResult } from "./tools";

/**
 * Approved ERP entity types for Conversational Working Memory.
 * Maps raw entity names returned by tools (e.g. "crm_lead", "production_order")
 * to their canonical entity category.
 */
export const APPROVED_ENTITY_TYPES: Record<string, string> = {
  // Sales
  customer: "customer",
  client: "customer",
  quote: "quote",
  sales_order: "sales_order",
  order: "sales_order",
  invoice: "invoice",
  sales_invoice: "invoice",
  payment: "payment",
  subscription: "subscription",
  delivery_challan: "delivery_challan",
  product: "product",

  // CRM
  crm_lead: "lead",
  lead: "lead",
  crm_opportunity: "opportunity",
  opportunity: "opportunity",
  crm_account: "account",
  account: "account",
  crm_contact: "contact",
  contact: "contact",
  crm_case: "case",
  case: "case",
  crm_task: "task",
  task: "task",
  admin_task: "task",
  project_task: "task",

  // Finance
  purchase_order: "purchase_order",
  vendor_bill: "vendor_bill",
  supplier: "supplier",
  vendor: "supplier",
  expense: "expense",
  journal_entry: "journal_entry",

  // Projects
  project: "project",

  // Inventory & Manufacturing
  goods_receipt: "goods_receipt",
  batch: "batch",
  manufacturing_order: "manufacturing_order",
  production_order: "manufacturing_order",
  warehouse: "warehouse",

  // HR
  employee: "employee",
};

/**
 * Strict allowlist of safe metadata keys.
 * Credentials, auth tokens, personal private data, passwords, raw arrays,
 * and arbitrary nested tool outputs are strictly excluded.
 */
const ALLOWED_METADATA_KEYS = new Set([
  "status",
  "stage",
  "amount",
  "currency",
  "customerName",
  "customerId",
  "supplierName",
  "supplierId",
  "date",
  "dueDate",
  "module",
]);

/**
 * Sanitize metadata extracting only allowlisted scalar properties.
 */
export function extractAllowlistedMetadata(
  row: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!row || typeof row !== "object") return undefined;
  const meta: Record<string, unknown> = {};

  if (typeof row.status === "string" && row.status.trim()) {
    meta.status = row.status.trim().slice(0, 50);
  }
  if (typeof row.stage === "string" && row.stage.trim()) {
    meta.stage = row.stage.trim().slice(0, 50);
  }

  const rawAmount = row.amount ?? row.total ?? row.totalAmount ?? row.listPrice ?? row.list_price;
  if (typeof rawAmount === "number" && Number.isFinite(rawAmount)) {
    meta.amount = Math.round(rawAmount * 100) / 100;
  }

  if (typeof row.customerName === "string" && row.customerName.trim()) {
    meta.customerName = row.customerName.trim().slice(0, 100);
  } else if (typeof row.customer === "string" && row.customer.trim()) {
    meta.customerName = row.customer.trim().slice(0, 100);
  }

  if (typeof row.customerId === "string" && row.customerId.trim()) {
    meta.customerId = row.customerId.trim().slice(0, 50);
  }

  if (typeof row.supplierName === "string" && row.supplierName.trim()) {
    meta.supplierName = row.supplierName.trim().slice(0, 100);
  } else if (typeof row.supplier === "string" && row.supplier.trim()) {
    meta.supplierName = row.supplier.trim().slice(0, 100);
  }

  if (typeof row.supplierId === "string" && row.supplierId.trim()) {
    meta.supplierId = row.supplierId.trim().slice(0, 50);
  }

  if (typeof row.date === "string" && row.date.trim()) {
    meta.date = row.date.trim().slice(0, 30);
  }
  if (typeof row.dueDate === "string" && row.dueDate.trim()) {
    meta.dueDate = row.dueDate.trim().slice(0, 30);
  }

  if (typeof row.module === "string" && row.module.trim()) {
    meta.module = row.module.trim().slice(0, 50);
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Extract human-readable identifier (code, number, reference) from a row.
 */
export function extractIdentifier(row: Record<string, unknown>): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  const candidate =
    row.number ||
    row.quoteNumber ||
    row.orderNumber ||
    row.invoiceNumber ||
    row.code ||
    row.defaultCode ||
    row.dcNumber ||
    row.poNumber ||
    row.reference;

  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim().slice(0, 100);
  }
  return undefined;
}

/**
 * Extract human-readable display name from a row.
 */
export function extractDisplayName(
  row: Record<string, unknown>,
  entityType: string,
  position: number,
  identifier?: string,
): string {
  const formattedType = entityType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  // For document entities (quotes, orders, invoices, POs), include identifier and customer/supplier if present
  if (
    entityType === "quote" ||
    entityType === "sales_order" ||
    entityType === "invoice" ||
    entityType === "purchase_order" ||
    entityType === "vendor_bill" ||
    entityType === "delivery_challan" ||
    entityType === "goods_receipt"
  ) {
    const partner =
      typeof row.customerName === "string" && row.customerName.trim()
        ? row.customerName.trim()
        : typeof row.customer === "string" && row.customer.trim()
          ? row.customer.trim()
          : typeof row.supplierName === "string" && row.supplierName.trim()
            ? row.supplierName.trim()
            : typeof row.supplier === "string" && row.supplier.trim()
              ? row.supplier.trim()
              : undefined;

    if (identifier) {
      return partner
        ? `${formattedType} ${identifier} (${partner})`.slice(0, 200)
        : `${formattedType} ${identifier}`.slice(0, 200);
    }
  }

  if (row && typeof row === "object") {
    const candidate =
      row.displayName ||
      row.name ||
      row.title ||
      row.headerName ||
      (typeof row.header === "object" && row.header !== null && (row.header as any).name) ||
      row.companyName ||
      row.customerName ||
      row.subject;

    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 200);
    }
  }

  if (identifier) {
    return `${formattedType} ${identifier}`.slice(0, 200);
  }

  return `${formattedType} #${position}`;
}

/**
 * Extract record ID from a row. Filters out synthetic non-record aggregate IDs.
 */
export function extractRecordId(row: Record<string, unknown>): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  const raw = row.id ?? row._id;
  if (!raw) return undefined;
  const str = String(raw).trim();
  // Filter out non-record placeholders like "none", "inventory_summary", "pipeline_summary"
  if (
    !str ||
    str === "none" ||
    str.endsWith("_summary") ||
    str.endsWith("_position") ||
    str.endsWith("_details")
  ) {
    return undefined;
  }
  return str.slice(0, 100);
}

/**
 * Extract ConversationalEntity objects from a single ReadResult.
 */
export function extractEntitiesFromReadResult(
  result: unknown,
  baseTimestamp: Date = new Date(),
): ConversationalEntity[] {
  if (!result || typeof result !== "object" || "error" in result) return [];
  const r = result as Partial<ReadResult>;
  if (!r.entity || !Array.isArray(r.rows) || r.rows.length === 0) return [];

  const rawEntity = String(r.entity).toLowerCase();
  const canonicalEntity = APPROVED_ENTITY_TYPES[rawEntity];
  if (!canonicalEntity && rawEntity !== "search") return [];

  const entities: ConversationalEntity[] = [];
  let position = 1;

  for (const row of r.rows) {
    if (!row || typeof row !== "object") continue;

    let entityType = canonicalEntity;
    if (rawEntity === "search" && typeof (row as any).type === "string") {
      const rowType = APPROVED_ENTITY_TYPES[String((row as any).type).toLowerCase()];
      if (!rowType) continue;
      entityType = rowType;
    }

    if (!entityType) continue;

    const recordId = extractRecordId(row as Record<string, unknown>);
    if (!recordId) continue;

    const identifier = extractIdentifier(row as Record<string, unknown>);
    const displayName = extractDisplayName(row as Record<string, unknown>, entityType, position, identifier);
    const metadata = extractAllowlistedMetadata(row as Record<string, unknown>);

    entities.push({
      entityType,
      recordId,
      ...(identifier ? { identifier } : {}),
      displayName,
      position,
      retrievedAt: baseTimestamp,
      ...(metadata ? { metadata } : {}),
    });

    position++;
  }

  return entities;
}

/**
 * Extract entities from the Brain planner's work array across all successful read rounds.
 */
export function extractEntitiesFromWork(
  work: Array<{ tool: string; args: unknown; result: unknown }>,
  baseTimestamp: Date = new Date(),
): ConversationalEntity[] {
  if (!Array.isArray(work) || work.length === 0) return [];
  const extracted: ConversationalEntity[] = [];

  for (const item of work) {
    if (!item?.result || typeof item.result !== "object" || "error" in item.result) {
      continue;
    }
    const entities = extractEntitiesFromReadResult(item.result, baseTimestamp);
    if (entities.length > 0) {
      extracted.push(...entities);
    }
  }

  return extracted;
}

/**
 * Deterministically merge existing conversational entities with incoming ones.
 * - Deduplicates on (entityType + recordId) and (entityType + identifier).
 * - Refreshed records are updated with latest metadata/position and moved to the recent end.
 * - Un-superseded records from prior turns are preserved in their relative order.
 * - Strictly enforces limit (default 10) by evicting oldest entries from the head.
 */
export function mergeRecentEntities(
  existing: ConversationalEntity[] | undefined | null,
  incoming: ConversationalEntity[] | undefined | null,
  limit: number = MAX_RECENT_ENTITIES,
): ConversationalEntity[] {
  const prev = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];

  if (next.length === 0) {
    return boundRecentEntities(prev, limit);
  }

  // Key incoming entities for rapid deduplication lookup
  const incomingMap = new Map<string, ConversationalEntity>();
  for (const item of next) {
    incomingMap.set(`${item.entityType}:${item.recordId}`, item);
    if (item.identifier) {
      incomingMap.set(`${item.entityType}:id:${item.identifier.toLowerCase()}`, item);
    }
  }

  // Preserve earlier turn entities that are not re-queried or superseded
  const preserved: ConversationalEntity[] = [];
  for (const old of prev) {
    const keyById = `${old.entityType}:${old.recordId}`;
    const keyByIdent = old.identifier ? `${old.entityType}:id:${old.identifier.toLowerCase()}` : null;

    if (!incomingMap.has(keyById) && (!keyByIdent || !incomingMap.has(keyByIdent))) {
      preserved.push(old);
    }
  }

  // Chronological composition: preserved older turns followed by current turn's entities
  const combined = [...preserved, ...next];

  // Strictly enforce the maximum cap (10) across all paths
  return boundRecentEntities(combined, limit);
}

/**
 * Persist recent conversational entities to ChatHistory.recentEntities.
 * Strictly scopes query by { tenantId, userId, conversationId }.
 * Never performs cross-tenant writes.
 */
export async function persistRecentEntities(
  scope: BrainScope,
  entities: ConversationalEntity[],
): Promise<boolean> {
  if (!scope.tenantId || !scope.userId || !scope.conversationId) return false;
  if (!Array.isArray(entities) || entities.length === 0) return true;

  try {
    await connectDB();
    const filter = {
      tenantId: scope.tenantId,
      userId: scope.userId,
      conversationId: scope.conversationId,
    };

    const chat = await ChatHistory.findOne(filter)
      .select("recentEntities")
      .lean<{ recentEntities?: ConversationalEntity[] }>();

    const merged = mergeRecentEntities(chat?.recentEntities, entities, MAX_RECENT_ENTITIES);

    const result = await ChatHistory.updateOne(
      filter,
      { $set: { recentEntities: merged } },
    );

    return Boolean(result.acknowledged);
  } catch (err) {
    console.error("[ai-brain] failed to persist recent conversational entities", err);
    return false;
  }
}

/**
 * Load recent conversational entities from ChatHistory.
 * Strictly scopes query by { tenantId, userId, conversationId }.
 * Never performs cross-tenant or cross-user reads.
 */
export async function loadRecentEntities(
  scope: BrainScope,
  conversationId?: string,
): Promise<ConversationalEntity[]> {
  const cid = conversationId || scope.conversationId;
  if (!scope.tenantId || !scope.userId || !cid) return [];

  try {
    await connectDB();
    const chat = await ChatHistory.findOne({
      tenantId: scope.tenantId,
      userId: scope.userId,
      conversationId: cid,
    })
      .select("recentEntities")
      .lean<{ recentEntities?: ConversationalEntity[] }>();

    return Array.isArray(chat?.recentEntities) ? chat.recentEntities : [];
  } catch (err) {
    console.error("[ai-brain] failed to load recent conversational entities", err);
    return [];
  }
}

/**
 * Format recent conversational entities into a compact, read-only block
 * for the Brain planner system prompt.
 *
 * Enforces:
 * - High token efficiency (compact single-line summaries).
 * - Safe display names and identifiers.
 * - Internal database IDs are exposed ONLY for tool argument resolution (e.g. quoteId, customerId)
 *   and explicitly guarded against user-facing output.
 * - Preserves existing planner behavior completely when memory is empty.
 */
export function formatRecentEntitiesBlock(entities: ConversationalEntity[]): string {
  if (!Array.isArray(entities) || entities.length === 0) return "";

  const lines: string[] = [
    "\nRECENT ERP RECORDS IN THIS CONVERSATION (for reference and tool argument resolution only):",
    "RULES FOR CONVERSATIONAL FOLLOW-UPS:",
    '- When the user refers to "that customer", "the first quotation", "the second one", "the previous order", or "those invoices", resolve the reference against this list.',
    '- Ordinals ("first", "second", "third", "last") refer to the position/order of that entity type in the list.',
    '- If multiple candidates are plausible (e.g. "that customer" when multiple customers are listed, or "the first one" across multiple types), ask ONE concise clarification question. Do not guess arbitrarily.',
    "- If memory is insufficient or no matching entity is in this list, ask for clarification or perform a fresh database lookup tool call.",
    "- Internal database IDs ('id') are strictly for passing to tool arguments (e.g. quoteId, customerId). NEVER show raw database IDs in your user-visible responses; always refer to records by their display name or document code.",
    "- Records in this list may have changed or been deleted in the database since retrieval. Always verify fresh data via tools when answering state or proposing actions.",
    "RECENT RECORDS:",
  ];

  entities.forEach((entity, idx) => {
    const parts: string[] = [`[${idx + 1}]`, `${entity.entityType}: "${entity.displayName}"`];
    if (entity.identifier) parts.push(`code: ${entity.identifier}`);
    parts.push(`id: ${entity.recordId}`);
    parts.push(`pos: ${entity.position}`);

    if (entity.metadata) {
      if (entity.metadata.status) parts.push(`status: ${entity.metadata.status}`);
      if (entity.metadata.stage) parts.push(`stage: ${entity.metadata.stage}`);
      if (typeof entity.metadata.amount === "number") parts.push(`amount: ${entity.metadata.amount}`);
      if (entity.metadata.customerName) parts.push(`customer: "${entity.metadata.customerName}"`);
      if (entity.metadata.date) parts.push(`date: ${entity.metadata.date}`);
    }

    lines.push(`- ${parts.join(" | ")}`);
  });

  return lines.join("\n");
}

export type ResolutionStatus = "resolved" | "ambiguous" | "not_found" | "out_of_bounds";

export interface ResolutionResult {
  status: ResolutionStatus;
  entity?: ConversationalEntity;
  candidates?: ConversationalEntity[];
  message?: string;
}

/**
 * Deterministically resolve a conversational reference from recentEntities.
 * Handles ordinals (first, second, third, last), demonstratives (that, this),
 * previous/latest references, exact codes, and ambiguity detection across multiple
 * result sets and entity types.
 */
export function resolveConversationalEntity(
  query: string,
  entities: ConversationalEntity[],
  targetEntityType?: string,
): ResolutionResult {
  const normalizedQuery = query.toLowerCase().trim();

  // 1. Determine target entity type
  let entityType = targetEntityType;
  if (!entityType) {
    // If query has "convert X to/into Y", X is the source entity to resolve from memory
    const convertMatch = normalizedQuery.match(/\b(?:convert|turn|transform)\s+(.+?)\s+(?:to|into)\b/i);
    const scopeText = convertMatch ? convertMatch[1] : normalizedQuery;

    // If query has "create/add/draft <action> for/from/to <target>", the referenced record is the target
    const actionMatch = normalizedQuery.match(/\b(?:create|add|draft|assign|make|open)\s+(?:a\s+)?([a-z_]+)\s+(?:for|to|with|about)\s+(.+)$/i);

    let candidatesText = scopeText;
    if (actionMatch) {
      candidatesText = actionMatch[2];
    }

    const typeDetect = (txt: string) => {
      if (/\b(?:customers?|clients?)\b/i.test(txt)) return "customer";
      if (/\b(?:quotes?|quotations?)\b/i.test(txt)) return "quote";
      if (/\b(?:sales\s+orders?|orders?)\b/i.test(txt)) return "sales_order";
      if (/\b(?:invoices?)\b/i.test(txt)) return "invoice";
      if (/\b(?:vendor\s+bills?|bills?)\b/i.test(txt)) return "vendor_bill";
      if (/\b(?:leads?)\b/i.test(txt)) return "lead";
      if (/\b(?:opportunit(?:y|ies))\b/i.test(txt)) return "opportunity";
      if (/\b(?:accounts?)\b/i.test(txt)) return "account";
      if (/\b(?:contacts?)\b/i.test(txt)) return "contact";
      if (/\b(?:projects?)\b/i.test(txt)) return "project";
      if (/\b(?:tasks?)\b/i.test(txt)) return "task";
      if (/\b(?:purchase\s+orders?|pos?)\b/i.test(txt)) return "purchase_order";
      if (/\b(?:products?|items?)\b/i.test(txt)) return "product";
      if (/\b(?:employees?)\b/i.test(txt)) return "employee";
      return undefined;
    };

    entityType = typeDetect(candidatesText);

    // If still not found and no action match was triggered, check normalizedQuery
    if (!entityType && !actionMatch) {
      entityType = typeDetect(normalizedQuery);
    }
  }

  if (!Array.isArray(entities) || entities.length === 0) {
    const typeLabel = entityType ? entityType.replace(/_/g, " ") : "record";
    return {
      status: "not_found",
      message: `No recent ${typeLabel} was found in conversational memory. Please specify the name or number.`,
    };
  }

  // Check direct identifier matches in memory first (e.g. "QT-001")
  for (const item of entities) {
    if (item.identifier && normalizedQuery.includes(item.identifier.toLowerCase())) {
      return { status: "resolved", entity: item };
    }
  }

  // If no specific entity type was detected or supplied:
  if (!entityType) {
    const distinctTypes = Array.from(new Set(entities.map((e) => e.entityType)));
    if (distinctTypes.length === 1) {
      entityType = distinctTypes[0];
    } else {
      // Multiple entity types exist and query is generic (e.g. "the first one", "that one")
      const isOrdinal = /\b(?:1st|first|2nd|second|3rd|third|last|final)\b/i.test(normalizedQuery);
      const isDemonstrative = /\b(?:that|this|the|previous|latest)\s+one\b/i.test(normalizedQuery);

      if (isOrdinal || isDemonstrative) {
        const candidateDescriptions = distinctTypes.map((type) => {
          const match = entities.find((e) => e.entityType === type);
          return `${type.replace(/_/g, " ")} "${match?.displayName || match?.identifier || ""}"`;
        });
        return {
          status: "ambiguous",
          candidates: entities,
          message: `Which record did you mean: ${candidateDescriptions.join(", or ")}?`,
        };
      }
      return {
        status: "not_found",
        message: "Could you specify which record type you mean (customer, quote, order, invoice, etc.)?",
      };
    }
  }

  // Filter candidates matching target entity type
  const matching = entities.filter((e) => e.entityType === entityType);
  if (matching.length === 0) {
    return {
      status: "not_found",
      message: `No recent ${entityType.replace(/_/g, " ")} was found in conversational memory.`,
    };
  }

  // 2. Check for ordinal reference
  let requestedOrdinal: number | "last" | undefined;
  if (/\b(?:1st|first)\b/i.test(normalizedQuery)) requestedOrdinal = 1;
  else if (/\b(?:2nd|second)\b/i.test(normalizedQuery)) requestedOrdinal = 2;
  else if (/\b(?:3rd|third)\b/i.test(normalizedQuery)) requestedOrdinal = 3;
  else if (/\b(?:4th|fourth)\b/i.test(normalizedQuery)) requestedOrdinal = 4;
  else if (/\b(?:5th|fifth)\b/i.test(normalizedQuery)) requestedOrdinal = 5;
  else if (/\b(?:6th|sixth)\b/i.test(normalizedQuery)) requestedOrdinal = 6;
  else if (/\b(?:7th|seventh)\b/i.test(normalizedQuery)) requestedOrdinal = 7;
  else if (/\b(?:8th|eighth)\b/i.test(normalizedQuery)) requestedOrdinal = 8;
  else if (/\b(?:9th|ninth)\b/i.test(normalizedQuery)) requestedOrdinal = 9;
  else if (/\b(?:10th|tenth)\b/i.test(normalizedQuery)) requestedOrdinal = 10;
  else if (/\b(?:last|final)\b/i.test(normalizedQuery)) requestedOrdinal = "last";

  if (requestedOrdinal !== undefined) {
    if (requestedOrdinal === "last") {
      return { status: "resolved", entity: matching[matching.length - 1] };
    }

    // Match by position
    const posMatches = matching.filter((e) => e.position === requestedOrdinal);

    if (posMatches.length === 1) {
      return { status: "resolved", entity: posMatches[0] };
    }

    if (posMatches.length > 1) {
      // Ambiguity rule: multiple result sets contain a record with position === requestedOrdinal!
      const descriptions = posMatches.map((c) => `"${c.displayName}"${c.identifier ? ` (${c.identifier})` : ""}`);
      return {
        status: "ambiguous",
        candidates: posMatches,
        message: `More than one ${entityType.replace(/_/g, " ")} matches position ${requestedOrdinal} from your recent queries. Which one did you mean: ${descriptions.join(" or ")}?`,
      };
    }

    // Position was not explicitly matched (e.g. requested 3, but only 2 items)
    if (requestedOrdinal > matching.length) {
      return {
        status: "out_of_bounds",
        message: `Only ${matching.length} ${entityType.replace(/_/g, " ")}(s) were retrieved in recent records. Cannot resolve item #${requestedOrdinal}.`,
      };
    }

    // Fallback to array index if positions were non-standard
    return { status: "resolved", entity: matching[requestedOrdinal - 1] };
  }

  // 3. Demonstrative or Latest/Previous Reference
  const isLatestOrPrevious = /\b(?:previous|latest|last|most\s+recent)\b/i.test(normalizedQuery);
  if (isLatestOrPrevious) {
    // Unambiguously the most recently retrieved entity of this type
    return { status: "resolved", entity: matching[matching.length - 1] };
  }

  // If there's only 1 entity of this type, "that [entity]" / "the [entity]" is unambiguous
  if (matching.length === 1) {
    return { status: "resolved", entity: matching[0] };
  }

  // If there are multiple entities of this type and the query is "that customer" / "the quote"
  const isGenericSingular = /\b(?:that|this|the)\s+(?:customer|client|quote|quotation|order|invoice|bill|lead|opportunity|account|project|task|item|product)\b/i.test(normalizedQuery);
  if (isGenericSingular) {
    // Ambiguity rule: multiple candidates exist and user didn't specify which one
    const descriptions = matching.map((c) => `"${c.displayName}"${c.identifier ? ` (${c.identifier})` : ""}`);
    return {
      status: "ambiguous",
      candidates: matching,
      message: `You have multiple recent ${entityType.replace(/_/g, " ")} records (${descriptions.join(", ")}). Which one did you mean?`,
    };
  }

  // Name or partial display name match
  for (const item of matching) {
    const name = item.displayName.toLowerCase();
    if (normalizedQuery.includes(name)) {
      return { status: "resolved", entity: item };
    }
  }

  // If multiple candidates exist and no other heuristic resolved it
  const descriptions = matching.map((c) => `"${c.displayName}"${c.identifier ? ` (${c.identifier})` : ""}`);
  return {
    status: "ambiguous",
    candidates: matching,
    message: `Which ${entityType.replace(/_/g, " ")} did you mean: ${descriptions.join(" or ")}?`,
  };
}

/**
 * High-level helper: extracts entities from work results and persists to working memory.
 */
export async function captureAndPersistMemory(
  scope: BrainScope,
  work: Array<{ tool: string; args: unknown; result: unknown }>,
): Promise<ConversationalEntity[]> {
  if (!Array.isArray(work) || work.length === 0) return [];
  if (!scope.tenantId || !scope.userId || !scope.conversationId) return [];

  const extracted = extractEntitiesFromWork(work, new Date());
  if (extracted.length === 0) return [];

  await persistRecentEntities(scope, extracted);
  return extracted;
}
