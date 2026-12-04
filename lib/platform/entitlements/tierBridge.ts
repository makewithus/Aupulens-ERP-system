import {
  ORGANIZATION_TIER,
  PLAN_KEY,
  type OrganizationTier,
} from "@/lib/constants/statuses";

export function bridgePlanKeyToTier(planKey: string): OrganizationTier {
  switch (planKey) {
    case PLAN_KEY.ENTERPRISE:
    case PLAN_KEY.BUSINESS:
      return ORGANIZATION_TIER.ENTERPRISE;
    case PLAN_KEY.PRO:
    case PLAN_KEY.GROWTH:
      return ORGANIZATION_TIER.PROFESSIONAL;
    case PLAN_KEY.STARTER:
    case PLAN_KEY.FREE:
    default:
      return ORGANIZATION_TIER.STARTER;
  }
}

