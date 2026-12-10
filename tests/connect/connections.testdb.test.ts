/**
 * INT-05 (PRD §64.12) on a real disposable MongoDB through the connection routes: AC-INT-05a (no credential
 * value readable from Mongo), AC-INT-05b (live needs clearing, fee and bank accounts), the kill switch, and the
 * `integrations` → `connections` migration. Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
for (const k of ["AZURE_KEY_VAULT_URL", "CONNECT_RAW_BODY_BLOB_SAS_URL"]) delete process.env[k];
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Connection from "@/models/shared/Connection";
import ConnectVaultSecret from "@/models/shared/ConnectVaultSecret";
import RawEvent from "@/models/shared/RawEvent";
import { encrypt } from "@/lib/crypto";
import { signForScheme } from "@/lib/integrations/webhookVerify";
import { migrateConnections } from "@/lib/connect/migrateConnections";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int05";
const USER = new mongoose.Types.ObjectId().toString();
const KEY_SECRET = "rzp_secret_PLAINTEXT_int05";
const HOOK_SECRET = "whsec_PLAINTEXT_int05";

type Routes = typeof import("@/app/api/integrations/connections/route");
type IdRoutes = typeof import("@/app/api/integrations/connections/[id]/route");
type ToggleRoute = typeof import("@/app/api/integrations/connections/[id]/toggle/route");
let routes: Routes;
let idRoutes: IdRoutes;
let toggle: ToggleRoute;
const as = (tenantId = T) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role: "admin" } } as never);
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: object) => idRoutes.PATCH(makeRequest(`http://localhost/api/integrations/connections/${id}`, { method: "PATCH", body: JSON.stringify(body) }), ctx(id));

/** Every string in every document of every collection, for a plaintext search. */
async function everyStoredString(): Promise<string> {
  const db = mongoose.connection.db!;
  const out: string[] = [];
  for (const c of await db.listCollections().toArray()) for (const d of await db.collection(c.name).find({}).toArray()) out.push(JSON.stringify(d));
  return out.join("\n");
}

describe.skipIf(!run)("connections v2 (INT-05)", () => {
  let id: string;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([Connection.init(), ConnectVaultSecret.init(), RawEvent.init()]);
    routes = await import("@/app/api/integrations/connections/route");
    idRoutes = await import("@/app/api/integrations/connections/[id]/route");
    toggle = await import("@/app/api/integrations/connections/[id]/toggle/route");
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-05a: a new connection stores only vault names; no credential value is readable from Mongo", async () => {
    as();
    const res = await routes.POST(makeRequest("http://localhost/api/integrations/connections", { method: "POST", body: JSON.stringify({ connectorId: "razorpay", credentials: { keyId: "rzp_test_KEYID", keySecret: KEY_SECRET, webhookSecret: HOOK_SECRET } }) }));
    expect(res.status).toBe(200);
    const view = (await res.json()).data;
    id = String(view._id);
    expect(view).toMatchObject({ mode: "test", enabled: true, credentialsSet: { keyId: true, keySecret: true, webhookSecret: true } });
    expect(JSON.stringify(view)).not.toContain(KEY_SECRET);
    const doc = await Connection.findById(id).lean();
    expect(doc!.credentialRef).toEqual({ keySecret: `conn-${id}-keySecret`, webhookSecret: `conn-${id}-webhookSecret` });
    expect(doc!.config).toEqual({ keyId: "rzp_test_KEYID" });
    const all = await everyStoredString();
    expect(all).not.toContain(KEY_SECRET);
    expect(all).not.toContain(HOOK_SECRET);
    expect(JSON.stringify(doc)).not.toMatch(/[A-Za-z0-9+/=]{16}:[A-Za-z0-9+/=]{20,}:/); // no lib/crypto ciphertext on the connection
    // A blank secret on PATCH keeps the stored one; a second connection of the same connector and account is refused.
    expect((await patch(id, { credentials: { keySecret: "" } })).status).toBe(200);
    expect((await Connection.findById(id).lean())!.credentialRef.keySecret).toBe(`conn-${id}-keySecret`);
    const dup = await routes.POST(makeRequest("http://localhost/api/integrations/connections", { method: "POST", body: JSON.stringify({ connectorId: "razorpay", credentials: { keySecret: "other" } }) }));
    expect(dup.status).toBe(409);
    expect(await ConnectVaultSecret.countDocuments({ tenantId: T })).toBe(2); // the refused one left no secret behind
  });

  it("AC-INT-05b: live cannot be set without the clearing, fee and bank accounts", async () => {
    as();
    const res = await patch(id, { mode: "live" });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("LIVE_NEEDS_ACCOUNTS");
    const mk = (tenantId: string, accountName: string, accountClass: string) => Account.create({ tenantId, accountName, accountClass });
    const [clearing, fee, bank] = await Promise.all([mk(T, "Razorpay clearing", "bank"), mk(T, "Gateway charges", "other_expense"), mk(T, "HDFC current", "bank")]);
    const foreign = await mk("t-other", "Their bank", "bank");
    expect((await patch(id, { mode: "live", settings: { clearingAccountId: String(clearing._id), feeAccountId: String(fee._id) } })).status).toBe(422);
    expect((await patch(id, { settings: { bankAccountId: String(foreign._id) } })).status).toBe(422);
    expect((await Connection.findById(id).lean())!.mode).toBe("test");
    await expect(Connection.updateOne({ _id: id }, { $set: { mode: "live" } })).rejects.toThrow(/CONNECTION_SAVE_ONLY/);
    const conn = (await Connection.findById(id))!;
    conn.mode = "live";
    await expect(conn.save()).rejects.toThrow(/LIVE_NEEDS_ACCOUNTS/);
    const ok = await patch(id, { mode: "live", settings: { clearingAccountId: String(clearing._id), feeAccountId: String(fee._id), bankAccountId: String(bank._id) } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data.mode).toBe("live");
    expect((await patch(id, { settings: { feeAccountId: null } })).status).toBe(422);
  });

  it("the kill switch pauses a live connection and resumes it to live", async () => {
    as();
    expect(await (await toggle.POST(makeRequest(`http://localhost/x`, { method: "POST" }), ctx(id))).json()).toMatchObject({ data: { enabled: false, mode: "paused" } });
    expect(await (await toggle.POST(makeRequest(`http://localhost/x`, { method: "POST" }), ctx(id))).json()).toMatchObject({ data: { enabled: true, mode: "live" } });
    as("t-other");
    expect((await toggle.POST(makeRequest(`http://localhost/x`, { method: "POST" }), ctx(id))).status).toBe(404);
  });

  it("migrates old integrations rows: same id and token, secrets to the vault, credentials stripped, webhooks still verify", async () => {
    const legacy = mongoose.connection.db!.collection("integrations");
    const oldId = new mongoose.Types.ObjectId();
    const token = crypto.randomBytes(24).toString("hex");
    await legacy.insertMany([
      { _id: oldId, tenantId: T, connectorId: "stripe", name: "Old Stripe", status: "connected", enabled: false, webhookToken: token, createdBy: new mongoose.Types.ObjectId(), createdAt: new Date(), credentials: { secretKey: encrypt("sk_PLAINTEXT_old"), webhookSecret: encrypt(HOOK_SECRET) } },
      { _id: new mongoose.Types.ObjectId(), tenantId: T, connectorId: "stripe", name: "Second Stripe", enabled: true, webhookToken: "b".repeat(48), createdBy: new mongoose.Types.ObjectId(), createdAt: new Date(), credentials: { webhookSecret: "not-ciphertext" } },
    ]);
    const dry = await migrateConnections({ apply: false });
    expect(dry.map((p) => [p.action, p.secrets, p.undecryptable])).toEqual([["migrate", ["secretKey", "webhookSecret"], []], ["migrate", [], ["webhookSecret"]]]);
    expect(await Connection.exists({ _id: oldId })).toBeNull();

    await migrateConnections({ apply: true });
    const moved = await Connection.findById(oldId).lean();
    expect(moved).toMatchObject({ name: "Old Stripe", mode: "paused", resumeMode: "test", webhookToken: token, externalAccountId: "", credentialRef: { secretKey: `conn-${oldId}-secretKey`, webhookSecret: `conn-${oldId}-webhookSecret` } });
    expect((await Connection.findOne({ name: "Second Stripe" }).lean())!.externalAccountId).toMatch(/^legacy:/);
    expect(await legacy.countDocuments({ credentials: { $exists: true } })).toBe(0);
    const all = await everyStoredString();
    expect(all).not.toContain("sk_PLAINTEXT_old");
    expect((await migrateConnections({ apply: true })).map((p) => p.action)).toEqual(["skip_done", "skip_done"]);

    // The provider's old URL still verifies against the migrated secret and stores (paused keeps receiving).
    const { POST } = await import("@/app/api/public/integrations/webhooks/[connectionId]/[token]/route");
    const body = JSON.stringify({ id: "evt_MIGRATED", type: "charge.succeeded", created: 1765350200, data: { object: { id: "ch_M", object: "charge", amount: 100, currency: "inr", status: "succeeded" } } });
    const res = await POST(new NextRequest(`http://localhost/api/public/integrations/webhooks/${oldId}/${token}`, { method: "POST", body, headers: { "stripe-signature": signForScheme("stripe", body, HOOK_SECRET) } }), { params: Promise.resolve({ connectionId: String(oldId), token }) });
    expect(res.status).toBe(200);
    expect(await RawEvent.countDocuments({ providerEventId: "evt_MIGRATED" })).toBe(1);
  });
});
