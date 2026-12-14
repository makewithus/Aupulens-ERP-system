import { NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import {
  FINANCE_NATIVE_ITEM_COUNT,
  financeNativeSidebarConfig,
} from "@/config/sidebar/financeNative";

/**
 * AC-UPG-001 / AC-UPG-004: reports whether `Organization.settings.ai.nativeNav`
 * is active for the caller's tenant along with the curated 14-item hierarchy metadata.
 */
export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await connectDB();

    const org = await Organization.findOne({ subdomain: ctx.tenantId })
      .select("settings.ai.nativeNav")
      .lean<{ settings?: { ai?: { nativeNav?: boolean } } } | null>();

    const nativeNav = Boolean(org?.settings?.ai?.nativeNav);
    return NextResponse.json({
      success: true,
      nativeNav,
      sidebarMode: nativeNav ? "native_14" : "legacy",
      itemCount: FINANCE_NATIVE_ITEM_COUNT,
      items: financeNativeSidebarConfig.flatMap((s) =>
        s.items.map((i) => ({ section: s.title ?? "", title: i.title, href: i.href })),
      ),
    });
  } catch (err) {
    console.error("[GET /api/v2/navigation/finance]", err);
    return NextResponse.json({ error: "Failed to resolve finance navigation" }, { status: 500 });
  }
}

