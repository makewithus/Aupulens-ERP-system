/**
 * PLT-12 (Cross-module 03 p. 15, D41): Document Intelligence reads more than vendor bills. Each new docKind
 * maps to a module agent and, where the kernel has a matching document type, a create_doc proposal
 * (a customer PO becomes a draft sales order, a supplier quotation a draft purchase order, a supplier
 * delivery note a draft incoming stock move). Kinds with no kernel document type raise an inbox item.
 * Pure: no models, no AI call (the extract-tier call lives in record.ts).
 */
import type { JsonSchema } from "@/lib/llm/port";
import { toNum, toStr } from "./extractionSchemas";

export const DOC_KINDS = {
  customer_po: { label: "Customer PO", agentId: "sales-desk", docType: "sales.order" },
  quotation: { label: "Supplier quotation", agentId: "buyer", docType: "purchase.order" },
  delivery_note: { label: "Supplier delivery note", agentId: "demand-planner", docType: "inventory.transfer" },
  packing_list: { label: "Packing list", agentId: "trade-compliance", docType: null },
  shipping_bill: { label: "Shipping bill", agentId: "trade-compliance", docType: null },
  resume: { label: "Resume", agentId: "hr-ops", docType: null },
  timesheet: { label: "Timesheet", agentId: "project-controller", docType: null },
} as const satisfies Record<string, { label: string; agentId: string; docType: string | null }>;

export type DocKind = keyof typeof DOC_KINDS;
export const DOC_KIND_VALUES = Object.keys(DOC_KINDS) as DocKind[];
export const isDocKind = (v: unknown): v is DocKind => typeof v === "string" && v in DOC_KINDS;

export interface DocKindLine { description: string; sku: string; quantity: number; unitPrice: number; amount: number }
export interface DocKindExtraction {
  docKind: DocKind;
  partyName: string;
  partyGstin: string;
  reference: string;
  documentDate: string;
  expectedDate: string;
  currency: string;
  lines: DocKindLine[];
  totalAmount: number;
  confidence: number;
  /** Kind-specific facts (resume skills, shipping bill port/HS codes…), as label/value pairs. */
  details: Array<{ key: string; value: string }>;
}

const str = { type: "string" };
const num = { type: "number" };
/** Strict structured-output schema (every key required, no open objects). */
export const DOC_KIND_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["docKind", "partyName", "partyGstin", "reference", "documentDate", "expectedDate", "currency", "lines", "totalAmount", "confidence", "details"],
  properties: {
    docKind: { type: "string", enum: DOC_KIND_VALUES },
    partyName: str, partyGstin: str, reference: str, documentDate: str, expectedDate: str, currency: str,
    lines: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["description", "sku", "quantity", "unitPrice", "amount"],
        properties: { description: str, sku: str, quantity: num, unitPrice: num, amount: num },
      },
    },
    totalAmount: num,
    confidence: num,
    details: { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "value"], properties: { key: str, value: str } } },
  },
};

export const DOC_KIND_SYSTEM = `You read business documents for an ERP and return only the requested JSON.
Classify the document as one of: ${DOC_KIND_VALUES.join(", ")}.
customer_po = a purchase order a customer sent us; quotation = a supplier's price quote to us; delivery_note = goods a supplier delivered to us;
packing_list / shipping_bill = export shipment papers; resume = a job applicant's CV; timesheet = hours worked per person/project.
partyName/partyGstin = the other business (customer or supplier), or the person for a resume/timesheet. Dates as yyyy-mm-dd when resolvable.
Put kind-specific facts in details. Extract only what is present; never invent a party, number or amount; use "" or 0 when missing.`;

/** Coerce the model's structured output; the caller's declared kind wins over the model's guess. */
export function coerceDocKind(raw: unknown, declared?: DocKind): DocKindExtraction {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const docKind = declared ?? (isDocKind(p.docKind) ? p.docKind : null);
  if (!docKind) throw new Error("The model did not return a supported docKind.");
  const lines = (Array.isArray(p.lines) ? p.lines : [])
    .map((l) => {
      const li = (l ?? {}) as Record<string, unknown>;
      const quantity = toNum(li.quantity) || 1;
      const unitPrice = toNum(li.unitPrice);
      return { description: toStr(li.description), sku: toStr(li.sku), quantity, unitPrice, amount: toNum(li.amount) || quantity * unitPrice };
    })
    .filter((l) => l.description || l.sku || l.amount > 0);
  return {
    docKind,
    partyName: toStr(p.partyName),
    partyGstin: toStr(p.partyGstin).toUpperCase(),
    reference: toStr(p.reference),
    documentDate: toStr(p.documentDate),
    expectedDate: toStr(p.expectedDate),
    currency: toStr(p.currency) || "INR",
    lines,
    totalAmount: toNum(p.totalAmount) || lines.reduce((s, l) => s + l.amount, 0),
    confidence: Math.max(0, Math.min(100, toNum(p.confidence))),
    details: (Array.isArray(p.details) ? p.details : [])
      .map((d) => ({ key: toStr((d as Record<string, unknown>)?.key), value: toStr((d as Record<string, unknown>)?.value) }))
      .filter((d) => d.key),
  };
}
