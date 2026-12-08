import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import AccountType from "@/models/finance/AccountType";

export async function GET(_request?: Request) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // F10 / ACC-02: GET is read-only (never seeds charts on read).
    const accountTypes = await AccountType.find({ tenantId }).sort({ segment: 1, name: 1 });
    return NextResponse.json({ accountTypes });
  } catch (error) {
    console.error("AccountType GET Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(_request?: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const tenantIdGuard = requireTenantId(session);
  if (tenantIdGuard) return tenantIdGuard;
  return NextResponse.json(
    {
      error: "Custom account types are retired (ACC-02). Choose a standard §67 account class instead.",
      code: "USER_TYPES_RETIRED",
    },
    { status: 410 },
  );
}
