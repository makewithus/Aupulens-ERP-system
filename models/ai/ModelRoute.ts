import mongoose, { Model, Schema } from "mongoose";
import { MODEL_TIERS, type ModelTier, type RouteTarget } from "@/lib/llm/port";

/**
 * PLT-13 (Cross-module 03 p. 11): `model_routes` maps {tenantId | "*", tier} to a provider
 * target plus an ordered fallback list. Switching provider is a data change, not a deploy.
 * Written only by `setModelRoute` (lib/llm/routes.ts), which enforces residency and the eval gate.
 */
// Plain interface (not `extends Document`): Document.model() would clash with the `model` field.
export interface IModelRoute extends RouteTarget {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  tier: ModelTier;
  fallback: RouteTarget[];
  /** Eval scores (0..1) per suite id (GT-* golden fixtures, agent eval sets) this target passed. */
  evalScores: Record<string, number>;
  /** embed tier only: "reembedding" while the re-embed job builds vectors for the new target. */
  status: "active" | "reembedding";
  /** embed tier only: the target still serving queries until the re-embed completes. */
  previous?: RouteTarget;
  version: number;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const TargetSchema = new Schema<RouteTarget>(
  {
    provider: { type: String, required: true },
    model: { type: String, required: true },
    deployment: String,
    region: String,
  },
  { _id: false },
);

const ModelRouteSchema = new Schema<IModelRoute>(
  {
    tenantId: { type: String, required: true },
    tier: { type: String, enum: MODEL_TIERS as unknown as string[], required: true },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    deployment: String,
    region: String,
    fallback: { type: [TargetSchema], default: [] },
    evalScores: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ["active", "reembedding"], default: "active" },
    previous: { type: TargetSchema, default: undefined },
    version: { type: Number, default: 1 },
    updatedBy: String,
  },
  { timestamps: true, collection: "model_routes" },
);

ModelRouteSchema.index({ tenantId: 1, tier: 1 }, { unique: true });

const ModelRoute: Model<IModelRoute> =
  (mongoose.models.ModelRoute as Model<IModelRoute>) || mongoose.model<IModelRoute>("ModelRoute", ModelRouteSchema);
export default ModelRoute;
