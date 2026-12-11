import mongoose, { Schema, type Model } from "mongoose";
import type { DimensionKind } from "./Dimension";

/**
 * PLT-04 (CM03 p. 7): Declarative dimension derivation rules (`dimension_rules`).
 * Evaluates in descending priority order to populate missing document/line dimensions.
 * Does not extend Mongoose `Document` so schema property `set` matches the CM03 spec cleanly.
 */
export interface IDimensionRule {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  name: string;
  eventType: string;
  when?: unknown;
  set: Partial<Record<DimensionKind, string>>;
  priority: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DimensionRuleSchema = new Schema<IDimensionRule>(
  {
    tenantId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    eventType: { type: String, required: true, trim: true, default: "*" },
    when: { type: Schema.Types.Mixed },
    set: {
      branch: { type: String, trim: true },
      department: { type: String, trim: true },
      costCentre: { type: String, trim: true },
      project: { type: String, trim: true },
      warehouse: { type: String, trim: true },
    },
    priority: { type: Number, required: true, default: 100 },
    active: { type: Boolean, default: true },
  },
  { collection: "dimension_rules", timestamps: true },
);

DimensionRuleSchema.index({ tenantId: 1, active: 1, eventType: 1, priority: -1 });

const DimensionRule: Model<IDimensionRule> =
  (mongoose.models.DimensionRule as Model<IDimensionRule>) ||
  mongoose.model<IDimensionRule>("DimensionRule", DimensionRuleSchema);

export default DimensionRule;

