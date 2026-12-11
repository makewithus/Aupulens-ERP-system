import { NextRequest, NextResponse } from "next/server";
import { MigrationProject, MIGRATION_SOURCE_SYSTEMS } from "@/models/admin/MigrationV2";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/** GET /api/migration/v2/projects: this workspace's migration projects, newest first (§65.8, MIG-03). */
export async function GET() {
  const s = await migrationSession();
  if (!s) return unauthorized();
  const projects = await MigrationProject.find({ tenantId: s.tenantId }).sort({ createdAt: -1 }).limit(200).lean();
  return NextResponse.json({ success: true, data: projects });
}

/** POST /api/migration/v2/projects { name, sourceSystem, entityId?, strategy?, cutoverDate? }: a draft project. */
export async function POST(req: NextRequest) {
  const s = await migrationSession();
  if (!s) return unauthorized();
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const sourceSystem = body?.sourceSystem;
  const cutoverDate = typeof body?.cutoverDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.cutoverDate) ? new Date(`${body.cutoverDate}T00:00:00.000Z`) : null;
  if (!name || !(MIGRATION_SOURCE_SYSTEMS as readonly unknown[]).includes(sourceSystem) || (body?.cutoverDate != null && !cutoverDate)) {
    return NextResponse.json({ success: false, message: `Send name, sourceSystem (${MIGRATION_SOURCE_SYSTEMS.join(", ")}) and an optional cutoverDate YYYY-MM-DD.` }, { status: 400 });
  }
  try {
    const project = await MigrationProject.create({
      tenantId: s.tenantId,
      entityId: typeof body?.entityId === "string" ? body.entityId : "",
      name,
      sourceSystem,
      strategy: typeof body?.strategy === "string" ? body.strategy : undefined,
      cutoverDate,
      owner: s.userId,
    });
    return NextResponse.json({ success: true, data: project }, { status: 201 });
  } catch (e) {
    return migrationError(e);
  }
}
