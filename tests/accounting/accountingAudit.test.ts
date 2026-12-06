import { describe, expect, it } from "vitest";
import AccountingAuditLog from "@/models/finance/AccountingAuditLog";
import { guardLogLine } from "@/lib/accounting/postingGuardRunner";
import type { GuardResult } from "@/lib/accounting/postingGuard";

const record = () =>
  new AccountingAuditLog({ tenantId: "t1", entityType: "JournalEntry", entityId: "j1", action: "posted", source: "user" });

describe("AccountingAuditLog is append-only", () => {
  it.each([
    ["updateOne", () => AccountingAuditLog.updateOne({ tenantId: "t1" }, { $set: { action: "deleted" } })],
    ["updateMany", () => AccountingAuditLog.updateMany({ tenantId: "t1" }, { $set: { action: "deleted" } })],
    ["findOneAndUpdate", () => AccountingAuditLog.findOneAndUpdate({ tenantId: "t1" }, { $set: { action: "deleted" } })],
    ["replaceOne", () => AccountingAuditLog.replaceOne({ tenantId: "t1" }, {})],
    ["deleteOne", () => AccountingAuditLog.deleteOne({ tenantId: "t1" })],
    ["deleteMany", () => AccountingAuditLog.deleteMany({ tenantId: "t1" })],
    ["findOneAndDelete", () => AccountingAuditLog.findOneAndDelete({ tenantId: "t1" })],
  ])("%s is refused", async (_op, run) => {
    await expect(run()).rejects.toThrow(/append-only/);
  });

  it("refuses re-saving a loaded record", async () => {
    const doc = record();
    doc.isNew = false;
    await expect(doc.save()).rejects.toThrow(/append-only/);
  });

  it("refuses deleting a loaded record", async () => {
    await expect(record().deleteOne()).rejects.toThrow(/append-only/);
  });
});

describe("posting-guard log line", () => {
  it("carries rule ids only, never account names, amounts or acknowledgement text", () => {
    const result: GuardResult = {
      ok: false,
      needsReview: true,
      violations: [{ rule: "H-07", line: 0, accountId: "a1", message: "Ravi Kumar Salary A/c would go below zero by ₹52,000", fix: "Post to Ravi Kumar" } as any],
      flags: [{ rule: "S-02", line: 1, accountId: "a2", message: "Acme Pvt Ltd ₹9,99,999", fix: "x", acknowledged: { reason: "Ravi approved", by: "u2" } } as any],
    };
    const line = guardLogLine("observe", "t1", "manual", result, "JV/2026/0001");
    expect(line).not.toMatch(/Ravi|Acme|52,000|9,99,999/);
    expect(JSON.parse(line)).toMatchObject({ tenantId: "t1", violations: [{ rule: "H-07", accountId: "a1" }], flags: [{ rule: "S-02", acknowledged: true }] });
  });
});
