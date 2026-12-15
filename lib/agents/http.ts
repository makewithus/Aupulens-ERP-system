import { NextResponse } from "next/server";
import { kernelErrorResponse } from "@/lib/kernel/http";
import { KernelError } from "@/lib/kernel/types";

/** PLT-10 route errors: agent/party errors carry their own status; kernel errors keep the kernel's mapping. */
export function agentErrorResponse(err: unknown): NextResponse {
  if (err instanceof KernelError) return kernelErrorResponse(err);
  const e = err as { code?: string; status?: number; message?: string; details?: Record<string, unknown> };
  if (typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.code) {
    return NextResponse.json(
      { error: e.message, code: e.code, ...(e.details ?? {}) },
      { status: e.status },
    );
  }
  console.error("[agents] unexpected error", err);
  return NextResponse.json({ error: "Internal error" }, { status: 500 });
}
