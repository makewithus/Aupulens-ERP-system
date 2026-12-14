import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { getFormAssistSuggestions, type AssistFormKind } from "@/lib/agents/formAssist";

const VALID_FORMS = new Set<AssistFormKind>(["bill", "expense", "journal"]);

/**
 * S6-EXP-07 / S6-EXP-08 (`POST /api/assist`): Fast (<150 ms) coding autocomplete using
 * rules -> CodingMemory -> COA keyword lookup before optional fast-tier model fallback.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    const rawForm = String(body?.form ?? "bill").toLowerCase() as AssistFormKind;
    const form: AssistFormKind = VALID_FORMS.has(rawForm) ? rawForm : "bill";

    const result = await getFormAssistSuggestions(ctx.tenantId, {
      form,
      description: typeof body?.description === "string" ? body.description : undefined,
      vendorId: typeof body?.vendorId === "string" ? body.vendorId : undefined,
      vendorName: typeof body?.vendorName === "string" ? body.vendorName : undefined,
      gstin: typeof body?.gstin === "string" ? body.gstin : undefined,
      amount: typeof body?.amount === "number" ? body.amount : undefined,
      allowModelFallback: body?.allowModelFallback === true,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("[POST /api/assist]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Assist lookup failed" },
      { status: 500 },
    );
  }
}

