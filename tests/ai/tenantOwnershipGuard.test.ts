/**
 * Real Mongoose and real schemas, no database: the guard rejects before any network call. A permitted write then fails on
 * the missing connection instead, so these tests can tell "refused" from "let through". Database behaviour is covered by
 * tenantOwnership.testdb.test.ts, which needs the disposable MongoDB.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import mongoose from "mongoose";
import { installTenantOwnershipGuard, ownershipViolation, TenantOwnershipError } from "@/lib/db/tenantOwnershipGuard";

const schemaOptions = { bufferCommands: false, autoCreate: false, autoIndex: false };
// Compiled BEFORE the guard installs: the import order a mongoose.plugin() would silently miss.
const Early = mongoose.model("GuardEarly", new mongoose.Schema({ tenantId: String, name: String, n: Number }, schemaOptions));
let Late: mongoose.Model<any>;
let Platform: mongoose.Model<any>;

const refused = (work: Promise<unknown>) => work.then(() => null, (e) => e).then((e) => expect(e).toBeInstanceOf(TenantOwnershipError));
const allowed = (work: Promise<unknown>) => work.then(() => null, (e) => e).then((e) => expect(e).not.toBeInstanceOf(TenantOwnershipError));

beforeAll(() => {
  installTenantOwnershipGuard(mongoose);
  installTenantOwnershipGuard(mongoose); // idempotent
  Late = mongoose.model("GuardLate", new mongoose.Schema({ tenantId: String, name: String }, schemaOptions));
  Platform = mongoose.model("GuardPlatform", new mongoose.Schema({ key: String, name: String }, schemaOptions));
});

describe("ownershipViolation", () => {
  it.each([
    ["$set to another tenant", { tenantId: "a" }, { $set: { tenantId: "b" } }],
    ["implicit set", { tenantId: "a" }, { tenantId: "b" }],
    ["$set with no tenant in the filter", { _id: "1" }, { $set: { tenantId: "b" } }],
    ["$unset", { tenantId: "a" }, { $unset: { tenantId: "" } }],
    ["$rename from", { tenantId: "a" }, { $rename: { tenantId: "old" } }],
    ["$rename to", { tenantId: "a" }, { $rename: { other: "tenantId" } }],
    ["$inc", { tenantId: "a" }, { $inc: { tenantId: 1 } }],
    ["$currentDate", { tenantId: "a" }, { $currentDate: { tenantId: true } }],
    ["$min", { tenantId: "a" }, { $min: { tenantId: "z" } }],
    ["a nested path", { tenantId: "a" }, { $set: { "tenantId.x": 1 } }],
    ["$setOnInsert contradicting the filter", { tenantId: "a" }, { $setOnInsert: { tenantId: "b" } }],
    ["pipeline $set", { tenantId: "a" }, [{ $set: { tenantId: "b" } }]],
    ["pipeline $unset", { tenantId: "a" }, [{ $unset: "tenantId" }]],
    ["pipeline $unset list", { tenantId: "a" }, [{ $unset: ["x", "tenantId"] }]],
    ["pipeline $replaceWith", { tenantId: "a" }, [{ $replaceWith: "$other" }]],
    ["pipeline $project", { tenantId: "a" }, [{ $project: { tenantId: 0 } }]],
  ])("refuses %s", (_name, filter, update) => {
    expect(ownershipViolation(filter, update)).toEqual(expect.any(String));
  });

  it("refuses a replacement that drops or changes the tenant", () => {
    expect(ownershipViolation({ tenantId: "a" }, { name: "x" }, { replace: true })).toEqual(expect.any(String));
    expect(ownershipViolation({ tenantId: "a" }, { tenantId: "b" }, { replace: true })).toEqual(expect.any(String));
    expect(ownershipViolation({ _id: "1" }, { tenantId: "a" }, { replace: true })).toEqual(expect.any(String));
  });

  it("refuses an upsert that could create an ownerless record", () => {
    expect(ownershipViolation({ name: "x" }, { $set: { name: "y" } }, { upsert: true })).toEqual(expect.any(String));
  });

  // Each of these is a real pattern from the codebase, so the guard must let it through unchanged.
  it.each([
    ["ordinary field update", { _id: "1", tenantId: "a" }, { $set: { name: "x" } }],
    ["no tenant in the filter, none in the update", { _id: "1" }, { $set: { name: "x" } }],
    ["a client echoing its own tenant", { _id: "1", tenantId: "a" }, { $set: { tenantId: "a", name: "x" } }],
    ["ai/memory upsert", { tenantId: "a", userId: "u" }, { $set: { tenantId: "a", userId: "u", enabled: true } }],
    ["BOM spread", { _id: "1", tenantId: "a" }, { name: "x", tenantId: "a" }],
    ["delivery-methods", { tenantId: "a", name: "x" }, { $setOnInsert: { tenantId: "a", name: "x" } }],
    ["PlatformPayment: stamped on insert, no tenant in the filter", { razorpayPaymentId: "p" }, { $setOnInsert: { tenantId: "a" } }],
    ["the default-workspace alias", { tenantId: "default-tenant" }, { $set: { tenantId: "default" } }],
    ["a filter using $in", { tenantId: { $in: ["default", "default-tenant"] } }, { $set: { tenantId: "default" } }],
    ["a tenant inside $and", { $and: [{ tenantId: "a" }, { name: "x" }] }, { $set: { tenantId: "a" } }],
    ["an unrelated pipeline", { tenantId: "a" }, [{ $set: { name: "x" } }]],
  ])("allows %s", (_name, filter, update) => {
    expect(ownershipViolation(filter, update)).toBeNull();
  });

  it("global catalog rows may upsert with no tenant, but still can't change one", () => {
    expect(ownershipViolation({ key: "t1" }, { $set: { name: "x" } }, { upsert: true, globalRows: true })).toBeNull();
    expect(ownershipViolation({ key: "t1" }, { $set: { tenantId: "a" } }, { upsert: true, globalRows: true })).toEqual(expect.any(String));
    expect(ownershipViolation({ tenantId: "a" }, { $unset: { tenantId: "" } }, { globalRows: true })).toEqual(expect.any(String));
  });

  it("allows upserts that pin or stamp a tenant, and a same-tenant replacement", () => {
    expect(ownershipViolation({ tenantId: "a", name: "x" }, { $set: { n: 1 } }, { upsert: true })).toBeNull();
    expect(ownershipViolation({ payment: "p" }, { $setOnInsert: { tenantId: "a" } }, { upsert: true })).toBeNull();
    expect(ownershipViolation({ tenantId: "a" }, { tenantId: "a", name: "x" }, { replace: true })).toBeNull();
  });
});

describe("the guard on real Mongoose calls", () => {
  const moved = { $set: { tenantId: "b" } };
  const calls: [string, (M: mongoose.Model<any>) => Promise<unknown>][] = [
    ["updateOne", (M) => M.updateOne({ tenantId: "a" }, moved).exec()],
    ["updateMany", (M) => M.updateMany({ tenantId: "a" }, moved).exec()],
    ["findOneAndUpdate", (M) => M.findOneAndUpdate({ tenantId: "a" }, moved).exec()],
    ["findByIdAndUpdate", (M) => M.findByIdAndUpdate("507f1f77bcf86cd799439011", moved).exec()],
    ["awaited, without exec()", async (M) => await M.updateOne({ tenantId: "a" }, moved)],
    ["replaceOne", (M) => M.replaceOne({ tenantId: "a" }, { tenantId: "b", name: "x" }).exec()],
    ["findOneAndReplace", (M) => M.findOneAndReplace({ tenantId: "a" }, { name: "x" }).exec()],
    ["bulkWrite updateOne", (M) => M.bulkWrite([{ updateOne: { filter: { tenantId: "a" }, update: moved } }])],
    ["bulkWrite updateMany", (M) => M.bulkWrite([{ updateMany: { filter: { tenantId: "a" }, update: moved } }])],
    ["bulkWrite replaceOne", (M) => M.bulkWrite([{ replaceOne: { filter: { tenantId: "a" }, replacement: { tenantId: "b" } } }])],
    ["document updateOne", (M) => M.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a" }).updateOne(moved).exec()],
    ["document updateOne, awaited", async (M) => await M.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a" }).updateOne(moved)],
  ];

  it.each(calls)("refuses %s on a model compiled before the guard", async (_name, call) => {
    await refused(call(Early));
  });

  it.each(calls)("refuses %s on a model compiled after it", async (_name, call) => {
    await refused(call(Late));
  });

  it("refuses saving a loaded record with a changed tenant", async () => {
    const doc = Early.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a", name: "x" });
    doc.set("tenantId", "b");
    await refused(doc.save());
  });

  it("rejects a whole bulk write before anything runs, naming the model", async () => {
    const error = await Early.bulkWrite([
      { updateOne: { filter: { tenantId: "a" }, update: { $set: { name: "fine" } } } },
      { updateOne: { filter: { tenantId: "a" }, update: moved } },
    ]).catch((e) => e);
    expect(error).toBeInstanceOf(TenantOwnershipError);
    expect(error.message).toMatch(/GuardEarly/);
    expect(error.status).toBe(400);
  });

  it("does not edit the request", async () => {
    const update = { $set: { tenantId: "b", name: "x" } };
    await refused(Early.updateOne({ tenantId: "a" }, update).exec());
    expect(update).toEqual({ $set: { tenantId: "b", name: "x" } });
  });

  it("lets legitimate writes through to the driver", async () => {
    await allowed(Early.updateOne({ tenantId: "a" }, { $set: { name: "x" } }).exec());
    await allowed(Early.updateOne({ tenantId: "a" }, { $set: { tenantId: "a" } }).exec());
    await allowed(Early.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a" }).updateOne({ $set: { name: "x" } }).exec());
    await allowed(Early.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a" }).updateOne({ $set: { tenantId: "a" } }).exec());
    await allowed(Early.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: "a" }).save());
    await allowed(new Early({ tenantId: "b", name: "new record" }).save());
    await allowed(Early.bulkWrite([{ insertOne: { document: { tenantId: "b" } } }, { deleteOne: { filter: { tenantId: "a" } } }]));
  });

  it("leaves reads and deletes alone", async () => {
    await allowed(Early.find({ tenantId: "a" }).exec());
    await allowed(Early.deleteOne({ tenantId: "a" }).exec());
  });

  it("skips models with no tenantId path", async () => {
    await allowed(Platform.updateOne({ key: "x" }, { $set: { tenantId: "b", name: "y" } }, { strict: false }).exec());
    await allowed(Platform.updateOne({ key: "x" }, { $set: { name: "y" } }, { upsert: true }).exec());
  });

  it("is installed by lib/db.ts, the module every database call goes through", () => {
    expect(readFileSync("lib/db.ts", "utf8")).toMatch(/installTenantOwnershipGuard\(mongoose\)/);
  });
});
