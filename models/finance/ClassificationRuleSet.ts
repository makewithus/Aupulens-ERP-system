import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * §62.3 `classification_rules`: stored copies of a pack's classificationRules (`packs/<pack>/classification/rules.json`),
 * one document per (rulesId, version), written only by the pack seeder. A version is immutable: a change ships
 * as a new version. Accounts derive their taxonomy from the bundled rules (`lib/accounting/classes/classificationRules.ts`).
 */
export interface IClassificationRuleSet extends Document {
  rulesId: string;
  version: number;
  packId: string;
  definition: Record<string, unknown>;
}

const ClassificationRuleSetSchema = new Schema<IClassificationRuleSet>(
  {
    rulesId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    packId: { type: String, required: true },
    definition: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, collection: "classification_rules", minimize: false },
);

ClassificationRuleSetSchema.index({ rulesId: 1, version: 1 }, { unique: true });

const ClassificationRuleSet: Model<IClassificationRuleSet> =
  (mongoose.models.ClassificationRuleSet as Model<IClassificationRuleSet>) ||
  mongoose.model<IClassificationRuleSet>("ClassificationRuleSet", ClassificationRuleSetSchema);

export default ClassificationRuleSet;
