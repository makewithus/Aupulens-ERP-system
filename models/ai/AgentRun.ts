import mongoose, { Model, Schema } from "mongoose";

/**
 * PLT-13 (Cross-module 03 p. 12): one `agent_runs` row per `llm.run()` / `llm.embed()` call,
 * recording the provider and model that answered (and each failed attempt) so cost and
 * accuracy can be compared across routes. Append-only; written by lib/llm only.
 */
export interface IAgentRunAttempt {
  provider: string;
  model: string;
  ok: boolean;
  error?: string;
  status?: number;
}

// Plain interface (not `extends Document`): Document.model() would clash with the `model` field.
export interface IAgentRun {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  agentId: string;
  tier: string;
  kind: "run" | "embed";
  provider?: string;
  model?: string;
  routeScope: string;
  attempts: IAgentRunAttempt[];
  usage: { input: number; cachedInput: number; output: number };
  latencyMs: number;
  ok: boolean;
  error?: string;
  createdAt: Date;
}

const AgentRunSchema = new Schema<IAgentRun>(
  {
    tenantId: { type: String, required: true },
    agentId: { type: String, required: true },
    tier: { type: String, required: true },
    kind: { type: String, enum: ["run", "embed"], default: "run" },
    provider: String,
    model: String,
    routeScope: { type: String, required: true },
    attempts: {
      type: [{ _id: false, provider: String, model: String, ok: Boolean, error: String, status: Number }],
      default: [],
    },
    usage: {
      input: { type: Number, default: 0 },
      cachedInput: { type: Number, default: 0 },
      output: { type: Number, default: 0 },
    },
    latencyMs: { type: Number, default: 0 },
    ok: { type: Boolean, required: true },
    error: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "agent_runs" },
);

AgentRunSchema.index({ tenantId: 1, agentId: 1, createdAt: -1 });
AgentRunSchema.index({ tenantId: 1, provider: 1, model: 1, createdAt: -1 });

const AgentRun: Model<IAgentRun> =
  (mongoose.models.AgentRun as Model<IAgentRun>) || mongoose.model<IAgentRun>("AgentRun", AgentRunSchema);
export default AgentRun;
