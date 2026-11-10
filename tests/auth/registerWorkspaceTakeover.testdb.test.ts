/**
 * C-41: unauthenticated POST /api/auth/register used to join an EXISTING workspace as admin and overwrite its
 * organisation owner. It now only creates a new workspace with its first admin; joining goes through invitations.
 * Real disposable MongoDB (nothing mocked except a forced user-create failure). Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import SubscriptionEvent from "@/models/admin/SubscriptionEvent";
import { POST as register } from "@/app/api/auth/register/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const ORIGINAL_FLAG = process.env.ALLOW_PUBLIC_REGISTRATION;
const req = (body: object) => ({ json: async () => body, headers: new Headers() }) as any;
const signup = (email: string, subdomain?: string) =>
  register(req({ name: "N", email, phone: "9999999999", password: "password123", companyName: "Acme", ...(subdomain === undefined ? {} : { subdomain }) }));
const setFlag = (v: string | undefined) => (v === undefined ? delete process.env.ALLOW_PUBLIC_REGISTRATION : (process.env.ALLOW_PUBLIC_REGISTRATION = v));
const snapshot = async (tenantId: string) => ({
  owner: String((await Organization.findOne({ subdomain: tenantId }).lean())?.ownerUserId),
  users: (await User.find({ tenantId }).select("email role").sort({ email: 1 }).lean()).map((u) => `${u.email}:${u.role}`),
  accounts: (await Account.find({ tenantId }).select("code name updatedAt").sort({ code: 1, name: 1 }).lean()).map((a: any) => `${a.code}|${a.name}|${+a.updatedAt}`),
  events: await SubscriptionEvent.countDocuments({ tenantId }),
});

describe.skipIf(!run)("public registration cannot take over workspaces (C-41)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Promise.all([Organization.init(), User.init()]); // unique indexes must exist before the race test
  });
  afterEach(() => { setFlag(ORIGINAL_FLAG); vi.restoreAllMocks(); });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("a new workspace still gets its organisation, first admin as owner, chart of accounts and billing event", async () => {
    const res = await signup("owner@x.test", "acme-c41");
    expect(res.status).toBe(201);
    const owner = await User.findOne({ tenantId: "acme-c41" }).lean();
    expect(owner).toMatchObject({ email: "owner@x.test", role: "admin" });
    expect(String((await Organization.findOne({ subdomain: "acme-c41" }).lean())!.ownerUserId)).toBe(String(owner!._id));
    expect(await Account.countDocuments({ tenantId: "acme-c41" })).toBeGreaterThan(0);
    expect(await SubscriptionEvent.countDocuments({ tenantId: "acme-c41" })).toBe(1);
    expect(typeof (await res.json()).tempToken).toBe("string"); // auto-login unchanged (C-24 is separate)
  });

  it.each([["unset", undefined], ["true", "true"], ["false", "false"], ["FALSE", "FALSE"]])(
    "flag %s: joining an existing workspace is refused and changes nothing",
    async (_label, flag) => {
      setFlag(flag);
      const before = await snapshot("acme-c41");
      const res = await signup(`attacker-${_label}@x.test`, "acme-c41");
      expect(res.status).toBe(409);
      expect((await res.json()).tempToken).toBeUndefined();
      expect(await snapshot("acme-c41")).toEqual(before);
    },
  );

  it.each([["unset", undefined], ["true", "true"], ["false", "false"]])("flag %s: a new workspace is still created", async (label, flag) => {
    setFlag(flag);
    expect((await signup(`n-${label}@x.test`, `fresh-${label.toLowerCase()}-c41`)).status).toBe(201);
  });

  it("an email already registered elsewhere can still create its own new workspace", async () => {
    expect((await signup("owner@x.test", "second-c41")).status).toBe(201);
  });

  it.each([undefined, "", "default", "default-tenant", " DEFAULT ", "Bad_Name", "-x-", "a"])("subdomain %j is refused with no writes", async (sub) => {
    const before = await User.countDocuments({});
    const orgs = await Organization.countDocuments({});
    expect((await signup("reserved@x.test", sub)).status).toBe(400);
    expect(await User.countDocuments({})).toBe(before);
    expect(await Organization.countDocuments({})).toBe(orgs);
  });

  it("users without an Organization document still own their tenant id", async () => {
    await User.create({ name: "Legacy", email: "legacy@x.test", phone: "1", password: "hashhash", role: "admin", tenantId: "legacy-c41" });
    expect((await signup("intruder@x.test", "legacy-c41")).status).toBe(409);
    expect(await Organization.countDocuments({ subdomain: "legacy-c41" })).toBe(0);
    expect(await User.countDocuments({ tenantId: "legacy-c41" })).toBe(1);
  });

  it("an organisation left without users cannot be reclaimed", async () => {
    const placeholder = new mongoose.Types.ObjectId();
    await Organization.create({ name: "Orphan", subdomain: "orphan-c41", ownerUserId: placeholder });
    expect((await signup("claimer@x.test", "orphan-c41")).status).toBe(409);
    expect(await User.countDocuments({ tenantId: "orphan-c41" })).toBe(0);
    expect(String((await Organization.findOne({ subdomain: "orphan-c41" }).lean())!.ownerUserId)).toBe(String(placeholder));
  });

  it("concurrent signups for one new subdomain: one organisation, one admin, no orphaned users", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => signup(`racer${i}@x.test`, "race-c41")));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
    expect(await Organization.countDocuments({ subdomain: "race-c41" })).toBe(1);
    const users = await User.find({ tenantId: "race-c41" }).lean();
    expect(users).toHaveLength(1);
    expect(users[0].role).toBe("admin");
    expect(String((await Organization.findOne({ subdomain: "race-c41" }).lean())!.ownerUserId)).toBe(String(users[0]._id));
    expect(await SubscriptionEvent.countDocuments({ tenantId: "race-c41" })).toBe(1);
  });

  it("a failed billing-history event doesn't fail a signup whose workspace already exists", async () => {
    vi.spyOn(SubscriptionEvent, "create").mockRejectedValueOnce(new Error("simulated event write failure"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await signup("evt@x.test", "event-c41");
    expect(res.status).toBe(201);
    const owner = await User.findOne({ tenantId: "event-c41" }).lean();
    expect(String((await Organization.findOne({ subdomain: "event-c41" }).lean())!.ownerUserId)).toBe(String(owner!._id));
    expect(await SubscriptionEvent.countDocuments({ tenantId: "event-c41" })).toBe(0);
  });

  it("a failed admin creation removes the new organisation, so the name can be used again", async () => {
    vi.spyOn(User, "create").mockRejectedValueOnce(new Error("simulated user write failure"));
    expect((await signup("first@x.test", "fail-c41")).status).toBe(500);
    expect(await Organization.countDocuments({ subdomain: "fail-c41" })).toBe(0);
    expect(await User.countDocuments({ tenantId: "fail-c41" })).toBe(0);
    expect(await SubscriptionEvent.countDocuments({ tenantId: "fail-c41" })).toBe(0);
    vi.restoreAllMocks();
    expect((await signup("first@x.test", "fail-c41")).status).toBe(201);
  });
});
