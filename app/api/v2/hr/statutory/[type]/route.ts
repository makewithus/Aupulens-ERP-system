import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { PayrollEngineError } from "@/lib/hr/payrollEngine";
import {
  buildStatutoryReturn,
  remitStatutoryChallan,
  type StatutoryReturnType,
} from "@/lib/hr/statutoryReturns";

const VALID_TYPES = new Set<StatutoryReturnType>(["ecr", "esi", "pt", "tds"]);

const remitSchema = z.object({
  periodLabel: z.string().min(1),
  challanRef: z.string().min(1),
  runId: z.string().optional(),
  bankAccountId: z.string().optional(),
  paidAt: z.string().optional(),
  items: z
    .array(
      z.object({
        code: z.string().min(1),
        role: z.enum(["statutory_payable", "pf_payable", "esi_payable", "pt_payable", "lwf_payable", "tds_payable"]),
        amountMinor: z.number().int().positive(),
      }),
    )
    .min(1),
});

/** HR-08: GET /api/v2/hr/statutory/[type]?month=11&year=2026&format=json|txt */
export const GET = withApiRoute(
  { roles: ["admin", "finance", "accountant", "hr", "auditor"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { type } = await (routeCtx as { params: Promise<{ type: string }> }).params;
    const t = type.toLowerCase() as StatutoryReturnType;
    if (!VALID_TYPES.has(t)) {
      return NextResponse.json({ error: `Unsupported statutory return "${type}".` }, { status: 404 });
    }
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const month = sp.get("month") ? Number(sp.get("month")) : undefined;
    const year = sp.get("year") ? Number(sp.get("year")) : undefined;
    const runId = sp.get("runId") || undefined;
    const stateCode = sp.get("stateCode") || undefined;
    const format = sp.get("format") || "json";

    const data = await buildStatutoryReturn({
      tenantId: ctx.tenantId,
      type: t,
      month,
      year,
      runId,
      stateCode,
    });

    if (format === "txt" && t === "ecr" && "text" in data) {
      return new NextResponse(data.text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="epfo-ecr-${year ?? "all"}-${month ?? "all"}.txt"`,
        },
      });
    }

    return NextResponse.json({ success: true, ...data });
  },
);

/** HR-08: POST /api/v2/hr/statutory/[type] — record statutory challan remittance onto GL via hr.statutory.remitted. */
export const POST = withApiRoute(
  { roles: ["admin", "finance", "accountant", "hr"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { type } = await (routeCtx as { params: Promise<{ type: string }> }).params;
    const t = type.toLowerCase() as StatutoryReturnType;
    if (!VALID_TYPES.has(t)) {
      return NextResponse.json({ error: `Unsupported statutory return "${type}".` }, { status: 404 });
    }
    const raw = await req.json().catch(() => null);
    const parsed = remitSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid challan remittance payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const res = await remitStatutoryChallan({
        tenantId: ctx.tenantId,
        type: t,
        periodLabel: parsed.data.periodLabel,
        challanRef: parsed.data.challanRef,
        runId: parsed.data.runId,
        bankAccountId: parsed.data.bankAccountId,
        paidAt: parsed.data.paidAt ? new Date(parsed.data.paidAt) : undefined,
        items: parsed.data.items,
        actor: { id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, ...res }, { status: 201 });
    } catch (err: any) {
      if (err instanceof PayrollEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

