/**
 * Real MongoDB, two workspaces. Skipped unless QA_RUN_DB_TESTS=1 and a disposable mongod is listening on
 * QA_DISPOSABLE_MONGO_PORT (see "Disposable MongoDB" in docs/AI_BRAIN_HANDOFF.md). The database is local, test-named by
 * tests/setup/mongoSafety.ts, unique per run and dropped afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import { installTenantOwnershipGuard, TenantOwnershipError } from "@/lib/db/tenantOwnershipGuard";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";

const run = process.env.QA_RUN_DB_TESTS === "1";
const uri = `mongodb://127.0.0.1:${process.env.QA_DISPOSABLE_MONGO_PORT}/aupulens_test_tenant_${randomUUID().replaceAll("-", "")}`;
const ALPHA = "tenant-alpha";
const BRAVO = "tenant-bravo";

describe.skipIf(!run)("tenant ownership on a real database", () => {
  let alphaOrder: any;
  let bravoCustomer: any;

  beforeAll(async () => {
    installTenantOwnershipGuard(mongoose);
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    const owner = new mongoose.Types.ObjectId();
    const alphaCustomer = await Customer.create({ tenantId: ALPHA, createdBy: owner, header: { name: "Alpha Vendor" } });
    bravoCustomer = await Customer.create({ tenantId: BRAVO, createdBy: owner, header: { name: "Bravo Vendor" } });
    alphaOrder = await PurchaseOrder.create({ tenantId: ALPHA, name: "PO-A", partnerId: alphaCustomer._id, orderLines: [], createdBy: owner });
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("a request body with another tenant is refused and nothing changes", async () => {
    const error = await PurchaseOrder.findOneAndUpdate({ _id: alphaOrder._id, tenantId: ALPHA }, { $set: { tenantId: BRAVO } }).catch((e) => e);
    expect(error).toBeInstanceOf(TenantOwnershipError);
    expect((await PurchaseOrder.findById(alphaOrder._id).lean<any>()).tenantId).toBe(ALPHA);
  });

  it("repeating the record's own tenant updates normally", async () => {
    await PurchaseOrder.findOneAndUpdate({ _id: alphaOrder._id, tenantId: ALPHA }, { $set: { tenantId: ALPHA, name: "PO-A2" } });
    expect((await PurchaseOrder.findById(alphaOrder._id).lean<any>()).name).toBe("PO-A2");
  });

  it("a tenant-scoped update can't reach the other workspace's record", async () => {
    const result = await Customer.updateOne({ _id: bravoCustomer._id, tenantId: ALPHA }, { $set: { "header.name": "Changed" } });
    expect(result.matchedCount).toBe(0);
  });

  it("a saved record can't change tenant", async () => {
    const doc = await PurchaseOrder.findById(alphaOrder._id);
    doc!.set("tenantId", BRAVO);
    await expect(doc!.save()).rejects.toBeInstanceOf(TenantOwnershipError);
  });

  it("a bulk write with one bad operation writes nothing", async () => {
    await expect(PurchaseOrder.bulkWrite([
      { updateOne: { filter: { _id: alphaOrder._id, tenantId: ALPHA }, update: { $set: { name: "PO-BULK" } } } },
      { updateOne: { filter: { _id: alphaOrder._id, tenantId: ALPHA }, update: { $unset: { tenantId: "" } } } },
    ])).rejects.toBeInstanceOf(TenantOwnershipError);
    expect((await PurchaseOrder.findById(alphaOrder._id).lean<any>()).name).toBe("PO-A2");
  });

  it("an upsert pinned to a tenant creates the record in that tenant", async () => {
    const created = await Customer.findOneAndUpdate(
      { tenantId: BRAVO, "header.name": "Upserted" },
      { $setOnInsert: { tenantId: BRAVO, createdBy: new mongoose.Types.ObjectId() } },
      { upsert: true, new: true },
    );
    expect(created?.tenantId).toBe(BRAVO);
  });
});
