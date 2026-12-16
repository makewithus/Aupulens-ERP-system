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
  /** §69.4 ai_actions compatible trace fields (extend-and-alias per Decision A2). */
  region?: string;
  promptTemplateId?: string;
  inputHash?: string;
  output?: string;
  toolsCalled?: string[];
  costPaise?: number;
  autonomy?: "act" | "assist" | "ask";
  approval?: { required?: boolean; by?: string; at?: Date };
  undoneBy?: string;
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
    region: String,
    promptTemplateId: String,
    inputHash: String,
    output: String,
    toolsCalled: { type: [String], default: undefined },
    costPaise: Number,
    autonomy: { type: String, enum: ["act", "assist", "ask"] },
    approval: {
      type: new Schema({ required: Boolean, by: String, at: Date }, { _id: false }),
      default: undefined,
    },
    undoneBy: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "agent_runs" },
);

for (const hook of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  AgentRunSchema.pre(hook, function () {
    throw new Error(`agent_runs is append-only; ${hook} is not allowed.`);
  });
}

AgentRunSchema.index({ tenantId: 1, agentId: 1, createdAt: -1 });
AgentRunSchema.index({ tenantId: 1, provider: 1, model: 1, createdAt: -1 });

const AgentRun: Model<IAgentRun> =
  (mongoose.models.AgentRun as Model<IAgentRun>) || mongoose.model<IAgentRun>("AgentRun", AgentRunSchema);
export default AgentRun;
