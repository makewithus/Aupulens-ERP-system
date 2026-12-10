import mongoose, { Model, Schema } from "mongoose";

/**
 * Encrypted raw webhook bodies (INT-02, D18): the body store's fallback when no Azure Blob container is
 * configured. Write-once per (tenant, connection, sha256 of the body); never updated.
 */
export interface IRawEventBody {
  tenantId: string;
  connectionId: string;
  digest: string;
  /** lib/crypto AES-256-GCM "iv:tag:cipher". */
  cipher: string;
  size: number;
}

const RawEventBodySchema = new Schema<IRawEventBody>(
  {
    tenantId: { type: String, required: true },
    connectionId: { type: String, required: true },
    digest: { type: String, required: true },
    cipher: { type: String, required: true },
    size: { type: Number, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "raw_event_bodies" },
);

RawEventBodySchema.index({ tenantId: 1, connectionId: 1, digest: 1 }, { unique: true });
RawEventBodySchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function () {
  throw new Error("RAW_EVENT_BODY_IMMUTABLE: raw bodies are write-once.");
});

const RawEventBody: Model<IRawEventBody> =
  (mongoose.models.RawEventBody as Model<IRawEventBody>) || mongoose.model<IRawEventBody>("RawEventBody", RawEventBodySchema);
export default RawEventBody;
