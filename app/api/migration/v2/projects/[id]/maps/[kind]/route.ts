import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { MigrationMap, MigrationProject, MIGRATION_MAP_KINDS } from "@/models/admin/MigrationV2";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";
import { TEMPLATES } from "@/lib/migration/v2/templates";

type Params = { params: Promise<{ id: string; kind: string }> };

async function scope(props: Params) {
  const { id, kind } = await props.params;
  const s = await migrationSession();
  if (!s) return { error: unauthorized() };
  if (!(MIGRATION_MAP_KINDS as readonly string[]).includes(kind)) return { error: NextResponse.json({ success: false, message: `kind is one of ${MIGRATION_MAP_KINDS.join(", ")}.` }, { status: 400 }) };
  const project = mongoose.isValidObjectId(id) ? await MigrationProject.findOne({ _id: id, tenantId: s.tenantId }).select("_id").lean() : null;
  if (!project) return { error: NextResponse.json({ success: false, code: "PROJECT_NOT_FOUND" }, { status: 404 }) };
  return { s, projectId: project._id, kind };
}

/** GET /api/migration/v2/projects/:id/maps/:kind[?version=n]: the latest (or a given) version of a map. */
export async function GET(req: NextRequest, props: Params) {
  const sc = await scope(props);
  if ("error" in sc) return sc.error;
  const version = Number(req.nextUrl.searchParams.get("version"));
  const filter = { tenantId: sc.s.tenantId, projectId: sc.projectId, kind: sc.kind, ...(version > 0 ? { version } : {}) };
  const map = await MigrationMap.findOne(filter).sort({ version: -1 }).lean();
  return NextResponse.json({ success: true, data: map });
}

/** PUT /api/migration/v2/projects/:id/maps/:kind { entries, template? }: maps are versioned; this adds a version. */
export async function PUT(req: NextRequest, props: Params) {
  const sc = await scope(props);
  if ("error" in sc) return sc.error;
  const body = (await req.json().catch(() => null)) as { entries?: unknown; template?: unknown } | null;
  if (!Array.isArray(body?.entries)) return NextResponse.json({ success: false, message: "Send entries as an array." }, { status: 400 });
  // A column map (MIG-06) names template keys: [{ entityType, header, key }].
  if (sc.kind === "column" && !body.entries.every((e) => {
    const c = e as { entityType?: unknown; header?: unknown; key?: unknown };
    return typeof c?.header === "string" && c.header.trim() && TEMPLATES[String(c.entityType)]?.columns.some((t) => t.key === c.key);
  })) {
    return NextResponse.json({ success: false, message: "Column map entries are { entityType, header, key } with a key of that entity's template." }, { status: 400 });
  }
  const latest = await MigrationMap.findOne({ tenantId: sc.s.tenantId, projectId: sc.projectId, kind: sc.kind }).sort({ version: -1 }).select("version").lean();
  try {
    // The unique (tenant, project, kind, version) index turns a concurrent save into 409, never a lost version.
    const map = await MigrationMap.create({
      tenantId: sc.s.tenantId,
      projectId: sc.projectId,
      kind: sc.kind,
      version: (latest?.version ?? 0) + 1,
      template: body.template === true,
      entries: body.entries,
      createdBy: sc.s.userId,
    });
    return NextResponse.json({ success: true, data: map }, { status: 201 });
  } catch (e) {
    return migrationError(e);
  }
}
