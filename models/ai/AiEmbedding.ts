import mongoose, { Schema, Model } from "mongoose";

/**
 * Stored text embeddings for scoped RAG (Scope E — AI Studio knowledge base).
 *
 * Each row is one chunk of a tenant's own business data (an invoice, a CRM
 * note) plus its text-embedding-ada-002 vector (1536 dims). Retrieval is
 * tenant-scoped so one workspace's knowledge base can never leak into another's
 * answers. If a MongoDB Atlas Vector Search index named "ai_embedding_index"
 * exists on `embedding`, lib/ai/rag.ts uses $vectorSearch; otherwise it falls
 * back to in-memory cosine similarity over this collection (documented).
 *
 * PLT-11 (Cross-module 03 p. 15, P7): this is the platform `embeddings` collection. Spec field →
 * stored field: subject.type → `sourceType` (a kernel docType such as "sales.order", or the legacy
 * "invoice"/"crm_note"), subject.id → `sourceId`, vector → `embedding`; plus `module` (the Brain module
 * whose users may see the row) and `chunk`. The Atlas index filters on tenantId, module and model.
 */
// Plain interface (not `extends Document`): Document.model() would clash with the PLT-13 `model` field.
export interface IAiEmbedding {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  sourceType: string;
  sourceId: string;
  /** PLT-11: Brain module gate for the row (sales, finance, inventory…). Absent on rows indexed before PLT-11 until re-indexed. */
  module?: string;
  /** PLT-11: chunk number within the subject; one chunk per subject today. */
  chunk: number;
  text: string;
  embedding: number[];
  /** PLT-13 provenance: vectors from different models are never mixed. Absent on legacy rows (env default model). */
  provider?: string;
  model?: string;
  dim?: number;
  /** Vector for the new embed target, built by the re-embed job and swapped in when every row has one. */
  pending?: { embedding: number[]; provider: string; model: string; dim: number };
  createdAt: Date;
  updatedAt: Date;
}

const AiEmbeddingSchema: Schema<IAiEmbedding> = new Schema(
  {
    tenantId: { type: String, required: true, index: true },
    sourceType: { type: String, required: true },
    sourceId: { type: String, required: true },
    module: String,
    chunk: { type: Number, default: 0 },
    text: { type: String, required: true },
    embedding: { type: [Number], required: true },
    provider: String,
    model: String,
    dim: Number,
    pending: {
      type: new Schema({ embedding: [Number], provider: String, model: String, dim: Number }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);

// One row per source doc per tenant — re-indexing upserts rather than duplicates.
AiEmbeddingSchema.index({ tenantId: 1, sourceType: 1, sourceId: 1 }, { unique: true });

const AiEmbedding: Model<IAiEmbedding> =
  (mongoose.models.AiEmbedding as Model<IAiEmbedding>) ||
  mongoose.model<IAiEmbedding>("AiEmbedding", AiEmbeddingSchema);

export default AiEmbedding;
