import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { hasPermission } from "@/lib/crm/rbac";
import { WorkflowError } from "./types";

/**
 * PLT-08 / PLT-09: Shared HTTP helpers for `/api/v2/workflows/**`.
 */

export async function requireWorkflowSession(opts?: { requireManage?: boolean }) {
  const session = await auth();
  if (!session?.user) {
    return { error: NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 }) };
  }
  const guard = requireTenantId(session);
  if (guard) return { error: guard };

  if (opts?.requireManage && !hasPermission(session, "manage_workflows")) {
    return {
      error: NextResponse.json(
        { success: false, error: "Forbidden: requires admin or manage_workflows permission", code: "FORBIDDEN" },
        { status: 403 },
      ),
    };
  }

  const user = session.user as Record<string, any>;
  await connectDB();
  return {
    tenantId: String(user.tenantId),
    userId: String(user.id ?? user._id ?? ""),
    role: typeof user.role === "string" ? user.role : undefined,
    session,
  };
}

export function workflowErrorResponse(err: unknown): NextResponse {
  if (err instanceof WorkflowError) {
    return NextResponse.json(
      { success: false, error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) },
      { status: err.status },
    );
  }
  const anyErr = err as any;
  if (anyErr?.code === 11000) {
    return NextResponse.json({ success: false, error: "Duplicate workflow or policy key", code: "DUPLICATE" }, { status: 409 });
  }
  if (anyErr?.name === "ValidationError") {
    return NextResponse.json({ success: false, error: anyErr.message, code: "VALIDATION_ERROR" }, { status: 422 });
  }
  return NextResponse.json(
    { success: false, error: anyErr?.message || "Internal server error" },
    { status: 500 },
  );
}

export function withWorkflowDeprecationHeaders(res: NextResponse, workflowId?: string): NextResponse {
  res.headers.set("Deprecation", "true");
  const target = workflowId ? `/api/v2/workflows/${encodeURIComponent(workflowId)}` : "/api/v2/workflows";
  res.headers.set("Link", `<${target}>; rel="successor-version"`);
  return res;
}

