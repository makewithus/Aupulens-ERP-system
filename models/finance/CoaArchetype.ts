import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * §62.3.2 `coa_archetypes` (coaTemplate): stored copies of a pack's starting-chart files (`packs/<pack>/coa/*.json`:
 * the base chart and the archetype / legal-form / standard additions), one document per (archetypeId, version),
 * written only by the pack seeder. A version is immutable. Proposals read the bundled files (`startingChart.ts`).
 */
export interface ICoaArchetype extends Document {
  archetypeId: string;
  version: number;
  packId: string;
  kind: "base" | "addition";
  definition: Record<string, unknown>;
}

const CoaArchetypeSchema = new Schema<ICoaArchetype>(
  {
    archetypeId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    packId: { type: String, required: true },
    kind: { type: String, enum: ["base", "addition"], required: true },
    definition: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, collection: "coa_archetypes", minimize: false },
);

CoaArchetypeSchema.index({ archetypeId: 1, version: 1 }, { unique: true });

const CoaArchetype: Model<ICoaArchetype> =
  (mongoose.models.CoaArchetype as Model<ICoaArchetype>) ||
  mongoose.model<ICoaArchetype>("CoaArchetype", CoaArchetypeSchema);

export default CoaArchetype;
