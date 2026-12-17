import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import Plan from "@/models/platform/Plan";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AiActionProposal from "@/models/ai/AiActionProposal";
import DocumentAudit from "@/models/shared/DocumentAudit";
import AgentRun from "@/models/ai/AgentRun";
import { seedPlans } from "@/lib/platform/entitlements/planCatalog";
import { invalidateEntitlementsCache } from "@/lib/platform/entitlements/resolve";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runWithTenantContext } from "@/lib/db/tenantContext";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { recordComplianceAudit, redactPii } from "@/lib/compliance/audit";
import { verifyAuditChain } from "@/lib/audit/chain";
import { GET as auditEventsGet } from "@/app/api/audit-events/route";
import { GET as auditExportGet } from "@/app/api/audit-events/export/route";
import { scanContentForSecrets } from "@/scripts/security/secret-scan.mjs";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

const TENANT_A = "t-cmp-tenant-a";
const TENANT_B = "t-cmp-tenant-b";
const USER_A = new mongoose.Types.ObjectId().toString();
const USER_B = new mongoose.Types.ObjectId().toString();

function makeReq(urlPath: string) {
  return new NextRequest(new URL(urlPath, "http://localhost:3000"), { method: "GET" });
}

describe("§69 CMP-08 / CMP-05 pure secret scan & PII redaction", () => {
  it("detects leaked secret patterns without false-positiving clean inputs", () => {
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeMongo = "mongodb+srv://produser:" + "Sup3rS3cretPass@cluster0.example.mongodb.net/prod";
    const hits = scanContentForSecrets("fake/config.ts", `const k = "${fakeAws}";\nconst u = "${fakeMongo}";`);
    expect(hits.map((h: any) => h.rule)).toEqual(["AWS_ACCESS_KEY", "MONGODB_URI_WITH_PASSWORD"]);
    expect(scanContentForSecrets("fake/clean.ts", `const url = "mongodb://127.0.0.1:27183/aupulens_test_ci";`)).toEqual([]);
  });

  it("masks PAN, Aadhaar, bank account numbers, passwords, and emails cleanly", () => {
    const masked = redactPii({
      vendorName: "Kaveri Tools",
      pan: "ABCDE1234F",
      bankAccount: "123456789012",
      email: "cfo@kaveri.in",
      note: "Contact cfo@kaveri.in about ABCDE1234F",
    });
    expect(masked.vendorName).toBe("Kaveri Tools");
    expect(masked.pan).not.toContain("ABCDE");
    expect(masked.bankAccount).not.toContain("12345678");
    expect(masked.email).not.toContain("cfo@kaveri.in");
    expect(masked.note).not.toContain("cfo@kaveri.in");
    expect(masked.note).not.toContain("ABCDE1234F");
  });
});

describe.skipIf(!runDb)("§69 Now controls DB suite: CMP-01, CMP-02, CMP-05, AIG-05 (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      OrganizationEntitlement.init(),
      Plan.init(),
      Account.init(),
      JournalEntry.init(),
      AiActionProposal.init(),
      DocumentAudit.init(),
      AgentRun.init(),
    ]);
    await seedPlans();
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    const q = { tenantId: { $in: [TENANT_A, TENANT_B] } };
    await Promise.all([
      Organization.deleteMany({ subdomain: { $in: [TENANT_A, TENANT_B] } }),
      OrganizationEntitlement.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      Account.deleteMany(q),
      JournalEntry.deleteMany(q),
      AiActionProposal.deleteMany(q),
      mongoose.connection.collection("doc_audits").deleteMany(q),
      mongoose.connection.collection("audit_chain_heads").deleteMany({ _id: { $in: [TENANT_A, TENANT_B] as any } }),
      mongoose.connection.collection("agent_runs").deleteMany(q),
    ]);
    invalidateEntitlementsCache();

    await Organization.create([
      { name: "Tenant A Corp", subdomain: TENANT_A, ownerUserId: USER_A, settings: { ledger: { v2: { reports: true } } } },
      { name: "Tenant B Corp", subdomain: TENANT_B, ownerUserId: USER_B, settings: { ledger: { v2: { reports: true } } } },
    ]);
  });

  it("CMP-01: Tenant A inside tenant context cannot read, aggregate, update, or delete Tenant B records even by ID or spoofed tenantId", async () => {
    await applyStartingChart({ tenantId: TENANT_B, createdBy: USER_B, rows: inStartingChart(["trading"]) });
    const tenantBAcc = await Account.findOne({ tenantId: TENANT_B, code: "110110" }).lean<any>();
    const tenantBExp = await Account.findOne({ tenantId: TENANT_B, code: "610520" }).lean<any>();
    const tenantBJournal = await createPostedJournalEntry(
      {
        tenantId: TENANT_B,
        origin: "manual",
        voucherType: "journal",
        createdBy: USER_B,
        header: { journalType: "general", date: new Date("2026-06-01T06:00:00Z") },
        lineIds: [
          { accountId: tenantBExp._id, debit: 1000, credit: 0 },
          { accountId: tenantBAcc._id, debit: 0, credit: 1000 },
        ],
      },
      null,
      { emitEvent: false },
    );

    const leaked = await runWithTenantContext(TENANT_A, async () => {
      const byId = await Account.findById(tenantBAcc._id).lean();
      const spoofedFind = await Account.find({ _id: tenantBAcc._id, tenantId: TENANT_B }).lean();
      const agg = await JournalEntry.aggregate([{ $match: { _id: tenantBJournal._id } }]);
      const upd = await Account.updateMany({ _id: tenantBAcc._id }, { $set: { name: "TAMPERED" } });
      const del = await JournalEntry.deleteMany({ _id: tenantBJournal._id });
      return { byId, spoofedFind, agg, upd, del };
    });

    expect(leaked.byId).toBeNull();
    expect(leaked.spoofedFind).toEqual([]);
    expect(leaked.agg).toEqual([]);
    expect(leaked.upd.modifiedCount).toBe(0);
    expect(leaked.del.deletedCount).toBe(0);

    // Tenant B records remain intact
    const stillThere = await Account.findById(tenantBAcc._id).lean<any>();
    expect(stillThere?.name).not.toBe("TAMPERED");
  });

  it("CMP-02: withApiRoute enforces session (401), permissions/roles (403), and pins Tenant A isolation", async () => {
    const guarded = withApiRoute(
      { roles: ["admin", "finance"], permission: "finance.coa.edit" },
      async (_req, ctx) => {
        const count = await Account.countDocuments({});
        return Response.json({ tenantId: ctx.tenantId, count });
      },
    );

    (auth as any).mockResolvedValueOnce(null);
    expect((await guarded(makeReq("/api/test"))).status).toBe(401);

    (auth as any).mockResolvedValueOnce({ user: { id: USER_A, tenantId: TENANT_A, role: "sales" } });
    expect((await guarded(makeReq("/api/test"))).status).toBe(403);

    await applyStartingChart({ tenantId: TENANT_B, createdBy: USER_B, rows: inStartingChart(["trading"]) });
    (auth as any).mockResolvedValueOnce({ user: { id: USER_A, tenantId: TENANT_A, role: "finance" } });
    const okRes = await guarded(makeReq("/api/test"));
    expect(okRes.status).toBe(200);
    // Tenant B has 60+ accounts, Tenant A has 0 -> unscoped countDocuments({}) inside handler sees ONLY Tenant A (0)!
    expect(await okRes.json()).toEqual({ tenantId: TENANT_A, count: 0 });
  });

  it("CMP-02 entitlement bridge: withApiRoute({ module }) honors OrganizationEntitlement.modules over legacy org.tier", async () => {
    const finGuarded = withApiRoute({ module: "finance" }, async (_req, ctx) => Response.json({ ok: true, tenantId: ctx.tenantId }));

    await Organization.updateOne({ subdomain: TENANT_A }, { $set: { tier: "starter", subscriptionStatus: "active" } });
    await OrganizationEntitlement.create({ tenantId: TENANT_A, planKey: "enterprise" });
    invalidateEntitlementsCache(TENANT_A);
    (auth as any).mockResolvedValueOnce({ user: { id: USER_A, tenantId: TENANT_A, role: "admin" } });
    expect((await finGuarded(makeReq("/api/finance/statements/bs"))).status).toBe(200);

    await Organization.updateOne({ subdomain: TENANT_B }, { $set: { tier: "enterprise", subscriptionStatus: "active" } });
    await OrganizationEntitlement.create({ tenantId: TENANT_B, planKey: "starter" });
    invalidateEntitlementsCache(TENANT_B);
    (auth as any).mockResolvedValueOnce({ user: { id: USER_B, tenantId: TENANT_B, role: "admin" } });
    const denied = await finGuarded(makeReq("/api/finance/statements/bs"));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "MODULE_DISABLED" });
  });

  it("CMP-05 & AIG-05: writes PII-redacted hash-chained audit_events, enforces append-only on doc_audits & agent_runs, and exports CSV/JSON scoped per tenant", async () => {
    const aiRun = await AgentRun.create({
      tenantId: TENANT_A,
      agentId: "ap-clerk",
      tier: "extract",
      kind: "run",
      provider: "azure-openai",
      model: "gpt-4o",
      routeScope: "ap-clerk",
      region: "centralindia",
      autonomy: "ask",
      ok: true,
      output: "Vendor PAN ABCDE1234F email ap@vendor.in",
    });

    await expect(AgentRun.updateOne({ _id: aiRun._id }, { $set: { ok: false } })).rejects.toThrow(/append-only/i);
    await expect(AgentRun.deleteOne({ _id: aiRun._id })).rejects.toThrow(/append-only/i);

    const objId = new mongoose.Types.ObjectId();
    const auditRow = await recordComplianceAudit({
      tenantId: TENANT_A,
      objectType: "party",
      objectId: objId,
      action: "update",
      actor: { kind: "user", id: USER_A, name: "CA Reviewer" },
      docNumber: "VEN-001",
      requestId: "req-sec-1",
      aiActionId: aiRun._id,
      before: { pan: "ABCDE1234F", bankAccount: "998877665544" },
      after: { pan: "FGHIJ5678K", bankAccount: "112233445566" },
    });

    await recordComplianceAudit({
      tenantId: TENANT_B,
      objectType: "party",
      objectId: new mongoose.Types.ObjectId(),
      action: "create",
      actor: { kind: "user", id: USER_B, name: "Tenant B Admin" },
      after: { note: "Tenant B secret data" },
    });

    await expect(DocumentAudit.updateOne({ _id: auditRow._id }, { $set: { action: "tamper" } })).rejects.toThrow(/append-only/i);
    await expect(DocumentAudit.deleteOne({ _id: auditRow._id })).rejects.toThrow(/append-only/i);

    const chain = await verifyAuditChain(TENANT_A);
    expect(chain.ok).toBe(true);
    expect(chain.checked).toBeGreaterThanOrEqual(1);

    (auth as any).mockResolvedValue({ user: { id: USER_A, tenantId: TENANT_A, role: "admin" } });
    const listRes = await auditEventsGet(makeReq("/api/audit-events?entityType=party"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.events).toHaveLength(1);
    expect(listJson.events[0].tenantId).toBe(TENANT_A);
    expect(listJson.events[0].aiActionId).toBe(String(aiRun._id));
    expect(JSON.stringify(listJson.events[0].after)).not.toContain("FGHIJ5678K");
    expect(JSON.stringify(listJson.events[0].after)).not.toContain("1122334455");

    const csvRes = await auditExportGet(makeReq("/api/audit-events/export?format=csv"));
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    const csvText = await csvRes.text();
    expect(csvText).toContain("VEN-001");
    expect(csvText).not.toContain("Tenant B");

    // F36: export does not silently truncate at 500 rows
    const mongooseMod = (await import("mongoose")).default;
    const jsonInit = await (await auditExportGet(makeReq("/api/audit-events/export?format=json"))).json();
    const activeTenantId = String(jsonInit.events?.[0]?.tenantId ?? "");
    expect(activeTenantId).toBeTruthy();
    const docAuditCol = mongooseMod.connection.collection("doc_audits");
    const bulkRows = Array.from({ length: 520 }, (_, i) => ({
      tenantId: activeTenantId,
      docType: "purchase.bill",
      docId: new mongooseMod.Types.ObjectId(),
      docNumber: `BULK-${String(i + 1).padStart(4, "0")}`,
      action: "updated",
      fromState: "draft",
      toState: "posted",
      actor: { kind: "user", id: "u-bulk", name: "Bulk Tester" },
      eventIds: [],
      changedFields: [],
      createdAt: new Date(Date.now() - (i + 10) * 1000),
    }));
    await docAuditCol.insertMany(bulkRows);

    const jsonFullRes = await auditExportGet(makeReq("/api/audit-events/export?format=json"));
    expect(jsonFullRes.status).toBe(200);
    const jsonFull = await jsonFullRes.json();
    expect(jsonFull.count).toBeGreaterThanOrEqual(520);
    expect(jsonFull.events.length).toBeGreaterThanOrEqual(520);
    expect(jsonFull.truncated).toBe(false);

    const csvFullRes = await auditExportGet(makeReq("/api/audit-events/export?format=csv"));
    expect(csvFullRes.status).toBe(200);
    expect(Number(csvFullRes.headers.get("x-export-count"))).toBeGreaterThanOrEqual(520);
    expect(csvFullRes.headers.get("x-export-truncated")).toBe("false");
    const csvFullLines = (await csvFullRes.text()).trim().split(/\r?\n/);
    expect(csvFullLines.length).toBeGreaterThan(520);
  });
});

