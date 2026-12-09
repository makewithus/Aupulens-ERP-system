/**
 * COA-10 (PRD §67.6, CT-11; owner 2026-12-09: redirect only, old code kept). Redirects point at screens that exist while
 * the old pages stay in the tree; Finance lands on Today; Accounts is a sidebar page, so ⌘K reaches it in one step.
 * Today (DB, disposable local replica set): counts approvals, review flags, drafts and Suspense balances for this
 * tenant only, and refuses without a session.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createJournalEntry, createPostedJournalEntry } from "@/lib/accounting/posting";
import { LEGACY_FINANCE_REDIRECTS, FINANCE_LANDING } from "@/lib/navigation/legacyRedirects";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { GET as todayGET } from "@/app/api/finance/today/route";

const ROOT = path.resolve(__dirname, "../..");
const page = (route: string) => path.join(ROOT, "app", ...route.split("/").filter(Boolean), "page.tsx");

describe("COA-10 navigation", () => {
  it("redirects every old page to a screen that exists, and keeps the old page code", () => {
    for (const r of LEGACY_FINANCE_REDIRECTS) {
      expect(fs.existsSync(page(r.source)), r.source).toBe(true);
      const dest = r.destination.replace("/statements/pl", "/statements/[type]").replace("/statements/bs", "/statements/[type]").replace("/statements/tb", "/statements/[type]");
      expect(fs.existsSync(page(dest)), r.destination).toBe(true);
    }
    expect(fs.readFileSync(path.join(ROOT, "next.config.ts"), "utf8")).toMatch(/LEGACY_FINANCE_REDIRECTS/);
  });
  it("Finance lands on Today; Today and Accounts are sidebar pages (⌘K lists sidebar pages)", () => {
    expect(FINANCE_LANDING).toBe("/finance/today");
    expect(fs.existsSync(page(FINANCE_LANDING))).toBe(true);
    expect(fs.readFileSync(path.join(ROOT, "components/dashboard/DashboardHeader.tsx"), "utf8")).toMatch(/landingHref: FINANCE_LANDING/);
    const hrefs = financeSidebarConfig.flatMap((s) => s.items.map((i) => i.href));
    expect(hrefs).toEqual(expect.arrayContaining(["/finance/today", "/finance/accounting/accounts"]));
  });
});

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-coa10-today";
const TX = "t-coa10-other";
const USER = new mongoose.Types.ObjectId().toString();

describe.skipIf(!run)("COA-10 Today (DB)", () => {
  let code: Record<string, string> = {};
  beforeAll(async () => {
    await connectDB();
    const q = { tenantId: { $in: [T, TX] } };
    await Promise.all([Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), Organization.deleteMany({ subdomain: { $in: [T, TX] } })]);
    for (const t of [T, TX]) {
      await Organization.create({ name: t, subdomain: t, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } });
      await applyStartingChart({ tenantId: t, createdBy: USER, rows: inStartingChart(["ind-as"]) });
    }
    code = Object.fromEntries((await Account.find({ tenantId: T }).lean<any[]>()).map((a) => [a.code, String(a._id)]));
    const line = (dr: string, cr: string, amt: number) => [{ accountId: code[dr], label: "x", debit: amt, credit: 0 }, { accountId: code[cr], label: "x", debit: 0, credit: amt }];
    const date = new Date("2026-06-10T12:00:00+05:30");
    // Suspense 250 posted; one adjustment awaiting approval; one plain draft.
    await createPostedJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", header: { date, journalType: "general", ref: "Park" }, lineIds: line("999910", "110110", 250) });
    await createJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", approvalRequired: true, status: "draft", header: { date, journalType: "general", ref: "Adjustment: count" }, lineIds: line("610520", "110110", 10), createdBy: USER });
    await createJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", status: "draft", header: { date, journalType: "general", ref: "Draft" }, lineIds: line("610520", "110110", 5), createdBy: USER });
    await JournalEntry.collection.updateOne({ tenantId: T, "header.ref": "Draft" }, { $set: { ruleFlags: [{ rule: "S-01", message: "check" }] } });
  }, 120_000);
  afterAll(async () => {
    const q = { tenantId: { $in: [T, TX] } };
    await Promise.all([Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), Organization.deleteMany({ subdomain: { $in: [T, TX] } })]);
    await mongoose.disconnect();
  });

  it("lists approvals, review flags, drafts and balances to clear for the session tenant only", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance", name: "U", email: "u@example.test" } } as any);
    const body = await (await todayGET()).json();
    expect(body).toMatchObject({ approvals: { count: 1 }, reviewCount: 1, draftCount: 2 });
    expect(body.approvals.items[0]).toMatchObject({ ref: "Adjustment: count", amountMinor: 1000 });
    expect(body.toClear).toEqual([expect.objectContaining({ code: "999910", closingMinor: 25_000 })]);

    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TX, role: "finance" } } as any);
    expect(await (await todayGET()).json()).toMatchObject({ approvals: { count: 0 }, reviewCount: 0, draftCount: 0, toClear: [] });

    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await todayGET()).status).toBe(401);
  });
});
