import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { KernelError, type KernelActor } from "./types";

/**
 * PLT-06 (CM03 pp. 8, 34): Shared HTTP helpers for `/api/v2/docs/**` and kernelized legacy routes.
 */

export async function requireKernelSession(): Promise<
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

  await connectDB();

  return {
    tenantId,
    actor: {
      kind: "user",
      id: actorId,
      role: typeof user.role === "string" ? user.role : undefined,
      name: typeof user.name === "string" ? user.name : typeof user.email === "string" ? user.email : undefined,
    },
  };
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

