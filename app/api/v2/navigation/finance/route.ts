import { NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import {
  FINANCE_NATIVE_ITEM_COUNT,
  financeNativeSidebarConfig,
} from "@/config/sidebar/financeNative";

/**
 * NAV-01 (PRD §61.12.5): the curated 14-item Finance hierarchy is active for every
 * company, independent of `Organization.settings.ai.nativeNav`.
 */
export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    return NextResponse.json({
      success: true,
      nativeNav: true,
      sidebarMode: "native_14",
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
