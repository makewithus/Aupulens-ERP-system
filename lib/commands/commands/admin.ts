import mongoose from "mongoose";
import User from "@/models/auth/User";
import { FINANCE_PERMISSIONS, type FinancePermission } from "@/lib/platform/access/permissions";
import { recordComplianceAudit } from "@/lib/compliance/audit";
import { CommandError } from "@/lib/commands/errors";
import { registerCommand } from "@/lib/commands/registry";
import type {
  CommandDefinition,
  DraftResult,
  MasterSnapshot,
  ResolvedCommand,
} from "@/lib/commands/types";

/**
 * PRD §70 / FTG §70.7 Admin Launch Command:
 * - `admin.access.grant`: Grant a fine-grained Finance permission to a tenant user
 *   (SoD enforced, tamper-evident compliance audit, U4 reversible undo).
 */

export const adminAccessGrant: CommandDefinition = {
  id: "admin.access.grant",
  module: "admin",
  kind: "write",
  version: 1,
  permission: "admin.access.grant",
  sensitivity: "sensitive",
  undoClass: "U4",
  confidenceThreshold: 0.85,
  formHref: "/admin/users",
  examples: ["Grant finance.close.override permission to Priya"],
  slots: [
    { name: "user", type: "text", required: true, description: "Workspace user name or email" },
    { name: "grantPermission", type: "selector", required: true, description: "Permission key to grant" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const userQuery = String(resolved.slots.user?.value ?? resolved.slots.user?.rawText ?? "").trim();
    const perm = String(resolved.slots.grantPermission?.value ?? resolved.slots.grantPermission?.rawText ?? "").trim();
    if (!userQuery || !perm) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Target user and permission key are required.");
    }
    if (!(FINANCE_PERMISSIONS as readonly string[]).includes(perm)) {
      throw new CommandError("INVALID_PERMISSION", 422, `Unsupported permission "${perm}". Allowed: ${FINANCE_PERMISSIONS.join(", ")}.`);
    }

    const escaped = userQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = await User.find({
      tenantId: snap.tenantId,
      $or: [{ email: userQuery.toLowerCase() }, { name: new RegExp(`^${escaped}$`, "i") }, { name: new RegExp(`\\b${escaped}`, "i") }],
    })
      .select("_id name email role permissions")
      .limit(5)
      .lean<Array<{ _id: unknown; name: string; email: string; role: string; permissions?: string[] }>>();

    if (matches.length === 0) {
      throw new CommandError("USER_NOT_FOUND", 404, `No workspace user matching "${userQuery}".`);
    }
    if (matches.length > 1) {
      throw new CommandError("AMBIGUOUS_USER", 422, `Multiple users match "${userQuery}": ${matches.map((u) => u.name).join(", ")}.`);
    }

    const target = matches[0];
    const previousPermissions = Array.isArray(target.permissions) ? [...target.permissions] : [];

    return {
      draft: {
        userId: String(target._id),
        userName: target.name,
        userEmail: target.email,
        userRole: target.role,
        grantPermission: perm as FinancePermission,
        previousPermissions,
      },
      checks: [
        { code: "SENSITIVE_ACCESS_CHANGE", severity: "warn", message: `Grants "${perm}" permission to ${target.name} (${target.role}).` },
      ],
      subject: { type: "admin.user", id: String(target._id), label: `Grant ${perm} to ${target.name}` },
      undoPlan: {
        undoClass: "U4",
        action: "remove_granted_permission",
        docType: "admin.user",
        targetId: String(target._id),
        meta: { previousPermissions, grantedPermission: perm },
      },
      async executePost({ tenantId, actor, session }) {
        const userDoc = await User.findOne({ _id: target._id, tenantId }).session(session ?? null);
        if (!userDoc) throw new CommandError("USER_NOT_FOUND", 404, "Target user no longer exists.");
        const beforePerms = [...(userDoc.permissions ?? [])];
        if (!beforePerms.includes(perm)) {
          userDoc.permissions = [...beforePerms, perm];
          await userDoc.save({ session: session ?? undefined });
        }
        await recordComplianceAudit({
          tenantId,
          objectType: "admin.user",
          objectId: new mongoose.Types.ObjectId(String(userDoc._id)),
          docNumber: userDoc.email,
          action: "permission.grant",
          actor: { kind: "user", id: actor.id, name: actor.name },
          before: { permissions: beforePerms },
          after: { permissions: userDoc.permissions },
          session: session ?? null,
        });
        return {
          docType: "admin.user",
          docId: String(userDoc._id),
          summary: { grantedPermission: perm, userName: userDoc.name },
        };
      },
    };
  },
};

export function registerAdminCommands(): void {
  registerCommand(adminAccessGrant);
}

