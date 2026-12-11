/**
 * PLT-03 (CM03 pp. 6, 32-33, P2): Canonical Item Master, multi-hop UoM conversions,
 * 3-tier account resolution (`item -> category -> tenant role`), HTTP APIs, and PM3 backfill.
 * Skipped unless QA_RUN_DB_TESTS=1 for DB suites; pure UoM conversion unit tests always run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import ItemCategory from "@/models/shared/ItemCategory";
import ItemMaster from "@/models/shared/ItemMaster";
import Product from "@/models/inventory/Product";
import MfgItem from "@/models/manufacturing/Item";
import StockMove from "@/models/inventory/StockMove";
import { backfillLegacyItems, convertQuantity, resolveItemAccount, upsertItem } from "@/lib/masters/itemService";

const TENANT_A = "t-plt03-a";
const TENANT_B = "t-plt03-b";
const USER_ID = new mongoose.Types.ObjectId().toString();

let activeUser = { id: USER_ID, tenantId: TENANT_A, role: "admin", name: "Item Tester" };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: activeUser })),
}));

function req(url: string, opts?: { method?: string; body?: unknown }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: opts?.body !== undefined ? { "content-type": "application/json" } : {},
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

describe("PLT-03 UoM conversions (pure)", () => {
  it("converts direct, reverse, and multi-hop UoM chains and rejects unmapped UoMs", () => {
    const uom = {
      base: "PCS",
      conversions: [
        { from: "BOX", to: "PCS", factor: 12 },
        { from: "CTN", to: "BOX", factor: 10 },
      ],
    };
    expect(convertQuantity(uom, 2, "CTN", "PCS").quantity).toBe(240);
    expect(convertQuantity(uom, 240, "PCS", "CTN").quantity).toBe(2);
    expect(convertQuantity(uom, 5, "pcs", "PCS").quantity).toBe(5);
    expect(() => convertQuantity(uom, 1, "KG", "PCS")).toThrow(/No UoM conversion/);
  });
});

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("Item Master, 3-Tier Account Resolution & PM3 Backfill (PLT-03)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      ItemCategory.init(),
      ItemMaster.init(),
      Product.init(),
      MfgItem.init(),
      StockMove.init(),
    ]);
  });

  beforeEach(async () => {
    activeUser = { id: USER_ID, tenantId: TENANT_A, role: "admin", name: "Item Tester" };
    await Promise.all([
      Account.deleteMany({}),
      AccountRole.deleteMany({}),
      ItemCategory.deleteMany({}),
      ItemMaster.deleteMany({}),
      Product.deleteMany({}),
      MfgItem.deleteMany({}),
      StockMove.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("enforces item -> category -> tenant role account precedence and exposes /api/v2/masters/items + convert-uom", async () => {
    const itemAcc = await Account.create({
      tenantId: TENANT_A,
      code: "114111",
      name: "Lens Stock Specific",
      accountClass: "inventory",
      normalBalance: "debit",
    } as any);
    const catCogs = await Account.create({
      tenantId: TENANT_A,
      code: "510111",
      name: "Optics COGS Category",
      accountClass: "material_cost",
      normalBalance: "debit",
    } as any);
    const roleRev = await Account.create({
      tenantId: TENANT_A,
      code: "410110",
      name: "Default Sales Revenue",
      accountClass: "revenue",
      normalBalance: "credit",
    } as any);
    await AccountRole.create({
      tenantId: TENANT_A,
      role: "default_revenue",
      accountId: roleRev._id,
      source: "manual",
    } as any);

    const catRoute = await import("@/app/api/v2/masters/item-categories/route");
    const itemsRoute = await import("@/app/api/v2/masters/items/route");
    const itemDetailRoute = await import("@/app/api/v2/masters/items/[id]/route");
    const convRoute = await import("@/app/api/v2/masters/items/[id]/convert-uom/route");

    const catRes = await catRoute.POST(
      req("http://localhost/api/v2/masters/item-categories", {
        method: "POST",
        body: {
          code: "OPTICS",
          name: "Optical Lenses",
          defaultKind: "stock",
          accounts: { cogs: String(catCogs._id) },
        },
      }),
    );
    expect(catRes.status).toBe(201);
    const catId = String((await catRes.json()).category._id);

    const badStd = await itemsRoute.POST(
      req("http://localhost/api/v2/masters/items", {
        method: "POST",
        body: { code: "BAD-STD", name: "Bad Std Cost Item", valuation: "standard" },
      }),
    );
    expect(badStd.status).toBe(422);

    const createRes = await itemsRoute.POST(
      req("http://localhost/api/v2/masters/items", {
        method: "POST",
        body: {
          code: "LNS-100",
          name: "Single Vision 1.56 Lens",
          kind: "stock",
          categoryId: catId,
          uom: { base: "PCS", conversions: [{ from: "PAIR", to: "PCS", factor: 2 }] },
          hsnSac: "9001",
          gstRate: 12,
          sale: { ok: true, listPriceMinor: 150000 },
          accounts: { inventory: String(itemAcc._id) },
        },
      }),
    );
    expect(createRes.status).toBe(201);
    const createdItem = (await createRes.json()).item;
    const itemId = String(createdItem._id);

    // 1. Item override wins for `inventory`
    expect(await resolveItemAccount(TENANT_A, itemId, "inventory")).toMatchObject({
      accountId: String(itemAcc._id),
      source: "item",
    });
    // 2. Category wins for `cogs`
    expect(await resolveItemAccount(TENANT_A, itemId, "cogs")).toMatchObject({
      accountId: String(catCogs._id),
      source: "category",
    });
    // 3. Tenant role wins for `revenue`
    expect(await resolveItemAccount(TENANT_A, itemId, "revenue")).toMatchObject({
      accountId: String(roleRev._id),
      source: "tenant_role",
      role: "default_revenue",
    });

    // UoM endpoint conversion
    const convRes = await convRoute.POST(
      req(`http://localhost/api/v2/masters/items/${itemId}/convert-uom`, {
        method: "POST",
        body: { quantity: 10, fromUom: "PAIR", toUom: "PCS" },
      }),
      { params: Promise.resolve({ id: itemId }) },
    );
    expect(convRes.status).toBe(200);
    expect((await convRes.json()).quantity).toBe(20);

    // Tenant isolation
    activeUser = { id: USER_ID, tenantId: TENANT_B, role: "admin", name: "Tenant B" };
    const getB = await itemDetailRoute.GET(
      req(`http://localhost/api/v2/masters/items/${itemId}`),
      { params: Promise.resolve({ id: itemId }) },
    );
    expect(getB.status).toBe(404);
  });

  it("PM3: promotes Products referenced in StockMoves to kind 'stock' and moving_average", async () => {
    const prod = await Product.create({
      tenantId: TENANT_A,
      header: { name: "Anti-Glare Frame", sale_ok: true, purchase_ok: true },
      tab_general_information: { type: "consu", default_code: "FRM-01", list_price: 2000, standard_price: 1100, hsnSacCode: "9003", gstRate: 18 },
      status: "published",
      createdBy: USER_ID,
    } as any);

    await StockMove.create({
      tenantId: TENANT_A,
      reference: "MV/PM3/001",
      moveType: "incoming",
      lines: [{ productId: prod._id, productName: "Anti-Glare Frame", demand: 5, done: 5, unitCost: 1100, totalValue: 5500 }],
    } as any);

    await upsertItem({ tenantId: TENANT_A, code: "EXTRA", name: "Existing Service", kind: "service" });

    const dry = await backfillLegacyItems(TENANT_A, { apply: false });
    expect(dry.productsScanned).toBe(1);
    expect(await ItemMaster.countDocuments({ tenantId: TENANT_A })).toBe(1);

    const applied = await backfillLegacyItems(TENANT_A, { apply: true });
    expect(applied.promotedToStock).toBe(1);

    const migrated = await ItemMaster.findOne({ tenantId: TENANT_A, code: "FRM-01" }).lean();
    expect(migrated?.kind).toBe("stock");
    expect(migrated?.valuation).toBe("moving_average");
    expect(migrated?.sale?.listPriceMinor).toBe(200000);
    expect(migrated?.legacyRefs.productIds).toContain(String(prod._id));
  });
});

