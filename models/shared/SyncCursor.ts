import mongoose, { Model, Schema } from "mongoose";

/**
 * §64.5 `sync_cursors` (INT-09): where the 15-minute gap fill stands for one object of one connection.
 * `since` is the created-time window start of the next run; `cursor` is set only while a window has more pages than
 * one run reads (the next run resumes it before moving `since`). Written only by `gapFill` in `lib/connect/poll.ts`.
 */
export interface ISyncCursor {
  tenantId: string;
  connectionId: mongoose.Types.ObjectId;
  object: string;
  since: Date | null;
  cursor: string | null;
  windowTo: Date | null;
  lastRunAt: Date | null;
  lastResult: { listed: number; stored: number; error: string | null } | null;
  createdAt: Date;
  updatedAt: Date;
}

const SyncCursorSchema = new Schema<ISyncCursor>(
  {
    tenantId: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: "Connection", required: true },
    object: { type: String, required: true },
    since: { type: Date, default: null },
    cursor: { type: String, default: null },
    windowTo: { type: Date, default: null },
    lastRunAt: { type: Date, default: null },
    lastResult: { type: new Schema({ listed: Number, stored: Number, error: { type: String, default: null } }, { _id: false }), default: null },
  },
  { timestamps: true, collection: "sync_cursors" },
);

SyncCursorSchema.index({ tenantId: 1, connectionId: 1, object: 1 }, { unique: true });

const SyncCursor: Model<ISyncCursor> = (mongoose.models.SyncCursor as Model<ISyncCursor>) || mongoose.model<ISyncCursor>("SyncCursor", SyncCursorSchema);
export default SyncCursor;
