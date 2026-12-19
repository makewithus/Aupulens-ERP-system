/**
 * PLT-12 (Cross-module 03 p. 15, D41): Record-anything for the new docKinds. One extract-tier call
 * (`llm.run`, provider-neutral image/text parts, strict docKind schema), one ExtractedDocument, then
 * either a create_doc proposal for the kind's module agent (draft only; it runs through the kernel when
 * a person approves it) or an inbox item when the kind has no kernel document type or the party/items
 * cannot be matched. Nothing is created on the ERP side here.
 */
import mongoose from "mongoose";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import { llm, type LlmPart } from "@/lib/llm";
import { detectPromptInjectionAttempt, wrapUntrustedDocumentContent } from "@/lib/security/promptInjection";
import { appendAudit } from "@/lib/audit/chain";
import { propose, raiseAttention, type Subject } from "@/lib/agents/proposals";
import { escapeRegex } from "@/lib/utils/regex";
import { DOC_INTEL_STATUS } from "./extractionSchemas";
import type { ExtractedContent } from "./textExtract";
import { DOC_KINDS, DOC_KIND_SCHEMA, DOC_KIND_SYSTEM, coerceDocKind, type DocKind, type DocKindExtraction, type DocKindLine } from "./docKinds";

/** `agent_runs.agentId` of the extraction call (the per-kind module agent raises the proposal). */
export const DOC_INTEL_AGENT = "doc-intel";
const MAX_LINES = 100;

export async function extractDocKind(tenantId: string, content: ExtractedContent, declared?: DocKind): Promise<DocKindExtraction> {
  const input: LlmPart[] = [
    ...(declared ? [{ type: "text" as const, text: `The uploader says this document is a ${declared}.` }] : []),
    content.kind === "image" && content.imageDataUrl
      ? { type: "image" as const, dataUrl: content.imageDataUrl }
      : { type: "text" as const, text: wrapUntrustedDocumentContent(content.text.slice(0, 12000), declared || "doc_kind").wrapped },
  ];
  const res = await llm.run({
    tier: "extract", tenantId, agentId: DOC_INTEL_AGENT, system: DOC_KIND_SYSTEM, input,
    output: { name: "doc_kind_extraction", schema: DOC_KIND_SCHEMA }, maxOutputTokens: 2000,
  });
  return coerceDocKind(res.output, declared);
}

async function matchParty(tenantId: string, ext: DocKindExtraction): Promise<string | null> {
  if (ext.partyGstin) {
    const byGst = await Customer.findOne({ tenantId, gstin: ext.partyGstin }).select("_id").lean<{ _id: unknown } | null>();
    if (byGst) return String(byGst._id);
  }
  if (!ext.partyName) return null;
  const byName = await Customer.findOne({ tenantId, "header.name": { $regex: `^${escapeRegex(ext.partyName)}$`, $options: "i" } }).select("_id").lean<{ _id: unknown } | null>();
  return byName ? String(byName._id) : null;
}

type MatchedLine = DocKindLine & { productId: string | null };
async function matchLines(tenantId: string, lines: DocKindLine[]): Promise<MatchedLine[]> {
  const out: MatchedLine[] = [];
  for (const l of lines.slice(0, MAX_LINES)) {
    const or: Record<string, unknown>[] = [];
    if (l.sku) or.push({ "tab_general_information.default_code": l.sku });
    if (l.description) or.push({ "header.name": { $regex: `^${escapeRegex(l.description)}$`, $options: "i" } });
    const p = or.length ? await Product.findOne({ tenantId, $or: or }).select("_id").lean<{ _id: unknown } | null>() : null;
    out.push({ ...l, productId: p ? String(p._id) : null });
  }
  return out;
}

/** yyyy-mm-dd → midday IST (no day drift in any server zone); anything else → undefined (the doc default applies). */
const istDate = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00+05:30`).toISOString() : undefined);

function draftData(kind: DocKind, docId: string, partnerId: string | null, lines: MatchedLine[], ext: DocKindExtraction): Record<string, unknown> {
  const orderLines = lines.map((l) => ({
    ...(l.productId ? { productId: l.productId } : {}),
    name: l.description || l.sku, productQty: l.quantity, priceUnit: l.unitPrice, priceSubtotal: l.amount,
  }));
  if (kind === "customer_po") {
    return { header: { name: `DRAFT/SO-DI-${docId}`, partnerId, dateOrder: istDate(ext.documentDate) }, orderLines, otherInfo: { clientOrderRef: ext.reference } };
  }
  if (kind === "quotation") return { name: `DRAFT/PO-DI-${docId}`, partnerId, dateOrder: istDate(ext.documentDate), orderLines };
  // delivery_note → incoming stock move (a receipt to validate)
  return {
    reference: `DI-${docId}`, moveType: "incoming", scheduledDate: istDate(ext.expectedDate) ?? istDate(ext.documentDate),
    lines: lines.map((l) => ({ productId: l.productId, productName: l.description || l.sku, demand: l.quantity, unitCost: l.unitPrice })),
    notes: `Supplier delivery note ${ext.reference || ""} from ${ext.partyName || "unknown supplier"}`.replace(/\s+/g, " ").trim(),
  };
}

export interface RecordOutcome {
  documentId: string;
  docKind: DocKind;
  extraction: DocKindExtraction;
  proposalId?: string;
  attentionItemId?: string;
  promptInjectionFlagged?: boolean;
}

/** Store the extraction and raise the kind's proposal or inbox item. */
export async function proposeFromExtraction(input: { tenantId: string; documentId: string; extraction: DocKindExtraction; requestedBy?: string }): Promise<{ proposalId?: string; attentionItemId?: string }> {
  const { tenantId, documentId, extraction: ext } = input;
  const spec = DOC_KINDS[ext.docKind];
  const subject: Subject = { type: "document.extracted", id: documentId, label: `${spec.label} ${ext.reference || ext.partyName}`.trim() };
  const evidence = [{ label: `Extracted ${spec.label}`, ref: `/api/document-intelligence/${documentId}` }];
  const amountMinor = Math.round(ext.totalAmount * 100);
  const attention = async (why: string) => {
    const item = await raiseAttention({
      tenantId, agentId: spec.agentId, kind: "exception", dedupeKey: `docintel:${documentId}`,
      title: `Review ${subject.label}`, why, subject, evidence, ...(amountMinor > 0 ? { amountMinor } : {}),
    });
    return { attentionItemId: String(item?._id) };
  };

  if (!spec.docType) return attention(`${spec.label} has no ERP document type yet: review the extracted data.`);
  const partnerId = await matchParty(tenantId, ext);
  const lines = await matchLines(tenantId, ext.lines);
  const missing: string[] = [];
  if (!partnerId && ext.docKind !== "delivery_note") missing.push(`no customer/supplier matches "${ext.partyName || ext.partyGstin || "(none)"}"`);
  if (!lines.length) missing.push("no line items were read");
  // Sales order lines may stay free text; purchase orders and stock moves need a product on every line.
  const unmatched = ext.docKind === "customer_po" ? [] : lines.filter((l) => !l.productId);
  if (unmatched.length) missing.push(`no product matches ${unmatched.map((l) => `"${l.description || l.sku}"`).join(", ")}`);
  if (missing.length) return attention(`Cannot draft a ${spec.docType} yet: ${missing.join("; ")}.`);

  const { proposal } = await propose({
    tenantId, agentId: spec.agentId, kind: "create_doc",
    params: { docType: spec.docType, data: draftData(ext.docKind, documentId, partnerId, lines, ext) },
    subject,
    preview: { summary: `Draft ${spec.docType} from ${subject.label}`, reason: `Read from an uploaded ${spec.label} (Document Intelligence).`, evidence },
    confidence: ext.confidence / 100,
    ...(amountMinor > 0 ? { amountMinor } : {}),
    ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
  });
  return { proposalId: String(proposal._id) };
}

export async function recordDocument(input: {
  tenantId: string; userId: string; fileName: string; fileHash?: string; content: ExtractedContent; declared?: DocKind;
}): Promise<RecordOutcome> {
  const extraction = await extractDocKind(input.tenantId, input.content, input.declared);
  // AIG-08: the same text the model saw; a document carrying instructions never drafts anything on its own.
  const injection = input.content.kind === "image" ? null : detectPromptInjectionAttempt(input.content.text.slice(0, 12000));
  const flagged = Boolean(injection?.suspicious);
  const doc = await ExtractedDocument.create({
    tenantId: input.tenantId, docType: extraction.docKind, fileName: input.fileName, status: DOC_INTEL_STATUS.EXTRACTED,
    extraction: extraction as unknown as Record<string, unknown>, aiConfidence: extraction.confidence,
    createdBy: new mongoose.Types.ObjectId(input.userId), ...(input.fileHash ? { fileHash: input.fileHash } : {}),
    ...(flagged ? { promptInjectionFlagged: true } : {}),
  });
  const documentId = String(doc._id);
  if (flagged) {
    await appendAudit({
      tenantId: input.tenantId, objectType: "extracted_document", objectId: doc._id, action: "prompt_injection_flagged",
      actor: { kind: "agent", id: DOC_INTEL_AGENT }, reason: "Document text contains instruction-like content (AIG-08)",
      after: { patterns: injection!.matchedPatterns.length },
    });
    const spec = DOC_KINDS[extraction.docKind];
    const item = await raiseAttention({
      tenantId: input.tenantId, agentId: spec.agentId, kind: "exception", dedupeKey: `docintel:${documentId}`,
      title: `Review ${spec.label} ${input.fileName}`.trim(),
      why: "The document contains text that looks like instructions to the AI; nothing was drafted from it. Check it by hand.",
      subject: { type: "document.extracted", id: documentId, label: input.fileName },
      evidence: [{ label: `Extracted ${spec.label}`, ref: `/api/document-intelligence/${documentId}` }],
    });
    return { documentId, docKind: extraction.docKind, extraction, attentionItemId: String(item?._id), promptInjectionFlagged: true };
  }
  const raised = await proposeFromExtraction({ tenantId: input.tenantId, documentId, extraction, requestedBy: input.userId });
  return { documentId, docKind: extraction.docKind, extraction, ...raised };
}
