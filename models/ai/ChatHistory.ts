import mongoose, { Schema, Document, Model } from "mongoose";

export type AiModule =
  | "admin"
  | "finance"
  | "hr"
  | "sales"
  | "inventory"
  | "manufacturing"
  | "crm"
  | "projects";

export interface IChatMessage {
  role: "user" | "assistant";
  content: string;
  erpCreditsUsed?: 0;
  timestamp: Date;
}

export interface ConversationalEntity {
  /** Entity category: e.g. "customer", "quote", "sales_order", "invoice", "product", "lead", "opportunity", "project", "task", "purchase_order" */
  entityType: string;
  /** MongoDB record ID string */
  recordId: string;
  /** Human-readable document code or identifier (e.g. "QT-000001", "SO-000021", "INV-0004", "CUST-0012") */
  identifier?: string;
  /** Human-readable label or name (e.g. "Acme Corp", "Industrial Inverter") */
  displayName: string;
  /** 1-based ordinal position in recent query result set (1 = first, 2 = second) */
  position?: number;
  /** Timestamp when this entity was retrieved / referenced in the conversation */
  retrievedAt: Date;
  /** Minimal disambiguation metadata (e.g. { status: "sent", totalAmount: 47200, module: "sales" }) */
  metadata?: Record<string, unknown>;
}

export const MAX_RECENT_ENTITIES = 10;

/**
 * Bounds the retained entities list to at most MAX_RECENT_ENTITIES (10).
 * Preserves the most recent entries and drops older ones.
 */
export function boundRecentEntities(
  entities: ConversationalEntity[] | undefined | null,
  limit: number = MAX_RECENT_ENTITIES,
): ConversationalEntity[] {
  if (!Array.isArray(entities)) return [];
  if (entities.length <= limit) return [...entities];
  return entities.slice(-limit);
}

export interface IChatHistory extends Document {
  tenantId: string;
  userId: mongoose.Types.ObjectId;
  /** Stable client-generated or server-assigned ID that groups turns together */
  conversationId: string;
  /** Which ERP module owns this conversation */
  module: AiModule;
  title: string;
  messages: IChatMessage[];
  messageCount?: number;
  lastErpQuery?: Record<string, unknown>;
  pendingQuoteProposalId?: mongoose.Types.ObjectId;
  pendingCustomerProposalId?: mongoose.Types.ObjectId;
  pendingRoleProposalId?: mongoose.Types.ObjectId;
  pendingCustomerUpdateProposalId?: mongoose.Types.ObjectId;
  /** Bounded list of recently retrieved ERP records for cross-turn conversational reference resolution */
  recentEntities?: ConversationalEntity[];
  summary?: string;
  summaryVersion?: number;
  summarySourceCount?: number;
  summaryUpdatedAt?: Date;
  isArchived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const ChatMessageSchema = new Schema({
  role: { type: String, enum: ["user", "assistant"], required: true },
  content: { type: String, required: true },
  timestamp: { type: Date, default: Date.now, required: true },
  requestId: { type: String, maxlength: 100 },
  erpCreditsUsed: { type: Number, enum: [0] },
  status: { type: String, enum: ["completed", "failed", "pending"], default: "completed" },
});

export const ConversationalEntitySchema = new Schema(
  {
    entityType: { type: String, required: true },
    recordId: { type: String, required: true },
    identifier: { type: String, maxlength: 100 },
    displayName: { type: String, required: true, maxlength: 200 },
    position: { type: Number, min: 1 },
    retrievedAt: { type: Date, default: Date.now, required: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

const AI_MODULES: AiModule[] = [
  "admin", "finance", "hr", "sales", "inventory", "manufacturing", "crm", "projects",
];

const ChatHistorySchema: Schema<IChatHistory> = new Schema(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    conversationId: { type: String, required: true },
    module: { type: String, enum: AI_MODULES, required: true },
    title: { type: String, required: true },
    messages: [ChatMessageSchema],
    messageCount: { type: Number, default: 0 },
    lastErpQuery: { type: Schema.Types.Mixed },
    pendingQuoteProposalId: { type: Schema.Types.ObjectId },
    pendingCustomerProposalId: { type: Schema.Types.ObjectId },
    pendingRoleProposalId: { type: Schema.Types.ObjectId },
    pendingCustomerUpdateProposalId: { type: Schema.Types.ObjectId },
    recentEntities: {
      type: [ConversationalEntitySchema],
      default: undefined,
    },
    summary: { type: String, maxlength: 12000 },
    summaryVersion: { type: Number, default: 0 },
    summarySourceCount: { type: Number, default: 0 },
    summaryUpdatedAt: { type: Date },
    isArchived: { type: Boolean, default: false },
  },
  { timestamps: true },
);

ChatHistorySchema.pre("save", function () {
  if (this.recentEntities && this.recentEntities.length > MAX_RECENT_ENTITIES) {
    this.recentEntities = this.recentEntities.slice(-MAX_RECENT_ENTITIES);
  }
});

// Existing query indexes (preserved)
ChatHistorySchema.index({ userId: 1, createdAt: -1 });
ChatHistorySchema.index({ userId: 1, isArchived: 1 });
// New: look up / upsert a conversation by its ID within a tenant
ChatHistorySchema.index({ tenantId: 1, conversationId: 1 }, { unique: true });
// Quickly list all conversations for a module within a tenant
ChatHistorySchema.index({ tenantId: 1, module: 1, createdAt: -1 });
ChatHistorySchema.index({ tenantId: 1, userId: 1, isArchived: 1, updatedAt: -1 });

const ChatHistory: Model<IChatHistory> =
  (mongoose.models?.ChatHistory as Model<IChatHistory>) ||
  mongoose.model<IChatHistory>("ChatHistory", ChatHistorySchema);

export default ChatHistory;
