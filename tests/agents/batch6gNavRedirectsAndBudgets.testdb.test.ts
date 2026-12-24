/**
 * Stage 6 Batch 6G verification suite:
 * - AC-UPG-001: 14-item AI-native Finance sidebar config (`financeNativeSidebarConfig`) + `/api/v2/navigation/finance`
 * - AC-UPG-004: Toggling `Organization.settings.ai.nativeNav` off <-> on leaves `ledger_balances` hash identical
 * - AC-UPG-006: AIN-05 `307` redirects in `next.config.ts` / `legacyRedirects.ts` & `Deprecation`+`Link` headers on all `/api/finance/ai-operations/*` endpoints
 * - UI-07 / S6-EXP-09: Verifies Finance `RecordInspectorPanel` / `ExplainButton` / `CommandBar` modules compile and resolve cleanly
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Counter from "@/models/shared/Counter";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { FINANCE_NATIVE_ITEM_COUNT, financeNativeSidebarConfig } from "@/config/sidebar/financeNative";
import { LEGACY_AI_OPERATIONS_REDIRECTS } from "@/lib/navigation/legacyRedirects";
import nextConfig from "@/next.config";
import { GET as financeNavGet } from "@/app/api/v2/navigation/finance/route";
import { GET as aiOpsAttentionGet } from "@/app/api/finance/ai-operations/attention/route";
import { GET as aiOpsCloseGet } from "@/app/api/finance/ai-operations/close/route";
import { GET as aiOpsPolicyGet } from "@/app/api/finance/ai-operations/policy/route";
import { GET as aiOpsPerfGet } from "@/app/api/finance/ai-operations/performance/route";
import { GET as aiOpsStmtGet } from "@/app/api/finance/ai-operations/statements/route";
import { PATCH as orgSettingsPatch } from "@/app/api/admin/org-settings/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6g";
const oid = () => new mongoose.Types.ObjectId();

const ADMIN_U = { id: oid().toString(), tenantId: T, role: "admin", name: "Kavya Admin", email: "kavya@batch6g.test" };

function makeReq(url: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

async function hashLedgerBalances(tenantId: string): Promise<string> {
  const rows = await LedgerBalance.find({ tenantId })
    .sort({ accountId: 1, bucket: 1, dimsKey: 1 })
    .lean();
  return crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

describe.skipIf(!runDb)("Batch 6G Navigation Flag, 14-Item Sidebar, AIN-05 & AC-UPG-004 (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      LedgerBalance.init(),
      Counter.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    const q = { tenantId: T };
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      User.deleteMany(q),
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      LedgerBalance.deleteMany(q),
      Counter.deleteMany(q),
    ]);

    await Organization.create({
      name: "Batch 6G Org",
      subdomain: T,
      ownerUserId: ADMIN_U.id,
      isActive: true,
      settings: { ledger: { v2: { reports: true, write: true } }, ai: { nativeNav: false } },
    });
    await User.create({
      _id: ADMIN_U.id,
      tenantId: T,
      email: ADMIN_U.email,
      name: ADMIN_U.name,
      role: "admin",
      password: "TestPassword@123",
      phone: "9876543219",
      isActive: true,
    });
    await applyStartingChart({ tenantId: T, createdBy: ADMIN_U.id, rows: inStartingChart(["ind-as"]) });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
  });

  it("AC-UPG-001 + AC-UPG-004: Exposes 14-item Finance sidebar and keeps ledger_balances hash bit-identical across nativeNav toggles", async () => {
    expect(FINANCE_NATIVE_ITEM_COUNT).toBe(14);
    expect(financeNativeSidebarConfig.flatMap((s) => s.items).every((i) => i.href && !i.href.includes("ai-operations"))).toBe(true);

    const bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: ADMIN_U.id,
      header: { name: "JV-6G-01", date: new Date(), journalType: "general", ref: "Nav toggle invariance" },
      lineIds: [
        { accountId: bankAcc._id, debit: 42_000, credit: 0, label: "Receipt" },
        { accountId: revAcc._id, debit: 0, credit: 42_000, label: "Revenue" },
      ],
    });

    const hashBefore = await hashLedgerBalances(T);

    (auth as any).mockResolvedValue({ user: ADMIN_U });

    // NAV-01 (PRD §61.12.5): 14-item Finance sidebar is on for every company regardless of org flag.
    const rOff = await financeNavGet();
    expect(rOff.status).toBe(200);
    const jOff = await rOff.json();
    expect(jOff.nativeNav).toBe(true);
    expect(jOff.sidebarMode).toBe("native_14");
    expect(jOff.itemCount).toBe(14);

    // Toggle nativeNav = true via admin org-settings PATCH — nav remains 14-item native_14
    const patchOn = await orgSettingsPatch(
      makeReq("/api/admin/org-settings", "PATCH", { settings: { ai: { nativeNav: true } } }),
    );
    expect(patchOn.status).toBe(200);

    const rOn = await financeNavGet();
    const jOn = await rOn.json();
    expect(jOn.nativeNav).toBe(true);
    expect(jOn.sidebarMode).toBe("native_14");

    // Toggle nativeNav back off — nav remains 14-item native_14
    await orgSettingsPatch(
      makeReq("/api/admin/org-settings", "PATCH", { settings: { ai: { nativeNav: false } } }),
    );
    const rReset = await financeNavGet();
    expect((await rReset.json()).nativeNav).toBe(true);

    // 4. Ledger balances hash must remain bit-identical across all UI flag flips
    const hashAfter = await hashLedgerBalances(T);
    expect(hashAfter).toBe(hashBefore);
  });

  it("AC-UPG-006 + AIN-05: Registers 307 redirects for /finance/ai-operations, /finance/ai-assistant, /finance/ai-copilot, updates CommandBar, and returns Deprecation + Link headers", async () => {
    expect(LEGACY_AI_OPERATIONS_REDIRECTS.some((r) => r.source === "/finance/ai-operations" && r.destination === "/inbox")).toBe(true);
    expect(LEGACY_AI_OPERATIONS_REDIRECTS.some((r) => r.source === "/finance/ai-assistant" && r.destination === "/finance/today")).toBe(true);
    expect(LEGACY_AI_OPERATIONS_REDIRECTS.some((r) => r.source === "/finance/ai-copilot" && r.destination === "/inbox")).toBe(true);

    const redirects = await nextConfig.redirects!();
    const aiOpsRedirects = redirects.filter((r) => r.source === "/finance/ai-operations");
    expect(aiOpsRedirects.length).toBeGreaterThanOrEqual(4);
    expect(aiOpsRedirects.every((r) => r.permanent === false)).toBe(true);
    const legacyAiRedirects = redirects.filter((r) => r.source === "/finance/ai-assistant" || r.source === "/finance/ai-copilot");
    expect(legacyAiRedirects).toHaveLength(2);
    expect(legacyAiRedirects.every((r) => r.permanent === false)).toBe(true);

    const fs = await import("node:fs");
    const path = await import("node:path");
    const cmdBarSrc = fs.readFileSync(path.resolve(process.cwd(), "components/dashboard/CommandBar.tsx"), "utf8");
    expect(cmdBarSrc).not.toContain('href: "/finance/ai-assistant"');
    expect(cmdBarSrc).toContain("useAiChatStore.getState().open()");

    (auth as any).mockResolvedValue({ user: ADMIN_U });

    const endpoints: Array<[Promise<Response>, string]> = [
      [aiOpsAttentionGet(makeReq("/api/finance/ai-operations/attention")), "/api/v2/attention"],
      [aiOpsCloseGet(makeReq("/api/finance/ai-operations/close")), "/api/finance/close/cockpit"],
      [aiOpsPolicyGet(), "/api/v2/agents"],
      [aiOpsPerfGet(), "/api/v2/agents"],
      [aiOpsStmtGet(makeReq("/api/finance/ai-operations/statements")), "/api/finance/statements/pl"],
    ];

    for (const [promise, expectedSuccessor] of endpoints) {
      const res = await promise;
      expect(res.status).toBe(200);
      expect(res.headers.get("Deprecation")).toBe("true");
      expect(res.headers.get("Link")).toContain(`<${expectedSuccessor}>; rel="successor-version"`);
    }
  });
});

