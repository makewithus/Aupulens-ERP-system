/**
 * Control monitoring must judge a workspace by its own records. Models are mocked with two workspaces' data, using the
 * filters the controls really send; the database-backed coverage is ai29ControlMonitoring.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const chain = (rows: any[]) => { const c: any = { select: () => c, lean: async () => rows }; return c; };
  const locks = [{ tenantId: "tenant-b", module: "accountant", isLocked: true }];
  const documents = [{ tenantId: "tenant-b", createdRecordId: "shared-source" }];
  return { chain, locks, documents, lockFilter: vi.fn(), docFilter: vi.fn() };
});

vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/finance/PeriodClosing", () => ({ default: { find: () => h.chain([{ _id: "pc1", name: "Oct 2026", fiscalYear: 2026, month: 10 }]) } }));
vi.mock("@/models/finance/TransactionLock", () => ({
  default: { find: (f: any) => { h.lockFilter(f); return h.chain(h.locks.filter((l) => !f.tenantId || l.tenantId === f.tenantId)); } },
}));
vi.mock("@/models/finance/AccountingSettings", () => ({ default: { findOne: () => ({ lean: async () => ({ approvalThreshold: 1, journalApprovalThreshold: 1 }) }) } }));
vi.mock("@/models/ai/ExtractedDocument", () => ({
  default: { findOne: (f: any) => { h.docFilter(f); return { lean: async () => h.documents.find((d) => !f.tenantId || d.tenantId === f.tenantId) ?? null }; } },
}));

import { CONTROL_DEFINITIONS } from "@/lib/aiRuntime/controls/definitions";

const control = (id: string) => CONTROL_DEFINITIONS.find((c) => c.id === id) as any;

beforeEach(() => vi.clearAllMocks());

describe("controls stay inside their workspace", () => {
  it("another workspace's lock doesn't satisfy closed_period_still_postable", async () => {
    const [item] = await control("closed_period_still_postable").population("tenant-a", new Date("2026-01-01"), new Date("2026-12-31"));
    expect(item.tenantId).toBe("tenant-a");
    expect((await control("closed_period_still_postable").test(item)).passed).toBe(false);
    expect(h.lockFilter).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a" }));
  });

  it("the workspace's own lock still satisfies it", async () => {
    const [item] = await control("closed_period_still_postable").population("tenant-b", new Date("2026-01-01"), new Date("2026-12-31"));
    expect((await control("closed_period_still_postable").test(item)).passed).toBe(true);
  });

  it("another workspace's document doesn't satisfy journal_documentation", async () => {
    const item = { id: "j1", tenantId: "tenant-a", name: "JE", amount: 10, sourceIds: ["shared-source"] };
    expect((await control("journal_documentation").test(item)).passed).toBe(false);
    expect(h.docFilter).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a" }));
    expect((await control("journal_documentation").test({ ...item, tenantId: "tenant-b" })).passed).toBe(true);
  });
});
