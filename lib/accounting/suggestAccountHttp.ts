import { NextResponse, type NextRequest } from "next/server";
import connectDB from "@/lib/db";
import type { ApiRouteContext } from "@/lib/platform/access/routeGuard";
import { suggestAccount } from "./suggestAccount";

/** Everyone whose screens can add an account (the same people as the two account create routes). */
export const SUGGEST_ROLES = ["finance", "accountant", "sales", "inventory", "manufacturing", "admin", "master-admin"] as const;

/** COA-20 (§67.11.7b): { name } → a suggested class, an existing account, or one question. Creates and changes no account. */
export async function suggestAccountHandler(req: NextRequest, ctx: ApiRouteContext) {
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 120) {
    return NextResponse.json({ error: "Type an account name of 1 to 120 characters.", code: "INVALID_NAME" }, { status: 400 });
  }
  await connectDB();
  return NextResponse.json(await suggestAccount(ctx.tenantId, name, ctx.role));
}
