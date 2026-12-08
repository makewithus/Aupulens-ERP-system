import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Accountant from "@/models/finance/Accountant";
import { requireTenantId } from "@/lib/auth/requireTenantId";

export async function GET(request: Request) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    await connectDB();

    // F10: GET never runs legacy chart seeders; seeds only the global accountant directory when empty.
    const count = await Accountant.countDocuments();
    if (count === 0) {
      const { seedAccountantsDirectory } = await import("@/lib/accounting/coa-feature-seeder");
      await seedAccountantsDirectory();
    }

    const { searchParams } = new URL(request.url);
    const country = searchParams.get("country");
    const state = searchParams.get("state");
    
    let query: any = {};
    if (country && country !== "All") query.country = country;
    if (state && state !== "All") query.state = state;

    const accountants = await Accountant.find(query).sort({ name: 1 });
    return NextResponse.json({ accountants });
  } catch (error) {
    console.error("Accountant GET Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
