/**
 * LOC-01 DB integration tests (AC-CP-01): per-entity countryPack / accountingStandard,
 * pre-posting updates, permanent lock after first posting, OrgUnit Company scope, and org-settings/config parity.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import CountryPack from "@/models/finance/CountryPack";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import OrgUnit from "@/models/admin/OrgUnit";
import User from "@/models/auth/User";
import AdminRole from "@/models/platform/AdminRole";
import OrganizationType from "@/models/platform/OrganizationType";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { ensureBuiltInCountryPacks, getPack } from "@/lib/country-packs";
import { updateOrganizationConfiguration, OrganizationConfigurationError } from "@/lib/platform/organizations/configuration";
import { createOrganization } from "@/lib/platform/organizations/create";
import { invalidateAdminRoleCache } from "@/lib/platform/auth/adminRbac";
import { ADMIN_CAPABILITY, ADMIN_ROLE, ORGANIZATION_TYPE, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { GET as getEntityPack, PATCH as patchEntityPack } from "@/app/api/v1/entities/[id]/pack/route";
import { PATCH as patchOrgSettings } from "@/app/api/admin/org-settings/route";
import { POST as createOrgUnit } from "@/app/api/org/units/route";
import { POST as register } from "@/app/api/auth/register/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

const reqJson = (url: string, body: unknown, method = "PATCH") =>
  new NextRequest(url, {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

const asUser = (tenantId: string, userId: string, role = "admin") =>
  vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId, role } } as never);

describe.skipIf(!run)("LOC-01 country pack storage & AC-CP-01 immutability lock", () => {
  const userId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      CountryPack.init(),
      JournalEntry.init(),
      Organization.init(),
      OrgUnit.init(),
      User.init(),
      AdminRole.init(),
      OrganizationType.init(),
    ]);
    await ensureBuiltInCountryPacks();
    await AdminRole.updateOne(
      { role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN },
      { $set: { capabilities: [ADMIN_CAPABILITY.MANAGE_ORGANIZATIONS, ADMIN_CAPABILITY.ASSIGN_PLAN], description: "" } },
      { upsert: true },
    );
    await OrganizationType.updateOne(
      { type: ORGANIZATION_TYPE.SME },
      { $set: { label: "SME", defaultConfig: { enabledModules: ["finance"], maxUsers: 10, aiCallsPerMonth: 100 } } },
      { upsert: true },
    );
    invalidateAdminRoleCache();
  }, 60_000);

  beforeEach(async () => {
    await Promise.all([
      Account.deleteMany({}),
      JournalEntry.deleteMany({}),
      Organization.deleteMany({}),
      OrgUnit.deleteMany({}),
      User.deleteMany({}),
    ]);
    vi.mocked(auth).mockReset();
  });

  afterEach(() => {
    vi.mocked(auth).mockReset();
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("initializes countryPack on register & createOrganization and resolves legacy orgs to India default", async () => {
    const regRes = await register(
      reqJson(
        "http://localhost/api/auth/register",
        {
          name: "Asha",
          email: "asha@loc01.test",
          phone: "9999999999",
          password: "password123",
          companyName: "Asha Trading",
          subdomain: "loc01-reg",
          country: "India",
        },
        "POST",
      ),
    );
    expect(regRes.status).toBe(201);
    const resolvedReg = await getPack("loc01-reg");
    expect(resolvedReg.selection).toMatchObject({ packId: "IN", version: 1, accountingStandard: "IND_AS" });
    expect(resolvedReg.pack.presentation.terminology["tax.registration"]).toBe("GSTIN");

    await createOrganization(
      { id: userId, email: "adm@loc01.test", name: "Adm", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "s1" },
      {
        name: "Nimbus US",
        subdomain: "loc01-us",
        organizationType: ORGANIZATION_TYPE.SME,
        ownerName: "Owner US",
        ownerEmail: "us@loc01.test",
        ownerPhone: "9999999999",
        ownerPassword: "password123",
        country: "United States",
      },
    );
    const resolvedUs = await getPack("loc01-us");
    expect(resolvedUs.selection).toMatchObject({ packId: "US", version: 1, accountingStandard: "US_GAAP" });

    await Organization.create({
      name: "Legacy Co",
      subdomain: "loc01-legacy",
      ownerUserId: new mongoose.Types.ObjectId(),
      settings: { country: "India" },
    });
    const resolvedLegacy = await getPack("loc01-legacy");
    expect(resolvedLegacy.selection.packId).toBe("IN");
    expect(resolvedLegacy.selection.accountingStandard).toBe("IND_AS");
    expect(resolvedLegacy.locked).toBe(false);
  });

  it("AC-CP-01: allows changing pack/standard before posting, then refuses changes once a journal posts", async () => {
    const tenantId = "loc01-lock";
    await Organization.create({
      name: "Lock Co",
      subdomain: tenantId,
      ownerUserId: new mongoose.Types.ObjectId(),
      settings: { country: "India", countryPack: { packId: "IN", version: 1, accountingStandard: "IND_AS" } },
    });
    await applyStartingChart({ tenantId, createdBy: userId, rows: resolveInStartingChart().rows });

    asUser(tenantId, userId, "finance");
    const preRes = await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "IN", accountingStandard: "IGAAP" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(preRes.status).toBe(200);
    const preBody = await preRes.json();
    expect(preBody.data.selection.accountingStandard).toBe("IGAAP");

    const preSwitchRes = await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "US" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(preSwitchRes.status).toBe(200);

    // Switch back to India before posting
    await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "IN", accountingStandard: "IND_AS" }),
      { params: Promise.resolve({ id: "default" }) },
    );

    const cashAcc = await Account.findOne({ tenantId, code: "110110" }).lean();
    const revAcc = await Account.findOne({ tenantId, code: "410110" }).lean();
    expect(cashAcc && revAcc).toBeTruthy();

    await createPostedJournalEntry({
      tenantId,
      origin: "manual",
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { name: "", date: new Date("2026-05-10T06:30:00Z"), journalType: "general" },
      lineIds: [
        { accountId: cashAcc!._id, label: "Receipt", debit: 1000, credit: 0 },
        { accountId: revAcc!._id, label: "Sales", debit: 0, credit: 1000 },
      ],
      totals: { amountUntaxed: 1000, amountTax: 0, amountTotal: 1000 },
      createdBy: userId,
    });

    // Get shows locked: true
    const getRes = await getEntityPack(
      new NextRequest(`http://localhost/api/v1/entities/${tenantId}/pack`),
      { params: Promise.resolve({ id: tenantId }) },
    );
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).data.locked).toBe(true);

    // AC-CP-01: Refuse switch via entity pack API (to US OR to IGAAP)
    const switchPackRes = await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "US" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(switchPackRes.status).toBe(409);
    expect((await switchPackRes.json()).code).toBe("COUNTRY_PACK_LOCKED");

    const switchStdRes = await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "IN", accountingStandard: "IGAAP" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(switchStdRes.status).toBe(409);

    // Same-value idempotent PATCH succeeds
    const noopRes = await patchEntityPack(
      reqJson(`http://localhost/api/v1/entities/default/pack`, { packId: "IN", accountingStandard: "IND_AS" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(noopRes.status).toBe(200);

    // Also locked on admin org-settings PATCH & platform configuration update
    asUser(tenantId, userId, "admin");
    const orgSettingsRes = await patchOrgSettings(
      reqJson("http://localhost/api/admin/org-settings", { settings: { country: "United States" } }),
    );
    expect(orgSettingsRes.status).toBe(409);

    await expect(
      updateOrganizationConfiguration(
        { id: userId, email: "adm@loc01.test", name: "Adm", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "s2" },
        tenantId,
        { country: "United States" },
        "attempted post-posting switch",
      ),
    ).rejects.toThrowError(OrganizationConfigurationError);

    // Non-country updates on org-settings still succeed cleanly
    const themeRes = await patchOrgSettings(
      reqJson("http://localhost/api/admin/org-settings", { settings: { themeColor: "#111827" } }),
    );
    expect(themeRes.status).toBe(200);

    // F24: a posted workspace with no country saved can set one that resolves to its own pack.
    await Organization.updateOne({ subdomain: tenantId }, { $set: { "settings.country": "" } });
    const firstCountryRes = await patchOrgSettings(reqJson("http://localhost/api/admin/org-settings", { settings: { country: "India" } }));
    expect(firstCountryRes.status).toBe(200);
    await Organization.updateOne({ subdomain: tenantId }, { $set: { "settings.country": "" } });
    await updateOrganizationConfiguration(
      { id: userId, email: "adm@loc01.test", name: "Adm", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "s3" },
      tenantId,
      { country: "india" },
      "first country after posting",
    );
    const after = await Organization.findOne({ subdomain: tenantId }).lean<any>();
    expect(after.settings.countryPack).toMatchObject({ packId: "IN", accountingStandard: "IND_AS" });
  });

  it("supports Company-level OrgUnit pack config, rejects non-Company units, and enforces auth/isolation", async () => {
    const tA = "loc01-a";
    const tB = "loc01-b";
    await Organization.create({ name: "Co A", subdomain: tA, ownerUserId: new mongoose.Types.ObjectId(), settings: { country: "India" } });
    await Organization.create({ name: "Co B", subdomain: tB, ownerUserId: new mongoose.Types.ObjectId(), settings: { country: "India" } });

    vi.mocked(auth).mockResolvedValue(null as never);
    const unauthRes = await getEntityPack(
      new NextRequest("http://localhost/api/v1/entities/default/pack"),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(unauthRes.status).toBe(401);

    asUser(tA, userId, "sales");
    const forbiddenRes = await patchEntityPack(
      reqJson("http://localhost/api/v1/entities/default/pack", { packId: "IN", accountingStandard: "IGAAP" }),
      { params: Promise.resolve({ id: "default" }) },
    );
    expect(forbiddenRes.status).toBe(403);

    // Admin creates Company OrgUnit on US provision pack vs invalid Branch OrgUnit with countryPack
    asUser(tA, userId, "admin");
    const branchErr = await createOrgUnit(
      reqJson("http://localhost/api/org/units", {
        name: "North Branch",
        level: "Branch",
        countryPack: { packId: "US" },
      }, "POST"),
    );
    expect(branchErr.status).toBe(422);

    const companyRes = await createOrgUnit(
      reqJson("http://localhost/api/org/units", {
        name: "US Sub",
        level: "Company",
        countryPack: { packId: "US", accountingStandard: "US_GAAP" },
      }, "POST"),
    );
    expect(companyRes.status).toBe(200);
    const companyBody = await companyRes.json();
    const companyUnitId = String(companyBody.data._id);

    const getUnitRes = await getEntityPack(
      new NextRequest(`http://localhost/api/v1/entities/${companyUnitId}/pack`),
      { params: Promise.resolve({ id: companyUnitId }) },
    );
    expect(getUnitRes.status).toBe(200);
    expect((await getUnitRes.json()).data.selection.packId).toBe("US");

    // Tenant B cannot access Tenant A's Company OrgUnit or Tenant A's subdomain
    asUser(tB, userId, "admin");
    const crossUnitRes = await getEntityPack(
      new NextRequest(`http://localhost/api/v1/entities/${companyUnitId}/pack`),
      { params: Promise.resolve({ id: companyUnitId }) },
    );
    expect(crossUnitRes.status).toBe(404);

    const crossSubRes = await getEntityPack(
      new NextRequest(`http://localhost/api/v1/entities/${tA}/pack`),
      { params: Promise.resolve({ id: tA }) },
    );
    expect(crossSubRes.status).toBe(404);
  });
});
