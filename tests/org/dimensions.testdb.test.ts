/**
 * PLT-04 (CM03 pp. 7, 33): OrgUnit GSTIN registrations + stateCode inheritance,
 * Dimension links, and pure/sandboxed `dimension_rules` evaluation.
 * Skipped unless QA_RUN_DB_TESTS=1 for DB tests; pure evaluator tests always run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import OrgUnit from "@/models/admin/OrgUnit";
import Dimension from "@/models/finance/Dimension";
import DimensionRule from "@/models/finance/DimensionRule";
import { evaluateDimensionWhen, resolveDocumentDimensions, resolveEffectiveGstin } from "@/lib/org/dimensions";

const TENANT = "t-plt04-dims";
const USER_ID = new mongoose.Types.ObjectId().toString();
const VALID_MH_GSTIN = "27AAPFU0939F1ZV";

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: USER_ID, tenantId: TENANT, role: "admin", name: "Org Admin" } })),
}));

describe("PLT-04 dimension_rules evaluator (pure)", () => {
  it("evaluates rule strings and structured JSONLogic predicates without eval", () => {
    expect(evaluateDimensionWhen("doc.channel == 'export' && amountMinor >= 1000", { doc: { channel: "export" }, amountMinor: 2500 })).toBe(true);
    expect(evaluateDimensionWhen({ and: [{ "==": [{ var: "doc.projectType" }, "capex"] }, { in: [{ var: "doc.stateCode" }, ["27", "29"]] }] }, { doc: { projectType: "capex", stateCode: "27" } })).toBe(true);
    expect(evaluateDimensionWhen({ "==": [{ var: "doc.__proto__" }, "bad"] }, { doc: {} })).toBe(false);
  });
});

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("OrgUnit GSTIN Inheritance & Dimension Resolution (PLT-04)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([OrgUnit.init(), Dimension.init(), DimensionRule.init()]);
  });

  beforeEach(async () => {
    await Promise.all([OrgUnit.deleteMany({}), Dimension.deleteMany({}), DimensionRule.deleteMany({})]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("inherits GSTIN/stateCode down OrgUnit hierarchy and resolves explicit > orgUnit > priority rules", async () => {
    const orgRoute = await import("@/app/api/org/units/route");
    const dimRulesRoute = await import("@/app/api/v2/org/dimension-rules/route");
    const resolveRoute = await import("@/app/api/v2/org/dimensions/resolve/route");

    const postOrg = (body: unknown) =>
      orgRoute.POST(
        new NextRequest("http://localhost/api/org/units", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    // Invalid GSTIN checksum -> 422
    const badGstin = await postOrg({ name: "Bad Reg", level: "Registration", gstin: "27AAPFU0939F1ZZ" });
    expect(badGstin.status).toBe(422);

    const company = await (await postOrg({ name: "Nimbus Optics Ltd", code: "HQ", level: "Company" })).json();
    const reg = await (
      await postOrg({
        name: "Maharashtra GST Reg",
        code: "MH-REG",
        level: "Registration",
        parentId: String(company.data._id),
        gstin: VALID_MH_GSTIN,
      })
    ).json();
    expect(reg.data.stateCode).toBe("27");

    const branch = await (
      await postOrg({
        name: "Mumbai West Branch",
        code: "BOM-WEST",
        level: "Branch",
        parentId: String(reg.data._id),
        createDimension: true,
      })
    ).json();
    expect(branch.data.dimensionId).toBeTruthy();

    const warehouse = await (
      await postOrg({
        name: "Bhiwandi Fulfilment",
        code: "WH-BHI",
        level: "Warehouse",
        parentId: String(branch.data._id),
        createDimension: true,
      })
    ).json();

    // Leaf warehouse inherits Registration's GSTIN + stateCode
    const gstInfo = await resolveEffectiveGstin(TENANT, String(warehouse.data._id));
    expect(gstInfo).toMatchObject({ gstin: VALID_MH_GSTIN, stateCode: "27", level: "Registration" });

    // Create two dimension rules with different priorities
    await dimRulesRoute.POST(
      new NextRequest("http://localhost/api/v2/org/dimension-rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Low priority default dept",
          eventType: "sales.invoice.posted",
          when: "doc.channel == 'retail'",
          set: { department: "DEPT-RETAIL-LOW", costCentre: "CC-LOW" },
          priority: 10,
        }),
      }),
    );
    await dimRulesRoute.POST(
      new NextRequest("http://localhost/api/v2/org/dimension-rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "High priority eyewear dept",
          eventType: "sales.invoice.posted",
          when: { "==": [{ var: "doc.channel" }, "retail"] },
          set: { department: "DEPT-OPTICS", costCentre: "CC-MUM-01" },
          priority: 100,
        }),
      }),
    );

    const resolveRes = await resolveRoute.POST(
      new NextRequest("http://localhost/api/v2/org/dimensions/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          eventType: "sales.invoice.posted",
          orgUnitId: String(warehouse.data._id),
          doc: { channel: "retail" },
          explicitDims: { project: "PRJ-FLAGSHIP" },
        }),
      }),
    );
    expect(resolveRes.status).toBe(200);
    const resolved = await resolveRes.json();

    expect(resolved.dims).toEqual({
      project: "PRJ-FLAGSHIP",
      warehouse: "WH-BHI",
      branch: "BOM-WEST",
      department: "DEPT-OPTICS",
      costCentre: "CC-MUM-01",
    });
    expect(resolved.sources).toEqual({
      project: "explicit",
      warehouse: "org_unit",
      branch: "org_unit",
      department: "rule",
      costCentre: "rule",
    });
    expect(resolved.effectiveRegistration).toMatchObject({ gstin: VALID_MH_GSTIN, stateCode: "27" });
  });
});

