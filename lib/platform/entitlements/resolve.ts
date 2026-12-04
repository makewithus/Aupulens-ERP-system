import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import Plan, { IPlanFeatures } from "@/models/platform/Plan";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import SubscriptionEvent from "@/models/admin/SubscriptionEvent";
import { ORGANIZATION_TIER, PLAN_KEY, PLAN_KEY_VALUES, PlanKeyType, PLATFORM_EVENT_CATEGORY, PLATFORM_EVENT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { PLAN_DEFINITIONS } from "./planCatalog";

/**
 * The single source of truth for "what does this tenant get" (source doc
 * §10 / Hard Rule 6). Every entitlement-aware check — Phase 3b's tenant-route change
 * `if (plan === ...)`. Cached in-process; invalidated by assignPlan().
 */
export interface ResolvedEntitlements {
  planKey: PlanKeyType;
  modules: string[];
  limits: Omit<IPlanFeatures, "modules" | "featureFlags">;
  featureFlags: Record<string, boolean>;
  source: "assigned" | "tier_fallback" | "permissive_default";
}

interface CacheEntry {
  value: ResolvedEntitlements;
  expiresAt: number;
}
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, CacheEntry>();

import { revalidateTag } from "next/cache";

export function invalidateEntitlementsCache(tenantId?: string): void {
  if (tenantId) {
    cache.delete(tenantId);
    try { revalidateTag(`org-${tenantId}`); } catch (e) {} // May throw if not in Next.js edge context
  } else {
    cache.clear();
  }
}

/** Bridges a pre-existing Organization.tier value (starter/professional/
 *  enterprise — see lib/constants/tiers.ts) to a new PLAN_KEY for tenants
 *  that predate this model and have no OrganizationEntitlement row yet. Not
 *  a guess: a documented, deliberate mapping, real for every tenant created
 *  before Phase 3a shipped. */
export function bridgeTierToPlanKey(tier: string | undefined): PlanKeyType {
  switch (tier) {
    case ORGANIZATION_TIER.PROFESSIONAL:
      return PLAN_KEY.PRO;
    case ORGANIZATION_TIER.ENTERPRISE:
      return PLAN_KEY.ENTERPRISE;
    case ORGANIZATION_TIER.STARTER:
    default:
      return PLAN_KEY.STARTER;
  }
}

/** The reverse of `bridgeTierToPlanKey` — which legacy `Organization.tier`
 *  value (if any) resolves to a given plan key for a tenant with no
 *  `OrganizationEntitlement` row. Used only to show an admin how many
 *  *implicitly* bridged tenants a plan edit would affect, in addition to
 *  tenants explicitly assigned that plan (docs/admin/BRIEF-PHASE-9a-ADDENDUM.md
 *  Part 2, Group A item 2's "show how many organisations are on this plan
 *  before saving" requirement). */
export function getLegacyTierForPlanKey(planKey: PlanKeyType): string | null {
  switch (planKey) {
    case PLAN_KEY.STARTER:
      return ORGANIZATION_TIER.STARTER;
    case PLAN_KEY.PRO:
      return ORGANIZATION_TIER.PROFESSIONAL;
    case PLAN_KEY.ENTERPRISE:
      return ORGANIZATION_TIER.ENTERPRISE;
    default:
      return null;
  }
}

/** Keep legacy plan documents consistent regardless of which resolver path is used. */
function resolvePlanLimits(planKey: PlanKeyType, features: IPlanFeatures) {
  const defaults = PLAN_DEFINITIONS[planKey]?.features;
  const { modules, featureFlags, ...storedLimits } = features;
  return {
    modules,
    featureFlags,
    limits: {
      ...storedLimits,
      aiCreditsPerSession: storedLimits.aiCreditsPerSession ?? defaults?.aiCreditsPerSession ?? 20,
      aiCreditsPerWeek: storedLimits.aiCreditsPerWeek ?? defaults?.aiCreditsPerWeek ?? 100,
    },
  };
}

/** Hard-coded, minimal permissive default used ONLY when the resolver
 *  itself errors (Part 2.4: "default to permissive when the resolver
 *  errors, and log it") — never used as a normal code path, and always
 *  paired with a SECURITY-severity audit event so the failure is visible. */
const ALL_MODULES = ["admin", "finance", "sales", "inventory", "hr", "manufacturing", "crm", "project"];

// lib/middleware/moduleGate.ts lets an active trial with no assigned plan use the modules it picked at
// sign-up (every module when none were picked). Report the same set so the billing page, user admin and
// AI tools agree with what the app actually allows, instead of the Free plan's Admin-only list.
function trialModules(org: { subscriptionStatus?: string; settings?: { enabledModules?: string[] } } | null | undefined) {
  if ((org?.subscriptionStatus ?? "trial") !== "trial") return undefined;
  const picked = org?.settings?.enabledModules ?? [];
  return picked.length ? [...new Set(["admin", ...picked])] : [...ALL_MODULES];
}

function permissiveDefault(): ResolvedEntitlements {
  return {
    planKey: PLAN_KEY.STARTER,
    modules: [...ALL_MODULES],
    limits: {
      maxUsers: 999999,
      maxCompanies: 999999,
      storageGb: 999999,
      apiRequestsPerMonth: 999999,
      aiCreditsPerMonth: 999999,
      aiCreditsPerSession: 999999,
      aiCreditsPerWeek: 999999,
      aiRequestsPerMonth: 999999,
      automationRunsPerMonth: 999999,
      documentLimitPerMonth: 999999,
      supportLevel: "community",
    },
    featureFlags: {},
    source: "permissive_default",
  };
}

/**
 * Resolves prior plan for legacy entitlement records created before pendingChange
 * was introduced, where a future plan was written directly to root planKey with
 * effectiveFrom in the future.
 * Never guesses: checks SubscriptionEvent.meta.fromPlanKey first, then Organization.tier.
 * Returns null if the previous plan cannot be reliably determined.
 */
async function resolveLegacyFuturePlan(
  tenantId: string,
  storedFuturePlan: PlanKeyType,
  futureEffectiveFrom: Date,
): Promise<PlanKeyType | null> {
  const lastEvent = await SubscriptionEvent.findOne({
    tenantId,
    type: "plan_assigned",
  })
    .sort({ occurredAt: -1 })
    .lean();

  const fromPlanKey = lastEvent?.meta?.fromPlanKey as PlanKeyType | undefined;
  if (fromPlanKey && (PLAN_KEY_VALUES as readonly string[]).includes(fromPlanKey)) {
    // Opportunistically migrate legacy document to standard pendingChange representation
    OrganizationEntitlement.updateOne(
      {
        tenantId,
        planKey: storedFuturePlan,
        effectiveFrom: futureEffectiveFrom,
        pendingChange: { $exists: false },
      },
      {
        $set: {
          planKey: fromPlanKey,
          pendingChange: {
            planKey: storedFuturePlan,
            effectiveFrom: futureEffectiveFrom,
          },
        },
      },
    ).exec().catch(() => {});

    return fromPlanKey;
  }

  const org = await Organization.findOne({ subdomain: tenantId }, { tier: 1 }).lean();
  if (org?.tier) {
    const bridgedPlan = bridgeTierToPlanKey(org.tier);
    OrganizationEntitlement.updateOne(
      {
        tenantId,
        planKey: storedFuturePlan,
        effectiveFrom: futureEffectiveFrom,
        pendingChange: { $exists: false },
      },
      {
        $set: {
          planKey: bridgedPlan,
          pendingChange: {
            planKey: storedFuturePlan,
            effectiveFrom: futureEffectiveFrom,
          },
        },
      },
    ).exec().catch(() => {});

    return bridgedPlan;
  }

  return null;
}

// Billing-granted plans carry a paid-through date (plus grace); admin-assigned plans do not.
function applyPaidAccessExpiry(
  planKey: PlanKeyType,
  entitlement: { paidAccessEndsAt?: Date | null } | null | undefined,
): PlanKeyType {
  const endsAt = entitlement?.paidAccessEndsAt;
  return endsAt && Date.now() > new Date(endsAt).getTime() ? PLAN_KEY.FREE : planKey;
}

export async function resolveEntitlements(tenantId: string): Promise<ResolvedEntitlements> {
  const cached = cache.get(tenantId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  try {
    await connectDB();
    const entitlement = await OrganizationEntitlement.findOne({ tenantId }).lean();

    let planKey: PlanKeyType;
    let source: ResolvedEntitlements["source"] = "assigned";
    let trialAccess: string[] | undefined;
    if (entitlement) {
      planKey = entitlement.planKey;
      if (entitlement.pendingChange?.planKey && entitlement.pendingChange?.effectiveFrom) {
        const effectiveTime = new Date(entitlement.pendingChange.effectiveFrom).getTime();
        if (!isNaN(effectiveTime) && Date.now() >= effectiveTime) {
          planKey = entitlement.pendingChange.planKey as PlanKeyType;
          // Concurrency safety: match exact pending plan AND exact effectiveFrom to prevent
          // a stale promotion from overwriting a newer schedule set by an admin.
          OrganizationEntitlement.updateOne(
            {
              tenantId,
              "pendingChange.planKey": entitlement.pendingChange.planKey,
              "pendingChange.effectiveFrom": entitlement.pendingChange.effectiveFrom,
            },
            {
              $set: {
                planKey: entitlement.pendingChange.planKey,
                effectiveFrom: entitlement.pendingChange.effectiveFrom,
                assignedAt: entitlement.pendingChange.effectiveFrom,
              },
              $unset: { pendingChange: "" },
            },
          ).exec().catch(() => {});
        }
      } else if (
        !entitlement.pendingChange &&
        entitlement.effectiveFrom &&
        new Date(entitlement.effectiveFrom).getTime() > Date.now()
      ) {
        // Legacy future-dated record: stored planKey is the scheduled future plan.
        const resolvedLegacy = await resolveLegacyFuturePlan(
          tenantId,
          entitlement.planKey,
          entitlement.effectiveFrom,
        );
        if (resolvedLegacy) {
          planKey = resolvedLegacy;
        } else {
          // Never guess: audit at SECURITY and use permissive default
          await emitPlatformAuditEvent({
            actor: { id: "system", role: "system" },
            tenantId,
            eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
            eventType: PLATFORM_EVENT_TYPE.ENTITLEMENT_OVERRIDDEN,
            severity: PLATFORM_SEVERITY.SECURITY,
            metadata: {
              note: "Legacy future-dated entitlement found with unresolvable prior plan; falling back to permissive default",
              storedFuturePlan: entitlement.planKey,
              effectiveFrom: entitlement.effectiveFrom,
            },
          });
          return permissiveDefault();
        }
      }
    } else {
      const org = await Organization.findOne({ subdomain: tenantId }, { tier: 1, subscriptionStatus: 1, status: 1, "settings.enabledModules": 1 }).lean();
      trialAccess = trialModules(org as any);
      if (org?.subscriptionStatus === "trial" || org?.status === "trial" || (!org?.subscriptionStatus && !org?.tier)) {
        planKey = PLAN_KEY.FREE;
      } else {
        planKey = bridgeTierToPlanKey(org?.tier);
      }
      source = "tier_fallback";
    }

    planKey = applyPaidAccessExpiry(planKey, entitlement);

    const plan = await Plan.findOne({ key: planKey }).lean();
    const planFeatures = plan?.features ?? PLAN_DEFINITIONS[planKey]?.features;
    if (!planFeatures) throw new Error(`No Plan document or default definition found for key "${planKey}"`);

    const isPaidExpired = Boolean(
      entitlement?.paidAccessEndsAt && Date.now() > new Date(entitlement.paidAccessEndsAt).getTime(),
    );
    const rawOverrides = isPaidExpired ? {} : (entitlement?.overrides ?? {});
    const { modules: overrideModules, featureFlags: overrideFlags, ...limitOverrides } = rawOverrides;
    // Older plan documents predate weighted session/week credit caps. Read
    // their defaults from the canonical catalogue until the plan is edited or
    // reseeded; never silently interpret a missing field as unlimited.
    const { modules: baseModules, featureFlags: baseFlags, limits: baseLimits } = resolvePlanLimits(planKey, planFeatures);

    const resolved: ResolvedEntitlements = {
      planKey,
      modules: overrideModules ?? trialAccess ?? baseModules,
      limits: { ...baseLimits, ...limitOverrides },
      featureFlags: { ...baseFlags, ...(overrideFlags ?? {}) },
      source,
    };

    cache.set(tenantId, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
    return resolved;
  } catch (err) {
    await emitPlatformAuditEvent({
      actor: { id: "system", role: "system" },
      tenantId,
      eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
      eventType: PLATFORM_EVENT_TYPE.ENTITLEMENT_OVERRIDDEN,
      severity: PLATFORM_SEVERITY.SECURITY,
      metadata: {
        note: "resolveEntitlements threw — falling back to the permissive default, not a lockout",
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return permissiveDefault();
  }
}

export async function resolveEntitlementsBatch(tenantIds: string[]): Promise<Map<string, ResolvedEntitlements>> {
  const result = new Map<string, ResolvedEntitlements>();
  const missing: string[] = [];

  for (const tenantId of tenantIds) {
    const cached = cache.get(tenantId);
    if (cached && cached.expiresAt > Date.now()) {
      result.set(tenantId, cached.value);
    } else {
      missing.push(tenantId);
    }
  }

  if (missing.length === 0) return result;

  try {
    await connectDB();
    const entitlements = await OrganizationEntitlement.find({ tenantId: { $in: missing } }).lean();
    const entitlementMap = new Map(entitlements.map(e => [e.tenantId, e]));

    const missingOrgs = missing.filter(t => !entitlementMap.has(t));
    let orgMap = new Map();
    if (missingOrgs.length > 0) {
      const orgs = await Organization.find({ subdomain: { $in: missingOrgs } }, { subdomain: 1, tier: 1, subscriptionStatus: 1, status: 1, "settings.enabledModules": 1 }).lean();
      orgMap = new Map(orgs.map(o => [o.subdomain, o]));
    }

    const planKeysToFetch = new Set<PlanKeyType>();
    const legacyPlanOverrides = new Map<string, PlanKeyType | null>();

    for (const tenantId of missing) {
      const ent = entitlementMap.get(tenantId);
      if (ent) {
        let activeKey = ent.planKey as PlanKeyType;
        if (ent.pendingChange?.planKey && ent.pendingChange?.effectiveFrom) {
          const effectiveTime = new Date(ent.pendingChange.effectiveFrom).getTime();
          if (!isNaN(effectiveTime) && Date.now() >= effectiveTime) {
            activeKey = ent.pendingChange.planKey as PlanKeyType;
          }
        } else if (
          !ent.pendingChange &&
          ent.effectiveFrom &&
          new Date(ent.effectiveFrom).getTime() > Date.now()
        ) {
          const resolvedLegacy = await resolveLegacyFuturePlan(
            tenantId,
            ent.planKey,
            ent.effectiveFrom,
          );
          legacyPlanOverrides.set(tenantId, resolvedLegacy);
          if (resolvedLegacy) {
            activeKey = resolvedLegacy;
          }
        }
        planKeysToFetch.add(applyPaidAccessExpiry(activeKey, ent));
      } else {
        const org = orgMap.get(tenantId);
        if (org?.subscriptionStatus === "trial" || org?.status === "trial" || (!org?.subscriptionStatus && !org?.tier)) {
          planKeysToFetch.add(PLAN_KEY.FREE);
        } else {
          planKeysToFetch.add(bridgeTierToPlanKey(org?.tier));
        }
      }
    }

    const plans = await Plan.find({ key: { $in: Array.from(planKeysToFetch) } }).lean();
    const planMap = new Map(plans.map(p => [p.key, p]));

    for (const tenantId of missing) {
      const ent = entitlementMap.get(tenantId);
      let planKey: PlanKeyType;
      let source: ResolvedEntitlements["source"] = "assigned";
      let trialAccess: string[] | undefined;
      
      if (ent) {
        planKey = ent.planKey as PlanKeyType;
        if (ent.pendingChange?.planKey && ent.pendingChange?.effectiveFrom) {
          const effectiveTime = new Date(ent.pendingChange.effectiveFrom).getTime();
          if (!isNaN(effectiveTime) && Date.now() >= effectiveTime) {
            planKey = ent.pendingChange.planKey as PlanKeyType;
            // Concurrency safety: match exact pending plan AND exact effectiveFrom
            OrganizationEntitlement.updateOne(
              {
                tenantId,
                "pendingChange.planKey": ent.pendingChange.planKey,
                "pendingChange.effectiveFrom": ent.pendingChange.effectiveFrom,
              },
              {
                $set: {
                  planKey: ent.pendingChange.planKey,
                  effectiveFrom: ent.pendingChange.effectiveFrom,
                  assignedAt: ent.pendingChange.effectiveFrom,
                },
                $unset: { pendingChange: "" },
              },
            ).exec().catch(() => {});
          }
        } else if (
          !ent.pendingChange &&
          ent.effectiveFrom &&
          new Date(ent.effectiveFrom).getTime() > Date.now()
        ) {
          const resolvedLegacy = legacyPlanOverrides.get(tenantId);
          if (resolvedLegacy) {
            planKey = resolvedLegacy;
          } else {
            await emitPlatformAuditEvent({
              actor: { id: "system", role: "system" },
              tenantId,
              eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
              eventType: PLATFORM_EVENT_TYPE.ENTITLEMENT_OVERRIDDEN,
              severity: PLATFORM_SEVERITY.SECURITY,
              metadata: {
                note: "resolveEntitlementsBatch: legacy future-dated entitlement found with unresolvable prior plan; falling back to permissive default",
                storedFuturePlan: ent.planKey,
                effectiveFrom: ent.effectiveFrom,
              },
            });
            const def = permissiveDefault();
            result.set(tenantId, def);
            cache.set(tenantId, { value: def, expiresAt: Date.now() + CACHE_TTL_MS });
            continue;
          }
        }
      } else {
        const org = orgMap.get(tenantId);
        trialAccess = trialModules(org);
        if (org?.subscriptionStatus === "trial" || org?.status === "trial" || (!org?.subscriptionStatus && !org?.tier)) {
          planKey = PLAN_KEY.FREE;
        } else {
          planKey = bridgeTierToPlanKey(org?.tier);
        }
        source = "tier_fallback";
      }

      planKey = applyPaidAccessExpiry(planKey, ent);
      const plan = planMap.get(planKey);
      const planFeatures = plan?.features ?? PLAN_DEFINITIONS[planKey]?.features;
      if (!planFeatures) {
         await emitPlatformAuditEvent({
           actor: { id: "system", role: "system" },
           tenantId,
           eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
           eventType: PLATFORM_EVENT_TYPE.ENTITLEMENT_OVERRIDDEN,
           severity: PLATFORM_SEVERITY.SECURITY,
           metadata: {
             note: "resolveEntitlementsBatch threw — falling back to the permissive default",
             error: `No Plan document or default definition found for key "${planKey}"`,
           },
         });
         const def = permissiveDefault();
         result.set(tenantId, def);
         cache.set(tenantId, { value: def, expiresAt: Date.now() + CACHE_TTL_MS });
         continue;
      }

      const isPaidExpired = Boolean(
        ent?.paidAccessEndsAt && Date.now() > new Date(ent.paidAccessEndsAt).getTime(),
      );
      const rawOverrides = isPaidExpired ? {} : (ent?.overrides ?? {});
      const { modules: overrideModules, featureFlags: overrideFlags, ...limitOverrides } = rawOverrides;
      const { modules: baseModules, featureFlags: baseFlags, limits: baseLimits } = resolvePlanLimits(planKey, planFeatures);

      const resolved: ResolvedEntitlements = {
        planKey,
        modules: overrideModules ?? trialAccess ?? baseModules,
        limits: { ...baseLimits, ...limitOverrides } as any,
        featureFlags: { ...baseFlags, ...(overrideFlags ?? {}) },
        source,
      };

      cache.set(tenantId, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
      result.set(tenantId, resolved);
    }
  } catch (err) {
    for (const tenantId of missing) {
      await emitPlatformAuditEvent({
        actor: { id: "system", role: "system" },
        tenantId,
        eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
        eventType: PLATFORM_EVENT_TYPE.ENTITLEMENT_OVERRIDDEN,
        severity: PLATFORM_SEVERITY.SECURITY,
        metadata: {
          note: "resolveEntitlementsBatch threw — falling back to permissive default",
          error: err instanceof Error ? err.message : String(err),
        },
      });
      result.set(tenantId, permissiveDefault());
    }
  }

  return result;
}
