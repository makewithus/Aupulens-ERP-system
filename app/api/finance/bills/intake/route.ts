import { NextRequest, NextResponse } from "next/server";
import { canSeeModule } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";
import { DOC_INTEL_TYPE } from "@/lib/docIntel/extractionSchemas";
import { proposeBill } from "@/lib/finance/billIntake";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { POST as extractDocument } from "@/app/api/document-intelligence/extract/route";

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * SCR-03: an uploaded bill (multipart `file`) or a sentence (JSON `text`) in; the draft, the entry it would post and the
 * checks out. No bill is created here. Uploads go through the existing document reader, which needs admin on its own URL.
 */
export const POST = withApiRoute({}, async (req, ctx) => {
  if (!canSeeModule(ctx.role, "finance")) return NextResponse.json({ error: "Forbidden for your role", code: "FORBIDDEN" }, { status: 403 });
  try {
    let input: Parameters<typeof proposeBill>[1];
    if (req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const file = (await req.formData().catch(() => null))?.get("file");
      if (!(file instanceof File) || !file.size) return NextResponse.json({ error: "Choose a bill to upload.", code: "BAD_REQUEST" }, { status: 400 });
      const form = new FormData();
      form.set("file", file);
      form.set("docType", DOC_INTEL_TYPE.VENDOR_BILL);
      const read = await extractDocument(new NextRequest(req.url, { method: "POST", body: form }));
      const body = await read.json();
      if (!read.ok) return NextResponse.json({ error: body.message ?? body.error ?? "This file could not be read.", code: "UNREADABLE" }, { status: read.status });
      input = { extractedDocumentId: String(body.data._id) };
    } else {
      const body = await req.json().catch(() => ({}));
      input = {
        text: text(body.text), date: text(body.date), extractedDocumentId: text(body.extractedDocumentId),
        expenseAccountId: text(body.expenseAccountId), claimGst: body.claimGst === true,
      };
      if (!input.text && !input.extractedDocumentId) return NextResponse.json({ error: "Upload a bill or describe it in one sentence.", code: "BAD_REQUEST" }, { status: 400 });
    }
    return NextResponse.json({ success: true, ...(await proposeBill(ctx.tenantId, input)) });
  } catch (err) {
    return agentErrorResponse(err);
  }
});
