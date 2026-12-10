/** Open items as at a date (FIFO per account and party): ageing notes, S3-V-006 and the AC-GT-D-04 trace. */
import { describe, expect, it } from "vitest";
import { daysBetween, fifoOpenItems, itemsForEntry, type LedgerMove } from "@/lib/accounting/statements/openItems";

const mv = (day: string, minor: number, partyId: string | null = "v1", accountId = "ap"): LedgerMove => ({ accountId, partyId, journalId: `${day}${minor}`, day, minor, origin: null, sourceId: null });

describe("fifoOpenItems", () => {
  it("settles the oldest items first and keeps the rest open, summing to the balance", () => {
    const open = fifoOpenItems([mv("2026-01-01", -700), mv("2026-02-01", -200), mv("2026-03-01", 650)]);
    expect(open.map((i) => [i.day, i.openMinor])).toEqual([["2026-01-01", -50], ["2026-02-01", -200]]);
  });

  it("drops settled parties and keeps parties and accounts apart", () => {
    const open = fifoOpenItems([mv("2026-01-01", -100), mv("2026-01-02", 100), mv("2026-01-03", 300, "v2"), mv("2026-01-04", -40, null, "ar")]);
    expect(open.map((i) => [i.partyId, i.accountId, i.openMinor])).toEqual([["v2", "ap", 300], [null, "ar", -40]]);
  });

  it("splits a line's entries: normal-side parties on the plain entry, reclassified parties on their own", () => {
    const open = fifoOpenItems([mv("2026-01-01", -100, "v1"), mv("2026-01-02", 300, "v2"), mv("2026-01-03", 5, null)]);
    expect(itemsForEntry(open, { accountId: "ap", classId: "trade_payable" }).map((i) => i.partyId)).toEqual(["v1", null]);
    expect(itemsForEntry(open, { accountId: "ap", classId: "trade_payable", reclass: "BS.A2.d", partyIds: ["v2"] }).map((i) => i.partyId)).toEqual(["v2"]);
    expect(daysBetween("2025-03-31", "2026-03-31")).toBe(365);
  });
});
