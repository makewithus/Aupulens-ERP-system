import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRA-07 (PRD §70.8.5): 5-scope emergency & circuit-breaker kill switches
 * (`platform`, `tenant`, `agent`, `action_class`, `detector`).
 * Automatic trips (e.g., DET-13 broken invariant) require a human to re-enable.
 */

export const KILL_SWITCH_SCOPES = ["platform", "tenant", "agent", "action_class", "detector"] as const;
export type KillSwitchScope = (typeof KILL_SWITCH_SCOPES)[number];

export interface IKillSwitch extends Document {
  tenantId: string; // "__platform__" when scope === "platform"
  scope: KillSwitchScope;
  targetKey: string; // "*", "posting_agents", agentId, "bank-matcher:auto_match", detectorId
  active: boolean;
  automaticTrip: boolean;
  reason: string;
  trippedBy: { kind: "user" | "agent" | "system"; id: string; name?: string };
  trippedAt: Date;
  secondaryApprovedBy?: { id: string; name?: string };
  resumedBy?: { id: string; name?: string };
  resumedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const KillSwitchSchema = new Schema<IKillSwitch>(
  {
    tenantId: { type: String, required: true, index: true },
    scope: { type: String, enum: KILL_SWITCH_SCOPES, required: true },
    targetKey: { type: String, required: true, default: "*" },
    active: { type: Boolean, default: true, index: true },
    automaticTrip: { type: Boolean, default: false },
    reason: { type: String, required: true },
    trippedBy: {
      type: { kind: { type: String, enum: ["user", "agent", "system"], required: true }, id: { type: String, required: true }, name: String },
      required: true,
      _id: false,
    },
    trippedAt: { type: Date, required: true, default: Date.now },
    secondaryApprovedBy: { type: { id: String, name: String }, _id: false },
    resumedBy: { type: { id: String, name: String }, _id: false },
    resumedAt: { type: Date },
  },
  { collection: "kill_switches", timestamps: true },
);

KillSwitchSchema.index({ tenantId: 1, scope: 1, targetKey: 1 }, { unique: true });

const KillSwitch: Model<IKillSwitch> =
  (mongoose.models.KillSwitch as Model<IKillSwitch>) || mongoose.model<IKillSwitch>("KillSwitch", KillSwitchSchema);

export default KillSwitch;

