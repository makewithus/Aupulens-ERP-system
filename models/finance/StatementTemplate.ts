import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * §62.5.1 `statement_templates`: stored copies of the pack's statement templates (`packs/<pack>/templates/*.json`),
 * one document per (templateId, version), written only by the pack seeder (`scripts/country-packs/seed.ts`).
 * A template version is immutable: a change ships as a new version. Statement runs read the bundled
 * templates and record (templateId, version), which names the stored document.
 */
export interface IStatementTemplate extends Document {
  templateId: string;
  version: number;
  packId: string;
  layoutId: string;
  statement: string;
  definition: Record<string, unknown>;
}

const StatementTemplateSchema = new Schema<IStatementTemplate>(
  {
    templateId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    packId: { type: String, required: true },
    layoutId: { type: String, required: true },
    statement: { type: String, required: true },
    definition: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, collection: "statement_templates", minimize: false },
);

StatementTemplateSchema.index({ templateId: 1, version: 1 }, { unique: true });

const StatementTemplate: Model<IStatementTemplate> =
  (mongoose.models.StatementTemplate as Model<IStatementTemplate>) ||
  mongoose.model<IStatementTemplate>("StatementTemplate", StatementTemplateSchema);

export default StatementTemplate;
