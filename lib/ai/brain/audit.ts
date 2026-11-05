import ActivityLog from "@/models/admin/ActivityLog";
import User from "@/models/auth/User";
import type { BrainScope } from "./tools";

/** Args that name the record. Everything else (emails, amounts, notes) stays out of the log. */
const NAME_ARGS = ["leadName", "lead_name", "company_name", "deal_name", "name", "projectName", "project", "title", "first_name"];
const PAST: Record<string, string> = { create: "created", update: "updated", delete: "deleted", remove: "deleted", prepare: "prepared", run: "ran" };

/**
 * Records one Brain write in the Activity Log and reads it back. It never throws: the business operation has already
 * happened, so a failed log must not turn it into a failure or invite a retry. Returns whether the entry was saved.
 * Actor and tenant come from the confirmed plan's server-side scope, never from the model.
 */
export async function recordAiAction(input: { scope: BrainScope; tool: string; args: Record<string, unknown>; summary?: string; resultRef?: string; uncertain?: boolean; planId?: string; outcome?: string }) {
  const { scope, tool, args, summary, resultRef, uncertain, planId, outcome } = input;
  try {
    const [verb, ...noun] = tool.split("_");
    const entity = noun.join(" ");
    // A plan bound to an id has no name argument; every plan summary quotes the record's name first.
    const name = NAME_ARGS.map((k) => args[k]).find((v) => typeof v === "string" && v && !v.startsWith("{{")) ?? summary?.match(/"([^"]+)"/)?.[1];
    const label = name ? `${entity} "${String(name).slice(0, 120)}"` : entity;
    const user = await User.findOne({ _id: scope.userId, tenantId: scope.tenantId }).select("name email").lean<{ name?: string; email?: string }>();
    const entry = await ActivityLog.create({
      tenantId: scope.tenantId,
      userId: scope.userId,
      userName: user?.name || "Unknown user",
      userEmail: user?.email || "unknown",
      userRole: scope.role,
      activity: uncertain ? `AI attempted to ${verb} ${label}` : `AI ${PAST[verb] ?? verb} ${label}`,
      details: `Source: AI. Outcome: ${outcome ?? (uncertain ? "uncertain, check the record" : "verified")}.${resultRef ? ` Record: ${resultRef}.` : ""}${planId ? ` Plan: ${planId}.` : ""}`,
      ipAddress: "unknown",
      userAgent: "aupulens-ai-brain",
      timestamp: new Date(),
    });
    return Boolean(await ActivityLog.exists({ _id: entry._id, tenantId: scope.tenantId }));
  } catch (error) {
    console.error("[ai-brain] activity log write failed; the step itself is unaffected", { planId, tool, errorType: (error as Error)?.name });
    return false;
  }
}
