/**
 * PLT-06 & PLT-07 (CM03 pp. 8-9, 33-34): /api/v2/docs HTTP API, legacy status translation, and ESLint status-write ban.
 * Skipped unless QA_RUN_DB_TESTS=1 for DB-backed route tests; ESLint PLT-07 probe always runs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ESLint } from "eslint";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiEvent from "@/models/ai/AiEvent";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Project from "@/models/shared/Project";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";

const TENANT_A = "t-plt06-a";
const TENANT_B = "t-plt06-b";
const ALICE_ID = new mongoose.Types.ObjectId().toString();
const BOB_ID = new mongoose.Types.ObjectId().toString();

let activeUser: { id: string; tenantId: string; role: string; name: string } = {
  id: ALICE_ID,
  tenantId: TENANT_A,
  role: "finance",
  name: "Alice",
};

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: activeUser })),
}));

const runDb = process.env.QA_RUN_DB_TESTS === "1";

function req(url: string, opts?: { method?: string; body?: unknown; headers?: Record<string, string> }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: {
      ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts?.headers ?? {}),
    },
    ...(opts?.body !== undefined ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) } : {}),
  });
}

describe("PLT-07 ESLint KERNEL_STATUS_WRITE_BAN", () => {
  it("flags direct DB status mutations and direct status assignments in kernelized routes while passing clean code", async () => {
    const eslint = new ESLint({ cwd: process.cwd() });

    const [badDbRes] = await eslint.lintText(
      `import Project from "@/models/shared/Project";\nexport async function PUT() { return Project.updateOne({ _id: "1" }, { $set: { status: "active" } }); }\n`,
      { filePath: "app/api/projects/[id]/route.ts" },
    );
    expect(badDbRes.errorCount).toBeGreaterThanOrEqual(1);
    expect(badDbRes.messages.some((m) => m.ruleId === "no-restricted-syntax" && m.message.includes("PLT-07"))).toBe(true);

    const [badAssignRes] = await eslint.lintText(
      `export async function PATCH(po: any) { po.status = "approved"; return po; }\n`,
      { filePath: "app/api/finance/purchase-orders/[id]/route.ts" },
    );
    expect(badAssignRes.errorCount).toBeGreaterThanOrEqual(1);
    expect(badAssignRes.messages.some((m) => m.ruleId === "no-restricted-syntax" && m.message.includes("PLT-07"))).toBe(true);

    const [goodRes] = await eslint.lintText(
      `import { transition } from "@/lib/kernel";\nexport async function POST() { return transition({} as any); }\n`,
      { filePath: "app/api/v2/docs/[type]/[id]/actions/[action]/route.ts" },
    );
    expect(goodRes.messages.filter((m) => m.ruleId === "no-restricted-syntax")).toHaveLength(0);
  });
});

describe.skipIf(!runDb)("/api/v2/docs HTTP API & legacy kernel routes (PLT-06)", () => {
  let vendorId: mongoose.Types.ObjectId;
  let productId: mongoose.Types.ObjectId;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Customer.init(),
      Product.init(),
      PurchaseOrder.init(),
      Project.init(),
      DocTransitionRecord.init(),
      AiEvent.init(),
    ]);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    activeUser = { id: ALICE_ID, tenantId: TENANT_A, role: "finance", name: "Alice" };
    await Promise.all([
      Customer.deleteMany({}),
      Product.deleteMany({}),
      PurchaseOrder.deleteMany({}),
      Project.deleteMany({}),
      mongoose.connection.collection("doc_audits").deleteMany({}),
      DocTransitionRecord.deleteMany({}),
      AiEvent.deleteMany({}),
    ]);

    const vendor = await Customer.create({
      tenantId: TENANT_A,
      header: { name: "Kernel Vendor", displayName: "Kernel Vendor", is_company: true },
      contact_details: { email: "kv@example.com" },
      createdBy: ALICE_ID,
    } as any);
    const product = await Product.create({
      tenantId: TENANT_A,
      header: { name: "Optical Lens" },
      tab_general_information: { type: "consu", default_code: "LNS-1", list_price: 500, standard_price: 400 },
      createdBy: ALICE_ID,
    } as any);
    vendorId = vendor._id as mongoose.Types.ObjectId;
    productId = product._id as mongoose.Types.ObjectId;
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("drives full v2 lifecycle: create (201), list/get tenant isolation, PATCH STATE_FIELD (400), illegal action (409), SoD (403), idempotent approve (200), timeline", async () => {
    const typeRoute = await import("@/app/api/v2/docs/[type]/route");
    const docRoute = await import("@/app/api/v2/docs/[type]/[id]/route");
    const actionsListRoute = await import("@/app/api/v2/docs/[type]/[id]/actions/route");
    const actionPostRoute = await import("@/app/api/v2/docs/[type]/[id]/actions/[action]/route");
    const timelineRoute = await import("@/app/api/v2/docs/[type]/[id]/timeline/route");

    // 1. Create ignores client-supplied status="posted" and starts at initialState="draft"
    const createRes = await typeRoute.POST(
      req("http://localhost/api/v2/docs/purchase.order", {
        method: "POST",
        body: {
          name: "PO/V2/001",
          partnerId: String(vendorId),
          status: "posted",
          orderLines: [{ productId: String(productId), name: "Optical Lens", productQty: 2, priceUnit: 500 }],
        },
      }),
      { params: Promise.resolve({ type: "purchase.order" }) },
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.doc.status).toBe("draft");
    const poId = String(created.doc._id);

    // 2. Tenant B sees empty list and 404 on single GET
    activeUser = { id: BOB_ID, tenantId: TENANT_B, role: "admin", name: "Other" };
    const listB = await typeRoute.GET(req("http://localhost/api/v2/docs/purchase.order"), {
      params: Promise.resolve({ type: "purchase.order" }),
    });
    expect((await listB.json()).items).toHaveLength(0);

    const getB = await docRoute.GET(req(`http://localhost/api/v2/docs/purchase.order/${poId}`), {
      params: Promise.resolve({ type: "purchase.order", id: poId }),
    });
    expect(getB.status).toBe(404);

    // Back to Alice in Tenant A
    activeUser = { id: ALICE_ID, tenantId: TENANT_A, role: "finance", name: "Alice" };

    // 3. PT-2: PATCH with state/status returns 400 STATE_FIELD
    const badPatch = await docRoute.PATCH(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}`, {
        method: "PATCH",
        body: { name: "PO-MOD", status: "approved" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId }) },
    );
    expect(badPatch.status).toBe(400);
    expect((await badPatch.json()).code).toBe("STATE_FIELD");

    // 4. Allowed PATCH updates field cleanly
    const goodPatch = await docRoute.PATCH(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}`, {
        method: "PATCH",
        body: { name: "PO/V2/001-REV" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId }) },
    );
    expect(goodPatch.status).toBe(200);
    expect((await goodPatch.json()).doc.name).toBe("PO/V2/001-REV");

    // 5. Missing Idempotency-Key -> 400
    const noKeyRes = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/submit`, { method: "POST" }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "submit" }) },
    );
    expect(noKeyRes.status).toBe(400);

    // 6. Illegal approve from draft -> 409
    const illegalApprove = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/approve`, {
        method: "POST",
        headers: { "idempotency-key": "k-bad-approve" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "approve" }) },
    );
    expect(illegalApprove.status).toBe(409);

    // 7. Submit by Alice -> 200
    const submitRes = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/submit`, {
        method: "POST",
        headers: { "idempotency-key": "k-submit" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "submit" }) },
    );
    expect(submitRes.status).toBe(200);
    expect((await submitRes.json()).doc.status).toBe("pending_approval");

    // 8. PT-4: Alice blocked in availableActions & 403 SOD_VIOLATION on approve
    const availAlice = await (
      await actionsListRoute.GET(req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions`), {
        params: Promise.resolve({ type: "purchase.order", id: poId }),
      })
    ).json();
    expect(availAlice.actions.find((a: any) => a.action === "approve")).toMatchObject({
      allowed: false,
      blockedCode: "SOD_VIOLATION",
    });

    const selfApprove = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/approve`, {
        method: "POST",
        headers: { "idempotency-key": "k-self-approve" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "approve" }) },
    );
    expect(selfApprove.status).toBe(403);
    expect((await selfApprove.json()).code).toBe("SOD_VIOLATION");

    // 9. Bob approves + idempotent replay
    activeUser = { id: BOB_ID, tenantId: TENANT_A, role: "admin", name: "Bob" };
    const approveRes = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/approve`, {
        method: "POST",
        headers: { "idempotency-key": "k-bob-approve" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "approve" }) },
    );
    expect(approveRes.status).toBe(200);
    expect((await approveRes.json()).doc.status).toBe("approved");

    const replayRes = await actionPostRoute.POST(
      req(`http://localhost/api/v2/docs/purchase.order/${poId}/actions/approve`, {
        method: "POST",
        headers: { "idempotency-key": "k-bob-approve" },
      }),
      { params: Promise.resolve({ type: "purchase.order", id: poId, action: "approve" }) },
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).deduped).toBe(true);

    // 10. Timeline shows complete audit & event chain
    const timelineJson = await (
      await timelineRoute.GET(req(`http://localhost/api/v2/docs/purchase.order/${poId}/timeline`), {
        params: Promise.resolve({ type: "purchase.order", id: poId }),
      })
    ).json();
    expect(timelineJson.audits.map((a: any) => a.action)).toEqual(["create", "update", "submit", "approve"]);
    expect(timelineJson.events.length).toBeGreaterThanOrEqual(3);
  });

  it("translates legacy PUT /api/projects/[id] and PATCH /api/finance/purchase-orders/[id] through the kernel (409 on illegal transitions + Deprecation headers)", async () => {
    const projectRoute = await import("@/app/api/projects/[id]/route");
    const poRoute = await import("@/app/api/finance/purchase-orders/[id]/route");

    const project = await Project.create({ tenantId: TENANT_A, name: "Kernel Project", status: "planning" } as any);
    const putOk = await projectRoute.PUT(
      req(`http://localhost/api/projects/${project._id}`, {
        method: "PUT",
        body: { name: "Kernel Project Renamed", status: "completed" },
      }),
      { params: Promise.resolve({ id: String(project._id) }) },
    );
    expect(putOk.status).toBe(200);
    expect(putOk.headers.get("Deprecation")).toBe("true");
    expect((await putOk.json()).data.status).toBe("completed");

    // Re-opening a completed project via legacy PUT -> 409 INVALID_TRANSITION
    const putIllegal = await projectRoute.PUT(
      req(`http://localhost/api/projects/${project._id}`, {
        method: "PUT",
        body: { status: "planning" },
      }),
      { params: Promise.resolve({ id: String(project._id) }) },
    );
    expect(putIllegal.status).toBe(409);

    const po = await PurchaseOrder.create({
      tenantId: TENANT_A,
      name: "PO/LEG/001",
      partnerId: vendorId,
      orderLines: [{ productId, name: "Optical Lens", productQty: 1, priceUnit: 500, priceSubtotal: 500 }],
      totals: { amountUntaxed: 500, amountTax: 0, amountTotal: 500 },
      status: "draft",
      createdBy: ALICE_ID,
    } as any);

    const patchIllegal = await poRoute.PATCH(
      req(`http://localhost/api/finance/purchase-orders/${po._id}`, {
        method: "PATCH",
        body: { status: "posted" },
      }),
      { params: Promise.resolve({ id: String(po._id) }) },
    );
    expect(patchIllegal.status).toBe(409);

    const patchSubmit = await poRoute.PATCH(
      req(`http://localhost/api/finance/purchase-orders/${po._id}`, {
        method: "PATCH",
        body: { status: "pending_approval" },
      }),
      { params: Promise.resolve({ id: String(po._id) }) },
    );
    expect(patchSubmit.status).toBe(200);
    expect(patchSubmit.headers.get("Deprecation")).toBe("true");
    expect((await patchSubmit.json()).item.status).toBe("pending_approval");
  });
});

