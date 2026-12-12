import mongoose from "mongoose";
import AiEmbedding from "@/models/ai/AiEmbedding";
import { getDocType } from "@/lib/kernel";
import { registerBusinessEventHandler, type BusinessEventHandler } from "@/lib/events/relay";
import { LlmRouteError } from "@/lib/llm/routes";
import { embeddingConfigured, upsertEmbedding } from "@/lib/ai/rag";
import { businessDate } from "@/lib/accounting/reportDate";

/**
 * PLT-11 (Cross-module 03 p. 15, P7): the semantic index. The outbox relay re-embeds a document on
 * every business event about it (handler `plt-11:semantic-index`, scheduler job `events-relay`), using
 * the PLT-13 embed tier. Rows live in AiEmbedding with the Brain module whose users may search them.
 * Payroll is never indexed (owner rule B06: the AI never shows salary).
 */

export const SEMANTIC_INDEX_HANDLER_ID = "plt-11:semantic-index";

/** Kernel docType → Brain module (the gate `search_index` filters on). Purchase lives in Finance. */
export const INDEXED_DOC_MODULES: Record<string, string> = {
  "sales.invoice": "sales",
  "sales.order": "sales",
  "sales.quote": "sales",
  "purchase.order": "finance",
  "purchase.bill": "finance",
  "inventory.transfer": "inventory",
  "mfg.production_order": "manufacturing",
  "projects.project": "projects",
};

/** Module event key → the docType its `documentId` names. `doc.created`/`doc.transitioned` carry docType in the payload. */
const EVENT_DOC_TYPE: Record<string, string> = {
  "sales.invoice.posted": "sales.invoice",
  "sales.order.status_changed": "sales.order",
  "sales.quote.status_changed": "sales.quote",
  "purchase.order.status_changed": "purchase.order",
  "purchase.bill.posted": "purchase.bill",
  "purchase.bill.payment_posted": "purchase.bill",
  "purchase.bill.status_changed": "purchase.bill",
  "inventory.move.executed": "inventory.transfer",
  "inventory.move.accounted": "inventory.transfer",
  "mfg.order.stage_changed": "mfg.production_order",
  "projects.project.status_changed": "projects.project",
};

/** Sales invoices keep the pre-PLT-11 subject type so the AI Studio index and the outbox write one row each. */
export const subjectType = (docType: string) => (docType === "sales.invoice" ? "invoice" : docType);

export function docTypeForEvent(eventKey: string, payload: Record<string, unknown>): string | undefined {
  const docType = eventKey === "doc.created" || eventKey === "doc.transitioned" ? String(payload.docType ?? "") : EVENT_DOC_TYPE[eventKey];
  return docType && INDEXED_DOC_MODULES[docType] ? docType : undefined;
}

const day = (v: unknown) => (v ? businessDate(new Date(v as string)) : undefined);

/** The text embedded for one document: label, number, status, party, total, date and notes, whichever exist. */
export function subjectText(docType: string, doc: Record<string, any>): string {
  const def = getDocType(docType);
  const number = def.getDocNumber?.(doc) ?? doc.name ?? doc.header?.name;
  const party = doc.customerName ?? doc.partnerName ?? doc.vendorName;
  const total = doc.totalAmount ?? doc.totals?.amountTotal ?? doc.amountTotal;
  const date = day(doc.invoiceDate ?? doc.dateOrder ?? doc.header?.dateOrder ?? doc.startDate ?? doc.createdAt);
  const notes = String(doc.notes ?? doc.description ?? "").slice(0, 500);
  return [
    `${docType.replace(/[._]/g, " ")} ${number ?? ""}`.trim(),
    doc[def.statusField] ? `status ${doc[def.statusField]}` : "",
    party ? `party ${party}` : "",
    typeof total === "number" ? `total ${total}` : "",
    date ? `dated ${date}` : "",
    notes ? `notes: ${notes}` : "",
  ].filter(Boolean).join(", ");
}

/** Re-embed one document (or drop its row when it no longer exists). No embed model configured → nothing to do. */
export async function indexSubject(tenantId: string, docType: string, documentId: string, session?: mongoose.ClientSession) {
  const brainModule = INDEXED_DOC_MODULES[docType];
  if (!brainModule || !mongoose.isValidObjectId(documentId) || !(await embeddingConfigured(tenantId))) return "skipped" as const;
  const doc = await getDocType(docType).model.findOne({ _id: documentId, tenantId }).session(session ?? null).lean<Record<string, any>>();
  if (!doc) {
    await AiEmbedding.deleteOne({ tenantId, sourceType: subjectType(docType), sourceId: documentId }, { session });
    return "removed" as const;
  }
  await upsertEmbedding(tenantId, subjectType(docType), documentId, subjectText(docType, doc), brainModule, session);
  return "indexed" as const;
}

export const semanticIndexHandler: BusinessEventHandler = {
  id: SEMANTIC_INDEX_HANDLER_ID,
  eventKeys: [...Object.keys(EVENT_DOC_TYPE), "doc.created", "doc.transitioned"],
  async handle(event, session) {
    const docType = docTypeForEvent(event.eventKey, event.payload);
    if (!docType) return;
    try {
      await indexSubject(event.tenantId, docType, String(event.payload.documentId ?? ""), session);
    } catch (e) {
      // A route/residency/provider setting won't fix itself on retry: skip rather than dead-letter every event. Transient errors retry.
      if (e instanceof LlmRouteError) {
        console.warn("[semantic-index] skipped", { eventKey: event.eventKey, code: e.code });
        return;
      }
      throw e;
    }
  },
};

export function ensureSemanticIndexRegistered(): void {
  registerBusinessEventHandler(semanticIndexHandler); // idempotent by handler id
}
