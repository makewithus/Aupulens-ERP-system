import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { isKernelModuleEnabled, isOptionalModuleEnabled } from "@/lib/platform/featureFlags";
import { assertDocTypeAccess } from "@/lib/kernel";
import { KernelError, type KernelActor } from "./types";

/**
 * Returns a 403 MODULE_DISABLED response when a Stage 7 module docType's tenant flag is off.
 * I-31: pass `docId` for an existing document; a transfer started on the kernel is finished there whatever the flag says now.
 */
export async function checkDocTypeModuleEnabled(tenantId: string, docType: string, docId?: string): Promise<NextResponse | null> {
  if (docType === "inventory.transfer" && !docId && !(await isKernelModuleEnabled(tenantId, "inventory"))) {
    return NextResponse.json({ error: "Module inventory is not enabled for this tenant", code: "MODULE_DISABLED" }, { status: 403 });
  }
  if (docType.startsWith("logistics.")) {
    const ok = (await isOptionalModuleEnabled(tenantId, "logistics")) || (await isKernelModuleEnabled(tenantId, "logistics"));
    if (!ok) return NextResponse.json({ error: "Module logistics is not enabled for this tenant", code: "MODULE_DISABLED" }, { status: 403 });
  }
  if (docType.startsWith("projects.") && !(await isKernelModuleEnabled(tenantId, "projects"))) {
    return NextResponse.json({ error: "Module projects is not enabled for this tenant", code: "MODULE_DISABLED" }, { status: 403 });
  }
  return null;
}

/**
 * PLT-06 (CM03 pp. 8, 34): Shared HTTP helpers for `/api/v2/docs/**` and kernelized legacy routes.
 */

/** Pass `docType` to also enforce that type's `roles` (throws FORBIDDEN). */
export async function requireKernelSession(docType?: string): Promise<
  { tenantId: string; actor: KernelActor; error?: undefined } | { error: NextResponse; tenantId?: undefined; actor?: undefined }
> {
  const session = await auth();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const tenantGuard = requireTenantId(session);
  if (tenantGuard) return { error: tenantGuard };

  const user = session.user as Record<string, any>;
  const tenantId = String(user.tenantId);
  const actorId = String(user.id ?? user._id ?? user.email ?? "");
  if (!actorId) {
    return { error: NextResponse.json({ error: "Unauthorized: actor identity missing from session" }, { status: 401 }) };
  }

  const actor: KernelActor = {
    kind: "user",
    id: actorId,
    role: typeof user.role === "string" ? user.role : undefined,
    name: typeof user.name === "string" ? user.name : typeof user.email === "string" ? user.email : undefined,
  };
  if (docType) assertDocTypeAccess(docType, actor);

  await connectDB();

  return { tenantId, actor };
}

export function kernelErrorResponse(err: unknown): NextResponse {
  if (err instanceof KernelError) {
    return NextResponse.json(err.toBody(), { status: err.status });
  }
  const anyErr = err as any;
  if (anyErr?.name === "ValidationError") {
    return NextResponse.json({ error: anyErr.message, code: "VALIDATION_ERROR" }, { status: 422 });
  }
  if (anyErr?.code === 11000) {
    return NextResponse.json({ error: anyErr.message || "Duplicate record", code: "CONFLICT" }, { status: 409 });
  }
  console.error("[kernel-http] unhandled error:", err);
  return NextResponse.json({ error: anyErr?.message || "Internal server error" }, { status: 500 });
}

export function readIdempotencyKey(req: NextRequest, fallbackIfLegacy?: boolean): string {
  const raw = req.headers.get("idempotency-key")?.trim();
  if (raw) return raw;
  return fallbackIfLegacy ? `legacy:${randomUUID()}` : "";
}

export function withLegacyDeprecationHeaders(
  res: NextResponse,
  docType: string,
  docId: string,
  action?: string,
): NextResponse {
  res.headers.set("Deprecation", "true");
  res.headers.set(
    "Link",
    `</api/v2/docs/${encodeURIComponent(docType)}/${encodeURIComponent(docId)}${action ? `/actions/${encodeURIComponent(action)}` : ""}>; rel="successor-version"`,
  );
  res.headers.set("X-Kernel-DocType", docType);
  if (action) res.headers.set("X-Kernel-Action", action);
  return res;
}

