import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { CountryPackError, getPack, setEntityCountryPack } from "@/lib/country-packs";

const CAN_CONFIGURE_PACK_ROLES = new Set(["admin", "master-admin", "finance"]);

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;

    const tenantId = (session.user as { tenantId: string }).tenantId;
    const { id } = await params;

    await connectDB();
    const resolved = await getPack(tenantId, id);
    return NextResponse.json({ success: true, data: resolved });
  } catch (error) {
    if (error instanceof CountryPackError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error("[GET /api/v1/entities/[id]/pack]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

async function handleUpdate(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;

    const user = session.user as { tenantId: string; role?: string };
    if (!user.role || !CAN_CONFIGURE_PACK_ROLES.has(user.role)) {
      return NextResponse.json(
        { error: "Forbidden: finance or admin role required to configure country pack." },
        { status: 403 },
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    if (body.packId === undefined && body.accountingStandard === undefined) {
      return NextResponse.json(
        { error: "Supply packId and/or accountingStandard." },
        { status: 400 },
      );
    }

    const { id } = await params;
    await connectDB();
    const updated = await setEntityCountryPack({
      tenantId: user.tenantId,
      entityId: id,
      packId: body.packId,
      accountingStandard: body.accountingStandard,
    });
    return NextResponse.json({ success: true, data: updated });
  } catch (error) {
    if (error instanceof CountryPackError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error("[PATCH /api/v1/entities/[id]/pack]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return handleUpdate(req, context);
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return handleUpdate(req, context);
}

