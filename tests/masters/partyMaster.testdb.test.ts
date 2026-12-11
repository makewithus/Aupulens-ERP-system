/**
 * PLT-01 (CM03 pp. 4-5, 32-33, PT-1): Unified Party Master, roles, dedupe resolver,
 * encrypted/masked PAN, merge with `mergedInto`, HTTP routes, and PM1/PM2 backfill.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiActionProposal from "@/models/ai/AiActionProposal";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import CrmAccount from "@/models/crm/Account";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import GstinCache from "@/models/sales/GstinCache";
import GspCallLog from "@/models/sales/GspCallLog";
import {
  backfillLegacyParties,
  resolveParty,
  upsertPartyWithRole,
} from "@/lib/masters/partyService";

const TENANT_A = "t-plt01-a";
const TENANT_B = "t-plt01-b";
const USER_ID = new mongoose.Types.ObjectId().toString();

let activeUser: { id: string; tenantId: string; role: string; name: string } = {
  id: USER_ID,
  tenantId: TENANT_A,
  role: "admin",
  name: "Alice Admin",
};

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: activeUser })),
}));

const CHARSET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function makeGstin(stateCode: string, pan: string, entityNo = "1"): string {
  const prefix14 = `${stateCode}${pan.toUpperCase()}${entityNo}Z`;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARSET.indexOf(prefix14[i]);
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return prefix14 + CHARSET[(36 - (sum % 36)) % 36];
}

function req(url: string, opts?: { method?: string; body?: unknown }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: opts?.body !== undefined ? { "content-type": "application/json" } : {},
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("Unified Party Master (PLT-01)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Party.init(),
      PartyRole.init(),
      AiActionProposal.init(),
      Customer.init(),
      Vendor.init(),
      CrmAccount.init(),
      PurchaseOrder.init(),
      GstinCache.init(),
      GspCallLog.init(),
    ]);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    activeUser = { id: USER_ID, tenantId: TENANT_A, role: "admin", name: "Alice Admin" };
    await Promise.all([
      Party.deleteMany({}),
      PartyRole.deleteMany({}),
      AiActionProposal.deleteMany({}),
      Customer.deleteMany({}),
      Vendor.deleteMany({}),
      CrmAccount.deleteMany({}),
      PurchaseOrder.deleteMany({}),
      GstinCache.deleteMany({}),
      GspCallLog.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("PT-1: links 'Deccan Steel Supplies' (CRM) and 'DECCAN STEEL SUPPLIES PVT LTD' (Sales) with same GSTIN into one party and two roles without a proposal", async () => {
    const gstin = makeGstin("27", "AABCD1234E");
    const partiesRoute = await import("@/app/api/v2/masters/parties/route");

    const crmRes = await partiesRoute.POST(
      req("http://localhost/api/v2/masters/parties", {
        method: "POST",
        body: {
          legalName: "Deccan Steel Supplies",
          gstin,
          role: "lead",
          source: { module: "crm" },
        },
      }),
    );
    expect(crmRes.status).toBe(201);
    const crmJson = await crmRes.json();
    expect(crmJson.party.panEncrypted).toBeUndefined();
    expect(crmJson.party.panHash).toBeUndefined();
    expect(crmJson.party.panMasked).toBe("AA*****34E");

    const salesRes = await partiesRoute.POST(
      req("http://localhost/api/v2/masters/parties", {
        method: "POST",
        body: {
          legalName: "DECCAN STEEL SUPPLIES PVT LTD",
          gstin,
          role: "customer",
          source: { module: "sales" },
        },
      }),
    );
    expect(salesRes.status).toBe(200);
    const salesJson = await salesRes.json();
    expect(String(salesJson.party._id)).toBe(String(crmJson.party._id));
    expect(salesJson.resolution.action).toBe("link");
    expect(salesJson.resolution.proposalId).toBeUndefined();

    expect(await Party.countDocuments({ tenantId: TENANT_A })).toBe(1);
    const roles = await PartyRole.find({ tenantId: TENANT_A, partyId: crmJson.party._id }).lean();
    expect(roles.map((r) => r.role).sort()).toEqual(["customer", "lead"]);
    expect(await AiActionProposal.countDocuments({ tenantId: TENANT_A, module: "masters" })).toBe(0);

    // Multi-state GSTIN under same PAN attaches onto same legal party
    const gujaratGstin = makeGstin("24", "AABCD1234E");
    const multiState = await upsertPartyWithRole({
      tenantId: TENANT_A,
      legalName: "DECCAN STEEL SUPPLIES PVT LTD",
      gstin: gujaratGstin,
      role: "vendor",
    });
    expect(String(multiState.party._id)).toBe(String(crmJson.party._id));
    expect(multiState.party.gstins.map((g: any) => g.gstin).sort()).toEqual([gujaratGstin, gstin].sort());

    // Raw DB stores encrypted PAN + hash, never plaintext PAN
    const rawParty = await Party.findById(crmJson.party._id).lean();
    expect(rawParty?.panEncrypted).toMatch(/^[^:]+:[^:]+:[^:]+$/);
    expect(rawParty?.panEncrypted).not.toContain("AABCD1234E");
    expect(rawParty?.panHash).toHaveLength(64);
  });

  it("raises a fix_data AiActionProposal for moderate-confidence fuzzy name matches (0.70..0.95) without auto-merging", async () => {
    await upsertPartyWithRole({
      tenantId: TENANT_A,
      legalName: "Apex Precision Optics",
      role: "customer",
    });

    const resolveRes = await resolveParty({
      tenantId: TENANT_A,
      name: "APEX PRECISION OPTICS PVT LTD",
    });

    expect(resolveRes.action).toBe("proposal");
    expect(resolveRes.confidence).toBeGreaterThanOrEqual(0.7);
    expect(resolveRes.confidence).toBeLessThanOrEqual(0.95);
    expect(resolveRes.proposalId).toBeTruthy();

    const prop = await AiActionProposal.findById(resolveRes.proposalId).lean();
    expect(prop?.actionType).toBe("fix_data");
    expect(prop?.module).toBe("masters");
    expect(prop?.status).toBe("proposed");
  });

  it("merges duplicate parties cleanly, blocks non-admin merges (403), enforces tenant isolation, and follows mergedInto", async () => {
    const first = await upsertPartyWithRole({
      tenantId: TENANT_A,
      legalName: "Kiran Lenses",
      gstin: makeGstin("27", "AABCK5555L"),
      role: "customer",
    });
    const second = await upsertPartyWithRole({
      tenantId: TENANT_A,
      legalName: "Kiran Optical Works",
      role: "vendor",
    });

    const mergeRoute = await import("@/app/api/v2/masters/parties/merge/route");
    const detailRoute = await import("@/app/api/v2/masters/parties/[id]/route");
    const listRoute = await import("@/app/api/v2/masters/parties/route");

    activeUser = { id: USER_ID, tenantId: TENANT_A, role: "user", name: "Viewer" };
    const forbidden = await mergeRoute.POST(
      req("http://localhost/api/v2/masters/parties/merge", {
        method: "POST",
        body: { survivorId: String(first.party._id), duplicateId: String(second.party._id) },
      }),
    );
    expect(forbidden.status).toBe(403);

    activeUser = { id: USER_ID, tenantId: TENANT_A, role: "finance", name: "Finance" };
    const merged = await mergeRoute.POST(
      req("http://localhost/api/v2/masters/parties/merge", {
        method: "POST",
        body: { survivorId: String(first.party._id), duplicateId: String(second.party._id) },
      }),
    );
    expect(merged.status).toBe(200);

    // Fetching merged duplicate transparently follows mergedInto to survivor
    const dupGet = await detailRoute.GET(
      req(`http://localhost/api/v2/masters/parties/${second.party._id}`),
      { params: Promise.resolve({ id: String(second.party._id) }) },
    );
    expect(dupGet.status).toBe(200);
    const dupJson = await dupGet.json();
    expect(String(dupJson.party._id)).toBe(String(first.party._id));
    expect(dupJson.roles.map((r: any) => r.role).sort()).toEqual(["customer", "vendor"]);

    // Tenant B sees empty list and 404
    activeUser = { id: USER_ID, tenantId: TENANT_B, role: "admin", name: "Other" };
    const listB = await (await listRoute.GET(req("http://localhost/api/v2/masters/parties"))).json();
    expect(listB.items).toHaveLength(0);
    const getB = await detailRoute.GET(
      req(`http://localhost/api/v2/masters/parties/${first.party._id}`),
      { params: Promise.resolve({ id: String(first.party._id) }) },
    );
    expect(getB.status).toBe(404);
  });

  it("PM1/PM2: backfills Sales customers, Admin vendors, and CRM accounts into unified parties and adds vendor role from POs", async () => {
    const gstin = makeGstin("29", "AABCM7777P");
    const cust = await Customer.create({
      tenantId: TENANT_A,
      header: { name: "Metro Frame Co", displayName: "Metro Frame Co", is_company: true },
      gstin,
      createdBy: USER_ID,
    } as any);
    await Vendor.create({
      tenantId: TENANT_A,
      name: "Metro Packaging Vendor",
      category: "Packaging",
    } as any);
    await CrmAccount.create({
      tenantId: TENANT_A,
      company_name: "METRO FRAME CO PVT LTD",
      type: "Customer",
      tax_id: gstin,
      createdBy: USER_ID,
    } as any);
    await PurchaseOrder.create({
      tenantId: TENANT_A,
      name: "PO/PM2/001",
      partnerId: cust._id,
      orderLines: [],
      createdBy: USER_ID,
    } as any);

    const dry = await backfillLegacyParties(TENANT_A, { apply: false });
    expect(dry.customersScanned).toBe(1);
    expect(dry.vendorsScanned).toBe(1);
    expect(dry.crmAccountsScanned).toBe(1);
    expect(await Party.countDocuments({ tenantId: TENANT_A })).toBe(0);

    const applied = await backfillLegacyParties(TENANT_A, { apply: true });
    expect(applied.vendorRolesAdded).toBeGreaterThanOrEqual(2);

    // Metro Frame Co (Sales + PO) and METRO FRAME CO PVT LTD (CRM) merged via identical GSTIN into one party
    const mergedParties = await Party.find({ tenantId: TENANT_A, "gstins.gstin": gstin }).lean();
    expect(mergedParties).toHaveLength(1);
    const roles = await PartyRole.find({ tenantId: TENANT_A, partyId: mergedParties[0]._id }).lean();
    expect(roles.map((r) => r.role).sort()).toEqual(["customer", "vendor"]);
    expect(mergedParties[0].legacyRefs.customerIds).toContain(String(cust._id));
  });
});

