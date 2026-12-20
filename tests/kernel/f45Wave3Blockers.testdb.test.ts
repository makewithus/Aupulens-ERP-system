import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Dimension from "@/models/finance/Dimension";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import Employee from "@/models/hr/Employee";
import Payslip from "@/models/hr/Payslip";
import Project from "@/models/shared/Project";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import ProjectMilestone from "@/models/projects/ProjectMilestone";
import ProjectSnapshot from "@/models/projects/ProjectSnapshot";
import ProjectTask from "@/models/projects/ProjectTask";
import Timesheet from "@/models/projects/Timesheet";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import CustomsEntry from "@/models/logistics/CustomsEntry";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ItemMaster from "@/models/shared/ItemMaster";
import AiEvent from "@/models/ai/AiEvent";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { createDocument, transition } from "@/lib/kernel";
import { runProjectRevenueRecognition, closeProjectAccounting } from "@/lib/projects/projectsKernel";
import { getConnectConnector } from "@/lib/connect/connectors";
import { FIXTURE_CTX } from "@/lib/connect/harness";
import { POST as docsPost } from "@/app/api/v2/docs/[type]/route";
import { PATCH as docsPatch } from "@/app/api/v2/docs/[type]/[id]/route";
import { POST as docsAction } from "@/app/api/v2/docs/[type]/[id]/actions/[action]/route";
import { GET as getShipments, POST as postShipment } from "@/app/api/v2/logistics/shipments/route";
import { POST as postCustoms } from "@/app/api/v2/logistics/customs/route";
import { POST as postCustomsAssess } from "@/app/api/v2/logistics/customs/[id]/assess/route";
import { POST as postFreightBill } from "@/app/api/v2/logistics/freight-bill/route";
import { GET as getPortfolio } from "@/app/api/v2/projects/portfolio/route";
import { POST as postTimesheet } from "@/app/api/v2/projects/timesheets/route";
import { POST as approveTimesheet } from "@/app/api/v2/projects/timesheets/[id]/approve/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("F45 Wave 3 + 7N S1 regressions (S1-1..S1-6)", () => {
  const T = "tenant-f45-on";
  const TOff = "tenant-f45-off";
  const adminId = new mongoose.Types.ObjectId().toString();
  const empUserId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      Dimension.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      Employee.init(),
      Payslip.init(),
      Project.init(),
      Party.init(),
      PartyRole.init(),
      ProjectMilestone.init(),
      ProjectSnapshot.init(),
      ProjectTask.init(),
      Timesheet.init(),
      LogisticsShipment.init(),
      CustomsEntry.init(),
      Location.init(),
      StockLedgerMove.init(),
      StockQuant.init(),
      ValuationLayer.init(),
      InventoryTransfer.init(),
      ItemMaster.init(),
      AiEvent.init(),
    ]);
    await Organization.create([
      {
        name: "F45 Enabled Co",
        subdomain: T,
        ownerUserId: adminId,
        settings: {
          ledger: { v2: { reports: true }, guardMode: "enforce" },
          modules: { logistics: { enabled: true } },
          kernel: { inventory: { enabled: true }, logistics: { enabled: true }, projects: { enabled: true } },
        },
      },
      {
        name: "F45 Disabled Co",
        subdomain: TOff,
        ownerUserId: adminId,
        settings: {
          modules: { logistics: { enabled: false } },
          kernel: { logistics: { enabled: false }, projects: { enabled: false } },
        },
      },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: inStartingChart(["trading", "manufacturing"]) });
    await ensureDefaultPostingRules(null);
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("S1-1 & S1-2: module flags block logistics/projects routes and generic /api/v2/docs blocks roles/tampering/state-only posts", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: TOff, role: "admin" } } as any);
    expect((await getShipments(new NextRequest("http://localhost/api/v2/logistics/shipments"))).status).toBe(403);
    expect((await postCustoms(new NextRequest("http://localhost/api/v2/logistics/customs", { method: "POST", body: JSON.stringify({ customsOffice: "JNPT" }) }))).status).toBe(403);
    expect((await getPortfolio(new NextRequest("http://localhost/api/v2/projects/portfolio"))).status).toBe(403);
    expect((await docsPost(new NextRequest("http://localhost/api/v2/docs/logistics.customs_entry", { method: "POST", body: JSON.stringify({ customsOffice: "JNPT" }) }), { params: Promise.resolve({ type: "logistics.customs_entry" }) })).status).toBe(403);
    expect((await docsPost(new NextRequest("http://localhost/api/v2/docs/projects.project", { method: "POST", body: JSON.stringify({ name: "Off" }) }), { params: Promise.resolve({ type: "projects.project" }) })).status).toBe(403);

    // On enabled tenant: sales role cannot transition customs; eacCostMinor cannot be patched; assess/pay blocked via generic /actions
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const { doc: prj } = await createDocument({ tenantId: T, docType: "projects.project", data: { name: "F45 Prj", contractValueMinor: 50_000_000, budgetCostMinor: 30_000_000, eacCostMinor: 30_000_000 }, actor: { kind: "user", id: adminId, role: "admin" } });
    const patchEac = await docsPatch(
      new NextRequest(`http://localhost/api/v2/docs/projects.project/${prj._id}`, { method: "PATCH", body: JSON.stringify({ eacCostMinor: 1 }) }),
      { params: Promise.resolve({ type: "projects.project", id: String(prj._id) }) },
    );
    expect(patchEac.status).toBe(422);
    expect((await Project.findById(prj._id).lean<any>()).eacCostMinor).toBe(30_000_000);

    const entry = await CustomsEntry.create({ tenantId: T, entryNumber: "BOE-F45-1", customsOffice: "JNPT", bcdMinor: 100000, swsMinor: 10000, igstMinor: 19800, state: "assessed" });
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "sales" } } as any);
    const salesPay = await docsAction(
      new NextRequest(`http://localhost/api/v2/docs/logistics.customs_entry/${entry._id}/actions/pay`, { method: "POST", headers: { "idempotency-key": "k-sales-pay" } }),
      { params: Promise.resolve({ type: "logistics.customs_entry", id: String(entry._id), action: "pay" }) },
    );
    expect(salesPay.status).toBe(403);

    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "accountant" } } as any);
    const genericPay = await docsAction(
      new NextRequest(`http://localhost/api/v2/docs/logistics.customs_entry/${entry._id}/actions/pay`, { method: "POST", headers: { "idempotency-key": "k-acc-pay" } }),
      { params: Promise.resolve({ type: "logistics.customs_entry", id: String(entry._id), action: "pay" }) },
    );
    expect(genericPay.status).toBe(422);
    expect((await CustomsEntry.findById(entry._id).lean<any>()).state).toBe("assessed");
  }, 60_000);

  it("S1-3: landed cost refuses customs without open stock layers and outbound freight with inventory_landed", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const orphanEntry = await CustomsEntry.create({ tenantId: T, entryNumber: "BOE-ORPHAN", customsOffice: "JNPT", bcdMinor: 1500000, swsMinor: 150000, igstMinor: 297000, state: "draft" });
    const assRes = await postCustomsAssess(
      new NextRequest(`http://localhost/api/v2/logistics/customs/${orphanEntry._id}/assess`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: String(orphanEntry._id) }) },
    );
    expect(assRes.status).toBe(422);
    expect((await assRes.json()).error).toBe("NO_OPEN_STOCK_LAYERS");

    const shpRes = await postShipment(
      new NextRequest("http://localhost/api/v2/logistics/shipments", {
        method: "POST",
        body: JSON.stringify({ shipmentNumber: "SHP-OUT-F45", direction: "outbound", origin: "BOM", destination: "DEL" }),
      }),
    );
    const { shipment } = await shpRes.json();
    const fbRes = await postFreightBill(
      new NextRequest("http://localhost/api/v2/logistics/freight-bill", {
        method: "POST",
        body: JSON.stringify({ shipmentId: String(shipment._id), freightMinor: 500000, expenseScope: "inventory_landed" }),
      }),
    );
    expect(fbRes.status).toBe(422);
    expect((await fbRes.json()).error).toBe("INVALID_EXPENSE_SCOPE");
  }, 60_000);

  it("S1-4 & S1-5: onerous provision unwinds cleanly (no double-counting) and timesheets block draft/self/client rate/missing rate", async () => {
    const actor = { kind: "user" as const, id: adminId, role: "admin" };
    const { party: customer } = await upsertPartyWithRole({ tenantId: T, legalName: "F45 Onerous Client", role: "customer", actorUserId: adminId, enrichFromGsp: false, createProposalOnFuzzy: false });
    const { doc: prj } = await createDocument({
      tenantId: T,
      docType: "projects.project",
      data: { name: "GT-PRJ-2 Unwind", projectCode: "PRJ-ONR-1", customerPartyId: customer._id, contractValueMinor: 50_000_000, budgetCostMinor: 45_000_000, eacCostMinor: 54_000_000, recognitionMethod: "cost_to_cost", status: "active", costToDateMinor: 27_000_000 },
      actor,
    });
    // At 50% cost (₹2.7L / ₹5.4L), earned = ₹2.5L, loss in P&L = ₹20k, provision = ₹20k
    const r1 = await runProjectRevenueRecognition({ tenantId: T, projectId: String(prj._id), periodKey: "2026-11", asOf: "2026-11-30", actor });
    expect(r1.project.onerousProvisionMinor).toBe(2_000_000);

    // At 100% cost (₹5.4L / ₹5.4L), earned = ₹5.0L, loss in P&L = ₹40k, provision MUST unwind to ₹0
    await Project.updateOne({ _id: prj._id }, { $set: { costToDateMinor: 54_000_000 } });
    const r2 = await runProjectRevenueRecognition({ tenantId: T, projectId: String(prj._id), periodKey: "2026-12", asOf: "2026-12-31", actor });
    expect(r2.project.onerousProvisionMinor).toBe(0);
    expect(r2.snapshot.onerousLossDeltaMinor).toBe(-2_000_000);

    await closeProjectAccounting({ tenantId: T, projectId: String(prj._id), asOf: "2026-12-31", actor });
    const provLines = await JournalLine.find({ tenantId: T, "dimensions.projectId": "PRJ-ONR-1" }).lean<any[]>();
    const provAcc: any = await Account.findOne({ tenantId: T, accountClass: "provision", isActive: { $ne: false } }).lean();
    expect(provAcc).toBeTruthy();
    const provBal = provLines.filter((l) => String(l.accountId) === String(provAcc._id)).reduce((s, l) => s + Number(l.credit || 0) - Number(l.debit || 0), 0);
    expect(provBal).toBe(0);

    // S1-5: missing compensation rejects (no ₹1,000/hr fallback); client hourlyRateMinor ignored; draft & self-approve blocked
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const noPayEmp = await Employee.create({ tenantId: T, employeeCode: "F45-NOPAY", firstName: "No", lastName: "Pay", email: "nopay@f45.test", phone: "9000000001", dateOfJoining: new Date("2026-01-01"), lifecycleStatus: "active" } as any);
    const noRateRes = await postTimesheet(
      new NextRequest("http://localhost/api/v2/projects/timesheets", {
        method: "POST",
        body: JSON.stringify({ employeeId: String(noPayEmp._id), projectId: String(prj._id), weekStart: "2026-12-07", hourlyRateMinor: 50000, entries: [{ workDate: "2026-12-07", hours: 8 }] }),
      }),
    );
    expect(noRateRes.status).toBe(422);
    expect((await noRateRes.json()).error).toBe("EMPLOYEE_COST_RATE_MISSING");

    const paidEmp = await Employee.create({ tenantId: T, employeeCode: "F45-PAID", userId: empUserId, firstName: "Self", lastName: "Emp", email: "self@f45.test", phone: "9000000002", dateOfJoining: new Date("2026-01-01"), lifecycleStatus: "active", salary: { basic: 88000 } } as any);
    const draftRes = await postTimesheet(
      new NextRequest("http://localhost/api/v2/projects/timesheets", {
        method: "POST",
        body: JSON.stringify({ employeeId: String(paidEmp._id), projectId: String(prj._id), weekStart: "2026-12-07", hourlyRateMinor: 999999, submit: false, entries: [{ workDate: "2026-12-07", hours: 8 }] }),
      }),
    );
    expect(draftRes.status).toBe(201);
    const tsDoc = (await draftRes.json()).timesheet;
    expect(tsDoc.costRateMinor).toBe(50_000); // 88,000 / (22 * 8) = ₹500/hr, ignoring client 999999

    const draftAppRes = await approveTimesheet(
      new NextRequest(`http://localhost/api/v2/projects/timesheets/${tsDoc._id}/approve`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: String(tsDoc._id) }) },
    );
    expect(draftAppRes.status).toBe(409);

    await transition({ tenantId: T, docType: "projects.timesheet", docId: String(tsDoc._id), action: "submit", actor, idempotencyKey: "f45-ts-sub" });
    vi.mocked(auth).mockResolvedValue({ user: { id: empUserId, tenantId: T, role: "manager" } } as any);
    const selfAppRes = await approveTimesheet(
      new NextRequest(`http://localhost/api/v2/projects/timesheets/${tsDoc._id}/approve`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: String(tsDoc._id) }) },
    );
    expect(selfAppRes.status).toBe(403);
    expect((await selfAppRes.json()).error).toBe("SOD_VIOLATION");
  }, 60_000);

  it("S1-6: IndiaMART preserves contact fields, Gmail strips payload matchedPartyId, and prod live polling throws NOT_WIRED", async () => {
    const im = getConnectConnector("indiamart")!;
    const [leadEv] = im.normalize(
      { objectType: "lead", objectId: "123", eventId: "im:123", eventType: "lead.received", occurredAt: "2026-12-10T10:00:00Z", data: { SENDER_NAME: "Priya", SENDER_EMAIL: "Priya@Co.in", SENDER_MOBILE: "+919876500000" } },
      FIXTURE_CTX,
    );
    expect(leadEv.fields.senderName).toBe("Priya");
    expect(leadEv.fields.senderEmail).toBe("priya@co.in");
    expect(leadEv.fields.senderPhone).toBe("+919876500000");

    const gm = getConnectConnector("gmail")!;
    const [gmEv] = gm.normalize(
      { objectType: "message", objectId: "m1", eventId: "gmail:m1", eventType: "email.received", occurredAt: "2026-12-10T10:00:00Z", data: { matchedPartyId: "spoofed-party" } },
      FIXTURE_CTX,
    );
    expect(gmEv.fields.matchedPartyId).toBeNull();

    await expect(
      gm.list!({ tenantId: "t1", entityId: "t1", connectionId: "c1", credentials: { refreshToken: "rt_real" } }, "messages"),
    ).rejects.toThrow(/NOT_WIRED/);
    await expect(
      im.list!({ tenantId: "t1", entityId: "t1", connectionId: "c1", credentials: { crmKey: "k_real" } }, "leads"),
    ).rejects.toThrow(/NOT_WIRED/);
    await expect(
      getConnectConnector("outlook")!.list!({ tenantId: "t1", entityId: "t1", connectionId: "c1", credentials: { clientSecret: "s_real" } }, "messages"),
    ).rejects.toThrow(/NOT_WIRED/);
  });
});

