import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { handleInboundCrmMessage } from "@/lib/crm/crmKernel";
import { triageCaseWithAgent } from "@/lib/crm/crmAgents";

/** CRM-03: POST /api/v2/crm/inbound — Idempotent inbound Email/WhatsApp thread -> Activity + Case + optional triage. */
export const POST = withApiRoute(
  { roles: ["admin", "sales", "crm", "support", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    if (!body?.externalThreadId || !body?.subject || !body?.body) {
      return NextResponse.json(
        { success: false, error: "MISSING_FIELDS", message: "externalThreadId, subject, and body are required." },
        { status: 400 },
      );
    }
    const channel = body.channel === "whatsapp" ? "whatsapp" : "email";
    const result = await handleInboundCrmMessage({
      tenantId: ctx.tenantId,
      channel,
      senderName: body.senderName,
      senderEmail: body.senderEmail,
      senderPhone: body.senderPhone,
      gstin: body.gstin,
      subject: String(body.subject),
      body: String(body.body),
      externalThreadId: String(body.externalThreadId),
      actorId: ctx.userId,
    });

    const triage =
      !result.deduplicated && body.autoTriage !== false
        ? await triageCaseWithAgent(ctx.tenantId, String((result.crmCase as any)._id))
        : null;

    return NextResponse.json({ success: true, ...result, triage }, { status: result.deduplicated ? 200 : 201 });
  },
);

