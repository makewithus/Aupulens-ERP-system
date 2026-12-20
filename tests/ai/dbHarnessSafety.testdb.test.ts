/**
 * Proves the harness itself before any database result is trusted: only local test databases are reachable, and the
 * real tenant ownership guard is the code running, in suites that mock @/lib/db as well.
 */
import { describe, it, expect, vi } from "vitest";
import mongoose from "mongoose";
import { assertSafeTestMongoUri } from "../setup/mongoSafety";
import { ownershipViolation, TenantOwnershipError } from "@/lib/db/tenantOwnershipGuard";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("disposable database harness", () => {
  it.each([
    ["Atlas", "mongodb+srv://user:pw@cluster0.mongodb.net/aupulens"],
    ["a remote host", "mongodb://db.example.com:27017/aupulens_test_x"],
    ["credentials", "mongodb://user:pw@127.0.0.1:27017/aupulens_test_x"],
    ["a non-test database name", "mongodb://127.0.0.1:27017/aupulens"],
    ["a production-looking name", "mongodb://localhost:27017/production"],
    ["an unset URI", undefined],
  ])("refuses %s", (_name, uri) => {
    expect(() => assertSafeTestMongoUri(uri)).toThrow(/Refusing database connection/);
  });

  it("accepts a local test database", () => {
    expect(() => assertSafeTestMongoUri("mongodb://127.0.0.1:27183/aupulens_test_x")).not.toThrow();
  });

  it("mongoose.connect itself refuses a remote URI, before any network call", async () => {
    const attempt = (async () => mongoose.connect("mongodb+srv://user:pw@cluster0.mongodb.net/prod"))();
    await expect(attempt).rejects.toThrow(/refus/i);
    expect(mongoose.connection.readyState).toBe(0);
  });

  it("the process's database URI is the disposable local one", () => {
    const port = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
    expect(process.env.MONGODB_URI).toMatch(new RegExp(`^mongodb://127\\.0\\.0\\.1:${port}/aupulens_test_`));
  });

  it("the real guard is installed: wrapped functions, not mocks", () => {
    const { Query, Model, Document } = mongoose as any;
    expect((mongoose as any)[Symbol.for("aupulens.tenantOwnershipGuard")]).toBe(true);
    expect(Query.prototype.exec.name).toBe("guardedExec");
    expect(Model.bulkWrite.name).toBe("guardedBulkWrite");
    expect(Model.prototype.save.name).toBe("guardedSave");
    expect(Document.prototype.updateOne.name).toBe("guardedDocumentUpdateOne");
    expect(vi.isMockFunction(ownershipViolation)).toBe(false);
    expect(vi.isMockFunction(Query.prototype.exec)).toBe(false);
    expect(new TenantOwnershipError("X", "y")).toBeInstanceOf(Error);
  });
});
