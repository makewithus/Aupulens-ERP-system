import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import {
  ADMIN_CAPABILITY,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
} from "@/lib/constants/statuses";
import { getInvoiceById } from "@/lib/platform/billing/invoiceService";
import { buildPlatformInvoicePdf } from "@/lib/platform/billing/invoicePdf";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!id || !id.trim()) {
      return NextResponse.json({ success: false, message: "Missing invoice ID" }, { status: 400 });
    }

    // 1. Check for platform master admin session first
    const adminActor = await getAdminActorFromRequest(req);
    let invoice;

    if (adminActor) {
      const [{ assertOrganizationDetailAccess, AdminAccessGrantRequiredError }, { emitPlatformAuditEvent }] =
        await Promise.all([
          import("@/lib/platform/access/status"),
          import("@/lib/platform/audit/emit"),
        ]);

      try {
        await requireCapability(adminActor, ADMIN_CAPABILITY.VIEW_BILLING);
      } catch (err) {
        if (err instanceof AdminForbiddenError) {
          return NextResponse.json({ success: false, message: err.message }, { status: 403 });
        }
        throw err;
      }

      invoice = await getInvoiceById(id.trim());
      if (!invoice) {
        return NextResponse.json(
          { success: false, message: "Invoice not found or access denied" },
          { status: 404 },
        );
      }

      try {
        await assertOrganizationDetailAccess(adminActor, invoice.tenantId);
      } catch (err) {
        if (err instanceof AdminAccessGrantRequiredError) {
          return NextResponse.json({ success: false, message: err.message }, { status: 403 });
        }
        throw err;
      }

      await emitPlatformAuditEvent({
        actor: adminActor,
        eventCategory: PLATFORM_EVENT_CATEGORY.ORGANISATION,
        eventType: PLATFORM_EVENT_TYPE.CROSS_TENANT_READ,
        severity: PLATFORM_SEVERITY.INFO,
        tenantId: invoice.tenantId,
        entityType: "PlatformInvoice",
        entityId: invoice.id,
        ipAddress: adminActor.ip,
        userAgent: adminActor.userAgent,
        metadata: { reason: "platform invoice pdf download", invoiceNumber: invoice.invoiceNumber },
      });
    } else {
      // 2. Normal customer session: require authenticated org admin
      const session = await auth();
      if (!session?.user) {
        return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
      }

      const authorizedTenantId = (session.user as any).tenantId as string | undefined;
      if (!authorizedTenantId) {
        return NextResponse.json({ success: false, message: "Unauthorized: Missing tenant ID" }, { status: 401 });
      }

      try {
        requireOrgAdmin(session);
      } catch {
        return NextResponse.json(
          { success: false, message: "Forbidden: Org admin role required" },
          { status: 403 },
        );
      }

      // 3. Retrieve invoice with tenant isolation check
      invoice = await getInvoiceById(id.trim(), authorizedTenantId);
      if (!invoice) {
        return NextResponse.json(
          { success: false, message: "Invoice not found or access denied" },
          { status: 404 },
        );
      }
    }

    // 4. Generate dynamic PDF stream
    const pdfBytes = await buildPlatformInvoicePdf(invoice);

    const filename = `Aupulens-Invoice-${invoice.invoiceNumber}.pdf`;

    return new NextResponse(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}"`,
        "Content-Length": String(pdfBytes.byteLength),
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
      },
    });
  } catch (err: unknown) {
    console.error("Download platform invoice PDF error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
