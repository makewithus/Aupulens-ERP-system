import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRD §70 / FTG §70 (DAA-02): Tenant-scoped confirmed entity aliases (`resolver_aliases`).
 * When two targets share the same normalized alias, rows are marked `disabledReason: "ambiguous"`
 * so ambiguous shorthand always triggers a clarifying pick rather than silent wrong routing.
 */

export interface IResolverAlias extends Document {
  tenantId: string;
  slotType: string;
  alias: string;
  aliasNorm: string;
  targetId: string;
  targetLabel?: string;
  confirmedBy: string;
  confirmedAt: Date;
  disabledReason?: "ambiguous";
  createdAt: Date;
  updatedAt: Date;
}

const ResolverAliasSchema = new Schema<IResolverAlias>(
  {
    tenantId: { type: String, required: true, index: true },
    slotType: { type: String, required: true },
    alias: { type: String, required: true },
    aliasNorm: { type: String, required: true },
    targetId: { type: String, required: true },
    targetLabel: { type: String },
    confirmedBy: { type: String, required: true },
    confirmedAt: { type: Date, required: true, default: () => new Date() },
    disabledReason: { type: String, enum: ["ambiguous"] },
  },
  {
    collection: "resolver_aliases",
    timestamps: true,
  },
);

ResolverAliasSchema.index({ tenantId: 1, slotType: 1, aliasNorm: 1, targetId: 1 }, { unique: true });
ResolverAliasSchema.index({ tenantId: 1, slotType: 1, aliasNorm: 1 });

const ResolverAlias: Model<IResolverAlias> =
  mongoose.models.ResolverAlias || mongoose.model<IResolverAlias>("ResolverAlias", ResolverAliasSchema);

export default ResolverAlias;

