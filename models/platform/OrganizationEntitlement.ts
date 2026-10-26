import mongoose, { Schema, Document, Model } from "mongoose";
import { PLAN_KEY_VALUES, PlanKeyType } from "@/lib/constants/statuses";
import { IPlanFeatures } from "./Plan";

/**
 * A per-tenant plan assignment plus optional feature overrides (source doc
 * §11's "override layer on top of a base plan, not a copy of one"). This is
 * NOT a cache of the resolved entitlement (that would need invalidation
 * plumbing this phase doesn't need yet, and Part 2.4's caching is done
 * in-process in the resolver instead) — it is the source-of-truth
 * assignment record itself. One document per tenant.
 */
export interface IPendingPlanChange {
  planKey: PlanKeyType;
  effectiveFrom: Date;
}

export interface IOrganizationEntitlement extends Document {
  tenantId: string;
  planKey: PlanKeyType;
  overrides?: Partial<IPlanFeatures>;
  assignedAt: Date;
  effectiveFrom: Date;
  pendingChange?: IPendingPlanChange | null;
  /** Set only on billing-granted plans: paid-through date plus grace. After it, the resolver serves FREE. */
  paidAccessEndsAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const OrganizationEntitlementSchema = new Schema<IOrganizationEntitlement>(
  {
    tenantId: { type: String, required: true, unique: true },
    planKey: { type: String, required: true, enum: PLAN_KEY_VALUES },
    overrides: { type: Schema.Types.Mixed },
    assignedAt: { type: Date, required: true, default: Date.now },
    effectiveFrom: { type: Date, required: true, default: Date.now },
    pendingChange: {
      type: new Schema(
        {
          planKey: { type: String, required: true, enum: PLAN_KEY_VALUES },
          effectiveFrom: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    paidAccessEndsAt: { type: Date },
  },
  { timestamps: true },
);

export default (mongoose.models.OrganizationEntitlement as Model<IOrganizationEntitlement>) ||
  mongoose.model<IOrganizationEntitlement>("OrganizationEntitlement", OrganizationEntitlementSchema);
