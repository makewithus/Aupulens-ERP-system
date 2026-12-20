import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import { assertSafeTestMongoUri } from "../setup/mongoSafety";
import { assertScriptTarget } from "@/scripts/safety";

describe("test database guard (tests/setup/mongoSafety.ts)", () => {
  it.each([
    "mongodb://127.0.0.1:27183/aupulens_test_x",
    "mongodb://localhost:27017/aupulens_test_route_accounts",
    "mongodb://127.0.0.1:27129/aupulens_overview_test_1_2",
    "mongodb://127.0.0.1:27183/ns_migration_abc?directConnection=true",
  ])("allows local test database %s", (uri) => expect(() => assertSafeTestMongoUri(uri)).not.toThrow());

  it.each([
    ["Atlas", "mongodb+srv://user:pw@cluster0.example.mongodb.net/aupulens_test_x"],
    ["remote host", "mongodb://10.0.0.5:27017/aupulens_test_x"],
    ["credentials", "mongodb://user:pw@127.0.0.1:27017/aupulens_test_x"],
    ["production-like name", "mongodb://127.0.0.1:27017/aupulens"],
    ["no database name", "mongodb://127.0.0.1:27017"],
    ["unset MONGODB_URI", undefined],
  ])("refuses %s", (_label, uri) => expect(() => assertSafeTestMongoUri(uri)).toThrow(/Refusing database connection/));

  it("is active on mongoose.connect for every test file, before any connection is attempted", () => {
    expect(() => mongoose.connect("mongodb+srv://user:pw@cluster0.example.mongodb.net/production")).toThrow(/QA harness refuses a non-local or non-test database|Refusing database connection/);
    expect(mongoose.connection.readyState).toBe(0);
  });
});

describe("script guard (scripts/safety.ts)", () => {
  const atlas = (db: string) => `mongodb+srv://u:p@cluster0.example.mongodb.net/${db}?retryWrites=true`;
  it("requires --confirm-db matching the target", () => {
    expect(() => assertScriptTarget({ devOnly: false }, { MONGODB_URI: atlas("aupulens") }, [])).toThrow(/--confirm-db=aupulens/);
    expect(() => assertScriptTarget({ devOnly: false }, { MONGODB_URI: atlas("aupulens") }, ["--confirm-db=other"])).toThrow(/--confirm-db=aupulens/);
    expect(assertScriptTarget({ devOnly: false }, { MONGODB_URI: atlas("aupulens") }, ["--confirm-db=aupulens"])).toBe("aupulens");
  });
  it("development-only scripts refuse production markers and non-test databases, even when confirmed", () => {
    expect(() => assertScriptTarget({ devOnly: true }, { MONGODB_URI: atlas("aupulens") }, ["--confirm-db=aupulens"])).toThrow(/not recognisably non-production/);
    expect(() => assertScriptTarget({ devOnly: true }, { MONGODB_URI: atlas("aupulens_test"), NODE_ENV: "production" }, ["--confirm-db=aupulens_test"])).toThrow(/production environment/);
    expect(() => assertScriptTarget({ devOnly: true }, { MONGODB_URI: "mongodb+srv://u:p@cluster0.example.mongodb.net/" }, ["--confirm-db=test"])).toThrow(/name its database explicitly/);
    expect(() => assertScriptTarget({ devOnly: true }, {}, [])).toThrow(/MONGODB_URI is not set/);
    expect(assertScriptTarget({ devOnly: true }, { MONGODB_URI: atlas("aupulens_demo") }, ["--confirm-db=aupulens_demo"])).toBe("aupulens_demo");
  });
  it("accepts the documented local browser-QA database for development-only scripts", () =>
    expect(assertScriptTarget({ devOnly: true }, { MONGODB_URI: "mongodb://localhost:27017/aupulens_browser_qa" }, ["--confirm-db=aupulens_browser_qa"])).toBe("aupulens_browser_qa"));
  it("production migrations against a URI without a database name confirm mongoose's default 'test'", () => {
    expect(() => assertScriptTarget({ devOnly: false }, { MONGODB_URI: "mongodb+srv://u:p@cluster0.example.mongodb.net/?retryWrites=true" }, [])).toThrow(/--confirm-db=test/);
    expect(assertScriptTarget({ devOnly: false }, { MONGODB_URI: "mongodb+srv://u:p@cluster0.example.mongodb.net/?retryWrites=true" }, ["--confirm-db=test"])).toBe("test");
  });
  it("overwrite-capable scripts refuse production unless their own approval flag is passed, and still need --confirm-db", () => {
    const opts = { devOnly: true, productionOverrideFlag: "--approved-production-plan-overwrite" };
    const env = { MONGODB_URI: atlas("aupulens") };
    expect(() => assertScriptTarget(opts, env, ["--confirm-db=aupulens"])).toThrow(/not recognisably non-production/);
    expect(() => assertScriptTarget(opts, env, ["--confirm-db=aupulens", "--approved-production-roles-overwrite"])).toThrow(/not recognisably non-production/); // another script's flag
    expect(() => assertScriptTarget(opts, env, ["--approved-production-plan-overwrite"])).toThrow(/--confirm-db=aupulens/);
    expect(assertScriptTarget(opts, env, ["--confirm-db=aupulens", "--approved-production-plan-overwrite"])).toBe("aupulens");
  });
  it("never puts credentials in its messages", () => {
    try { assertScriptTarget({ devOnly: true }, { MONGODB_URI: atlas("prod") }, []); } catch (e: any) { expect(e.message).not.toMatch(/u:p|mongodb\+srv/); }
  });
});
