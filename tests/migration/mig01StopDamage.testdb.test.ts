import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const pendingAfter: Array<() => Promise<void>> = [];
let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => currentSession),
}));
vi.mock("next-auth", () => ({
  default: () => ({ auth: (handler: any) => handler }),
}));
vi.mock("@/auth.config", () => ({ authConfig: {} }));
vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (callback: () => Promise<void> | void) => {
      pendingAfter.push(async () => {
        await callback();
      });
    },
  };
});

import dbConnect from "@/lib/db";
import MigrationBatch from "@/models/admin/MigrationBatch";
import MigrationJob from "@/models/admin/MigrationJob";
import MigrationRecord from "@/models/admin/MigrationRecord";
import MigrationIdentityMap from "@/models/admin/MigrationIdentityMap";
import Customer from "@/models/sales/Customer";
import Account from "@/models/finance/Account";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import JournalEntry from "@/models/finance/JournalEntry";
import { MIGRATION_ENTITY, MIGRATION_JOB_STATUS } from "@/lib/migration/constants";
import {
  executeImport,
  MigrationRollbackRefusedError,
  rollbackImport,
} from "@/lib/migration/importer";
import { validateRows } from "@/lib/migration/validation";
import { fastFixMigrationRecord } from "@/lib/migration/aiFix";
import { MIGRATION_WORKER_SECRET_HEADER } from "@/lib/migration/workerAuth";
import { POST as mapBatch } from "@/app/api/migration/batches/[id]/mapping/route";
import { POST as startBatch } from "@/app/api/migration/batches/[id]/start/route";
import { POST as runWorker } from "@/app/api/migration/batches/[id]/worker/route";
import { POST as previewJob } from "@/app/api/migration/jobs/[id]/preview/route";
import { POST as executeJob } from "@/app/api/migration/jobs/[id]/execute/route";
import { POST as rollbackJob } from "@/app/api/migration/jobs/[id]/rollback/route";
import middleware from "@/middleware";

const callMiddleware = (req: NextRequest) => middleware(req as never, {} as never) as Promise<Response>;
const TENANT = "tenant-mig01-test";
const USER_ID = new mongoose.Types.ObjectId();
const WORKER_SECRET = "test-mig01-worker-secret-32bytes";

async function cleanup() {
  await Promise.all([
    MigrationBatch.deleteMany({ tenantId: TENANT }),
    MigrationJob.deleteMany({ tenantId: TENANT }),
    MigrationRecord.deleteMany({ tenantId: TENANT }),
    MigrationIdentityMap.deleteMany({ tenantId: TENANT }),
    Customer.deleteMany({ tenantId: TENANT }),
    Account.deleteMany({ tenantId: TENANT }),
    (SalesInvoice as any).deleteMany({ tenantId: TENANT }),
    JournalEntry.deleteMany({ tenantId: TENANT }),
  ]);
}

async function drainAfterQueue(maxHops = 80) {
  let hops = 0;
  while (pendingAfter.length > 0) {
    hops += 1;
    if (hops > maxHops) throw new Error(`Exceeded max queued worker hops (${maxHops})`);
    const task = pendingAfter.shift()!;
    await task();
  }
  return hops;
}

describe("MIG-01: stop data damage in v1", () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeAll(async () => {
    await dbConnect();
  });

  beforeEach(async () => {
    pendingAfter.length = 0;
    currentSession = { user: { id: String(USER_ID), role: "admin", tenantId: TENANT } };
    process.env.CRON_SECRET = WORKER_SECRET;
    await cleanup();
  });

  afterEach(async () => {
    pendingAfter.length = 0;
    vi.unstubAllGlobals();
    await cleanup();
  });

  afterAll(() => {
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
  });

  it("AC-MIG-01a: chains a 5,000-row batch across /batches/:id/worker without a browser session and enforces secret + RBAC in middleware", async () => {
    const rowCount = 5_000;
    const batch = await MigrationBatch.create({
      tenantId: TENANT,
      sourceSystem: "csv",
      status: "mapping",
      createdBy: USER_ID,
      totalFiles: 1,
      totalRecords: rowCount,
      totalModules: 1,
    });
    const mapping = { sourceId: "source_id", name: "name" };
    const rows = Array.from({ length: rowCount }, (_, i) => ({
      source_id: `C-${String(i + 1).padStart(4, "0")}`,
      name: `Customer ${i + 1}`,
    }));
    const job = await MigrationJob.create({
      tenantId: TENANT,
      batchId: batch._id,
      name: "customers-5000.csv",
      sourceSystem: "csv",
      entityType: MIGRATION_ENTITY.CUSTOMER,
      status: MIGRATION_JOB_STATUS.CREATED,
      fileName: "customers-5000.csv",
      columns: ["source_id", "name"],
      totalRows: rowCount,
      mapping: {},
      importedRefs: [],
      createdBy: USER_ID,
    });
    await MigrationRecord.insertMany(
      rows.map((sourceData) => ({
        tenantId: TENANT,
        batchId: batch._id,
        jobId: job._id,
        entityType: MIGRATION_ENTITY.CUSTOMER,
        sourceData,
        status: "pending",
      })),
    );

    const workerPath = `/api/migration/batches/${batch._id}/worker`;
    // Security checks on middleware: no secret -> 401; wrong secret -> 401; unset CRON_SECRET -> 401; non-admin with secret -> 403.
    const noSecretReq = new NextRequest(`http://localhost${workerPath}`, { method: "POST" });
    expect((await callMiddleware(noSecretReq)).status).toBe(401);

    const badSecretReq = new NextRequest(`http://localhost${workerPath}`, {
      method: "POST",
      headers: { [MIGRATION_WORKER_SECRET_HEADER]: "wrong-secret" },
    });
    expect((await callMiddleware(badSecretReq)).status).toBe(401);

    const savedSecret = process.env.CRON_SECRET;
    delete process.env.CRON_SECRET;
    const unsetSecretReq = new NextRequest(`http://localhost${workerPath}`, {
      method: "POST",
      headers: { [MIGRATION_WORKER_SECRET_HEADER]: WORKER_SECRET },
    });
    expect((await callMiddleware(unsetSecretReq)).status).toBe(401);
    process.env.CRON_SECRET = savedSecret;

    const financeReq: any = new NextRequest(`http://localhost${workerPath}`, {
      method: "POST",
      headers: { [MIGRATION_WORKER_SECRET_HEADER]: WORKER_SECRET },
    });
    financeReq.auth = { user: { id: "u-fin", role: "finance", tenantId: TENANT } };
    expect((await callMiddleware(financeReq)).status).toBe(403);

    let chainFetchCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/internal/org-tier")) {
        return new Response("{}", { status: 500 });
      }
      chainFetchCalls += 1;
      const req = new NextRequest(url, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body as string | undefined,
      });
      const mwRes = await callMiddleware(req);
      expect(mwRes.status, `middleware blocked worker hop #${chainFetchCalls}`).not.toBe(401);
      expect(mwRes.status).not.toBe(403);
      return runWorker(req, { params: Promise.resolve({ id: String(batch._id) }) });
    }));

    // Step 1: submit mapping -> close browser -> validation finishes via chained secret hops.
    const mapReq = new NextRequest(`http://localhost/api/migration/batches/${batch._id}/mapping`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobMappings: [{ jobId: String(job._id), mapping }] }),
    });
    const mapRes = await mapBatch(mapReq, { params: Promise.resolve({ id: String(batch._id) }) });
    expect(mapRes.status).toBe(200);

    currentSession = null; // Browser closed immediately after initiating validation.
    const validationHops = await drainAfterQueue(80);
    expect(validationHops).toBeGreaterThanOrEqual(10);
    expect((await MigrationBatch.findById(batch._id).lean())?.status).toBe("preview");
    expect(await MigrationRecord.countDocuments({ batchId: batch._id, status: "valid" })).toBe(rowCount);

    // Step 2: start migration -> close browser -> all 5,000 rows import via chained secret hops.
    currentSession = { user: { id: String(USER_ID), role: "admin", tenantId: TENANT } };
    const startReq = new NextRequest(`http://localhost/api/migration/batches/${batch._id}/start`, { method: "POST" });
    const startRes = await startBatch(startReq, { params: Promise.resolve({ id: String(batch._id) }) });
    expect(startRes.status).toBe(200);

    currentSession = null; // Browser closed immediately after starting migration.
    const importHops = await drainAfterQueue(40);
    expect(importHops).toBeGreaterThanOrEqual(10);
    expect(chainFetchCalls).toBeGreaterThanOrEqual(20);

    const finished = await MigrationBatch.findById(batch._id).lean();
    expect(finished?.status).toBe("verified");
    expect(await Customer.countDocuments({ tenantId: TENANT })).toBe(rowCount);
    expect(await MigrationRecord.countDocuments({ batchId: batch._id, status: "migrated" })).toBe(rowCount);
  }, 120_000);

  it("AC-MIG-01b: stores 13 Apr 2025 for 13/04/2025 under DD/MM/YYYY across validation, aiFix and import, and rejects undeclared date formats", async () => {
    const customer = await Customer.create({
      tenantId: TENANT,
      createdBy: USER_ID,
      header: { name: "Acme", displayName: "Acme" },
    });
    const batch = await MigrationBatch.create({
      tenantId: TENANT,
      sourceSystem: "csv",
      status: "mapping",
      createdBy: USER_ID,
      totalFiles: 1,
      totalRecords: 1,
      totalModules: 1,
    });
    const invMapping = {
      sourceId: "id",
      number: "number",
      customerName: "customer",
      invoiceDate: "date",
      totalAmount: "total",
    };
    const rows = [{ id: "INV-D1", number: "INV-D1", customer: "Acme", date: "13/04/2025", total: "1,18,000.00" }];
    const job = await MigrationJob.create({
      tenantId: TENANT,
      batchId: batch._id,
      name: "invoices.csv",
      sourceSystem: "csv",
      entityType: MIGRATION_ENTITY.SALES_INVOICE,
      status: MIGRATION_JOB_STATUS.MAPPED,
      fileName: "invoices.csv",
      columns: ["id", "number", "customer", "date", "total"],
      totalRows: 1,
      mapping: invMapping,
      importedRefs: [],
      createdBy: USER_ID,
    });

    // Reject undeclared dateFormat everywhere: validation, mapping route, preview route, execute route, start route, executeImport.
    const noFmtValidation = validateRows(MIGRATION_ENTITY.SALES_INVOICE, rows, invMapping);
    expect(noFmtValidation.errorCount).toBeGreaterThan(0);

    const badMapReq = new NextRequest(`http://localhost/api/migration/batches/${batch._id}/mapping`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobMappings: [{ jobId: String(job._id), mapping: invMapping }] }),
    });
    expect((await mapBatch(badMapReq, { params: Promise.resolve({ id: String(batch._id) }) })).status).toBe(400);

    job.rows = rows;
    await job.save();
    expect((await previewJob(new NextRequest(`http://localhost/api/migration/jobs/${job._id}/preview`, { method: "POST" }), { params: Promise.resolve({ id: String(job._id) }) })).status).toBe(422);
    expect((await executeJob(new NextRequest(`http://localhost/api/migration/jobs/${job._id}/execute`, { method: "POST" }), { params: Promise.resolve({ id: String(job._id) }) })).status).toBe(422);
    expect(await (SalesInvoice as any).countDocuments({ tenantId: TENANT })).toBe(0);

    const noFmtImport = await executeImport(
      MIGRATION_ENTITY.SALES_INVOICE,
      rows,
      invMapping,
      { tenantId: TENANT, userId: String(USER_ID), resolveRef: async () => customer._id },
    );
    expect(noFmtImport).toMatchObject({ created: 0, failed: 1 });

    // Declare DD/MM/YYYY -> 13/04/2025 validates and stores exactly 2025-04-13T00:00:00.000Z.
    job.dateFormat = "DD/MM/YYYY";
    await job.save();
    const okValidation = validateRows(MIGRATION_ENTITY.SALES_INVOICE, rows, invMapping, "DD/MM/YYYY");
    expect(okValidation.errorCount).toBe(0);

    const okImport = await executeImport(
      MIGRATION_ENTITY.SALES_INVOICE,
      rows,
      invMapping,
      { tenantId: TENANT, userId: String(USER_ID), dateFormat: "DD/MM/YYYY", resolveRef: async () => customer._id },
    );
    expect(okImport).toMatchObject({ created: 1, failed: 0 });
    const inv = await SalesInvoice.findOne({ tenantId: TENANT, number: "INV-D1" }).lean();
    expect(inv?.invoiceDate?.toISOString()).toBe("2025-04-13T00:00:00.000Z");

    // 04/01/2025 follows the declared format consistently without swapping or guessing.
    const dmy = await executeImport(
      MIGRATION_ENTITY.SALES_INVOICE,
      [{ id: "INV-D2", number: "INV-D2", customer: "Acme", date: "04/01/2025", total: "100" }],
      invMapping,
      { tenantId: TENANT, userId: String(USER_ID), dateFormat: "DD/MM/YYYY", resolveRef: async () => customer._id },
    );
    expect(dmy.created).toBe(1);
    expect((await SalesInvoice.findOne({ tenantId: TENANT, number: "INV-D2" }).lean())?.invoiceDate?.toISOString()).toBe("2025-01-04T00:00:00.000Z");

    const mdy = await executeImport(
      MIGRATION_ENTITY.SALES_INVOICE,
      [{ id: "INV-D3", number: "INV-D3", customer: "Acme", date: "04/01/2025", total: "100" }],
      invMapping,
      { tenantId: TENANT, userId: String(USER_ID), dateFormat: "MM/DD/YYYY", resolveRef: async () => customer._id },
    );
    expect(mdy.created).toBe(1);
    expect((await SalesInvoice.findOne({ tenantId: TENANT, number: "INV-D3" }).lean())?.invoiceDate?.toISOString()).toBe("2025-04-01T00:00:00.000Z");

    // fastFixMigrationRecord must never rewrite impossible dates via new Date() or day clamping.
    batch.dateFormat = "DD/MM/YYYY";
    batch.status = "preview";
    await batch.save();
    const badRec = await MigrationRecord.create({
      tenantId: TENANT,
      batchId: batch._id,
      jobId: job._id,
      entityType: MIGRATION_ENTITY.SALES_INVOICE,
      sourceData: { id: "INV-BAD", number: "INV-BAD", customer: "Acme", date: "31/02/2025", total: "100" },
      status: "invalid",
      errors: [{ field: "invoiceDate", message: "is not a valid DD/MM/YYYY calendar date" }],
    });
    const fixRes = await fastFixMigrationRecord(String(batch._id), TENANT, String(badRec._id));
    expect(fixRes.fixed).toBe(false);
    expect((await MigrationRecord.findById(badRec._id).lean())?.sourceData?.date).toBe("31/02/2025");
  });

  it("AC-MIG-01c: refuses rollback before deleting anything when a batch has posted journals, while allowing draft-only rollback", async () => {
    const batch = await MigrationBatch.create({
      tenantId: TENANT,
      sourceSystem: "csv",
      dateFormat: "YYYY-MM-DD",
      status: "verified",
      createdBy: USER_ID,
    });
    const account = await Account.create({
      tenantId: TENANT,
      accountName: "Migration Test Bank",
      accountCode: "1099",
      code: "1099",
      name: "Migration Test Bank",
      accountClass: "other_expense",
      account_type: "expense",
      internal_group: "expense",
    });
    const customer = await Customer.create({
      tenantId: TENANT,
      createdBy: USER_ID,
      header: { name: "Rollback Guard Customer", displayName: "Rollback Guard Customer" },
    });
    const draftJournal = await JournalEntry.create({
      tenantId: TENANT,
      createdBy: USER_ID,
      header: { name: "JE-DRAFT-1", date: new Date("2026-03-31T00:00:00.000Z"), journalType: "general" },
      lineIds: [
        { accountId: account._id, label: "Dr", debit: 100, credit: 0 },
        { accountId: account._id, label: "Cr", debit: 0, credit: 100 },
      ],
      totals: { currencyId: "INR", amountUntaxed: 0, amountTax: 0, amountTotal: 100 },
      status: "draft",
    });
    const postedJournal = await JournalEntry.create({
      tenantId: TENANT,
      createdBy: USER_ID,
      header: { name: "JE-POSTED-1", date: new Date("2026-03-31T00:00:00.000Z"), journalType: "general" },
      lineIds: [
        { accountId: account._id, label: "Dr", debit: 200, credit: 0 },
        { accountId: account._id, label: "Cr", debit: 0, credit: 200 },
      ],
      totals: { currencyId: "INR", amountUntaxed: 0, amountTax: 0, amountTotal: 200 },
      status: "posted",
    });

    const customerJob = await MigrationJob.create({
      tenantId: TENANT,
      batchId: batch._id,
      name: "customers.csv",
      sourceSystem: "csv",
      entityType: MIGRATION_ENTITY.CUSTOMER,
      status: MIGRATION_JOB_STATUS.IMPORTED,
      fileName: "customers.csv",
      importedRefs: [{ model: "Customer", id: customer._id }],
      createdBy: USER_ID,
    });
    const journalJob = await MigrationJob.create({
      tenantId: TENANT,
      batchId: batch._id,
      name: "journals.csv",
      sourceSystem: "csv",
      dateFormat: "YYYY-MM-DD",
      entityType: MIGRATION_ENTITY.JOURNAL_ENTRY,
      status: MIGRATION_JOB_STATUS.IMPORTED,
      fileName: "journals.csv",
      importedRefs: [
        { model: "JournalEntry", id: draftJournal._id },
        { model: "JournalEntry", id: postedJournal._id },
      ],
      createdBy: USER_ID,
    });

    // Direct batch refs rollback must fail before deleting either Customer or draftJournal.
    await expect(
      rollbackImport(
        [
          { model: "Customer", id: customer._id },
          { model: "JournalEntry", id: draftJournal._id },
          { model: "JournalEntry", id: postedJournal._id },
        ],
        TENANT,
      ),
    ).rejects.toThrow(MigrationRollbackRefusedError);

    expect(await Customer.countDocuments({ _id: customer._id })).toBe(1);
    expect(await JournalEntry.countDocuments({ tenantId: TENANT })).toBe(2);

    // HTTP rollback on the journal job is refused (409), and sibling job in the same batch is also refused (409).
    const resJournal = await rollbackJob(
      new NextRequest(`http://localhost/api/migration/jobs/${journalJob._id}/rollback`, { method: "POST" }),
      { params: Promise.resolve({ id: String(journalJob._id) }) },
    );
    expect(resJournal.status).toBe(409);

    const resCustomer = await rollbackJob(
      new NextRequest(`http://localhost/api/migration/jobs/${customerJob._id}/rollback`, { method: "POST" }),
      { params: Promise.resolve({ id: String(customerJob._id) }) },
    );
    expect(resCustomer.status).toBe(409);
    expect(await Customer.countDocuments({ _id: customer._id })).toBe(1);
    expect((await MigrationJob.findById(journalJob._id).lean())?.status).toBe(MIGRATION_JOB_STATUS.IMPORTED);

    // Standalone draft-only journal job rolls back cleanly when no posted journals exist.
    const draftOnlyJob = await MigrationJob.create({
      tenantId: TENANT,
      name: "draft-journals.csv",
      sourceSystem: "csv",
      dateFormat: "YYYY-MM-DD",
      entityType: MIGRATION_ENTITY.JOURNAL_ENTRY,
      status: MIGRATION_JOB_STATUS.IMPORTED,
      fileName: "draft-journals.csv",
      importedRefs: [{ model: "JournalEntry", id: draftJournal._id }],
      createdBy: USER_ID,
    });
    const resDraft = await rollbackJob(
      new NextRequest(`http://localhost/api/migration/jobs/${draftOnlyJob._id}/rollback`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftOnlyJob._id) }) },
    );
    expect(resDraft.status).toBe(200);
    expect(await JournalEntry.countDocuments({ _id: draftJournal._id })).toBe(0);
    expect(await JournalEntry.countDocuments({ _id: postedJournal._id })).toBe(1);
  });
});

