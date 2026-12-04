import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";
import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import { isValidSubdomainSlug, normalizeSubdomainSlug } from "@/lib/tenant/host";
import { requireMasterAdminSession } from "@/lib/tenant/masterAdminAuth";

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireMasterAdminSession(req);
    if (authResult.errorResponse) return authResult.errorResponse;

    const { searchParams } = new URL(req.url);
    const rawSubdomain = searchParams.get("subdomain");

    if (!rawSubdomain) {
      return NextResponse.json(
        { error: "Subdomain is required" },
        { status: 400 },
      );
    }

    const normalized = normalizeSubdomainSlug(rawSubdomain);
    if (!isValidSubdomainSlug(normalized)) {
      return NextResponse.json(
        { error: "Subdomain must be a valid DNS-safe slug (lowercase letters, digits, hyphens)" },
        { status: 400 },
      );
    }

    await connectDB();

    const existingOrg = await Organization.findOne({
      subdomain: normalized,
    }).lean();
    const isAvailable = !existingOrg && !isReservedSubdomain(normalized);

    const suggestions: string[] = [];
    if (!isAvailable) {
      const options = [
        `${normalized}erp`,
        `${normalized}-cloud`,
        `${normalized}-official`,
        `${normalized}123`,
        `${normalized}-hq`,
      ];

      for (const opt of options) {
        if (!isValidSubdomainSlug(opt) || isReservedSubdomain(opt)) continue;
        const taken = await Organization.findOne({ subdomain: opt }).lean();
        if (!taken) {
          suggestions.push(opt);
        }
        if (suggestions.length >= 3) break;
      }
    }

    return NextResponse.json(
      { available: isAvailable, suggestions },
      { status: 200 },
    );
  } catch (error: unknown) {
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}
