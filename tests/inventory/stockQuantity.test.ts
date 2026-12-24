/**
 * C-07/C-08: every on-hand reader interprets the Stock ledger the same way, whichever sign convention a writer used.
 * Unit tests for the rule plus a source scan so no on-hand reader goes back to a raw `$sum: "$quantity"`. Mocked: no DB.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import mongoose from "mongoose";
import { effectiveQuantity, productObjectIds, EFFECTIVE_QUANTITY, NOT_RESERVED } from "@/lib/inventory/stockQuantity";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("effectiveQuantity: one reading for every writer's convention (C-07)", () => {
  it("stock moves (signed out) and transfers/manufacturing (positive out) both decrease stock", () => {
    expect(effectiveQuantity({ type: "out", quantity: -5 })).toBe(-5); // stock-moves/[id]
    expect(effectiveQuantity({ type: "out", quantity: 5 })).toBe(-5); // transfers, manufacturing
  });

  it("incoming rows increase stock", () => {
    expect(effectiveQuantity({ type: "in", quantity: 7 })).toBe(7);
  });

  it("manual adjustments keep their sign (count up or down)", () => {
    expect(effectiveQuantity({ type: "adjustment", quantity: -3 })).toBe(-3);
    expect(effectiveQuantity({ type: "adjustment", quantity: 4 })).toBe(4);
    expect(effectiveQuantity({ quantity: 2 })).toBe(2); // legacy rows without a type behave as before
  });

  it("reservations are not stock", () => {
    expect(effectiveQuantity({ type: "out", quantity: 10, isReserved: true })).toBe(0);
  });

  it("a realistic ledger nets correctly: receive 10, ship 4 by transfer, issue 3 to manufacturing, count -1, reserve 2", () => {
    const rows = [
      { type: "in", quantity: 10 },
      { type: "out", quantity: 4 }, // transfer delivery (positive out)
      { type: "out", quantity: 3 }, // manufacturing issue (positive out)
      { type: "adjustment", quantity: -1 },
      { type: "out", quantity: 2, isReserved: true },
    ];
    expect(rows.reduce((s, r) => s + effectiveQuantity(r), 0)).toBe(2);
    // The old raw sum gave 10 + 4 + 3 - 1 + 2 = 18 for the same rows.
    expect(rows.reduce((s, r) => s + r.quantity, 0)).toBe(18);
  });
});

describe("aggregation form matches the JS rule", () => {
  // Evaluate the $switch expression in JS for the same rows, so the two forms can't drift apart.
  const evalExpr = (row: { type?: string; quantity?: number }) => {
    const q = row.quantity ?? 0;
    for (const b of EFFECTIVE_QUANTITY.$switch.branches) {
      if (row.type === b.case.$eq[1]) return "$multiply" in b.then ? -Math.abs(q) : Math.abs(q);
    }
    return q;
  };
  it("agrees on in, out (both signs), adjustment and untyped rows", () => {
    for (const row of [{ type: "in", quantity: 3 }, { type: "out", quantity: 3 }, { type: "out", quantity: -3 }, { type: "adjustment", quantity: -2 }, { quantity: 1 }]) {
      expect(evalExpr(row)).toBe(effectiveQuantity(row));
    }
    expect(NOT_RESERVED).toEqual({ isReserved: { $ne: true } });
  });
});

describe("product ids for aggregate pipelines (C-08)", () => {
  it("casts valid ids to ObjectIds and drops invalid ones instead of throwing", () => {
    const id = new mongoose.Types.ObjectId().toString();
    const out = productObjectIds([id, "not-an-id", ""]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(out[0])).toBe(id);
  });
});

describe("every on-hand reader uses the shared rule (source scan)", () => {
  const READERS = [
    "lib/inventory/stockGuard.ts",
    "lib/inventory/summaryMetrics.ts",
    "app/api/inventory/stock/route.ts",
    "app/api/inventory/operations/transfers/[id]/route.ts",
  ];
  it.each(READERS)("%s sums EFFECTIVE_QUANTITY, never the raw quantity", (file) => {
    const src = read(file);
    expect(src).not.toMatch(/\$sum:\s*"\$quantity"/);
    expect(src).toMatch(/EFFECTIVE_QUANTITY/);
  });

  it("AI inventory detectors use the shared stock rules (F60)", () => {
    const src = read("lib/aiRuntime/inventory/detect.ts");
    expect(src).not.toMatch(/\$sum:\s*"\$quantity"/);
    expect(src).toMatch(/effectiveQuantity\(/);
    expect(src).toMatch(/getOnHandQuantity\(/);
  });

  it("stock/levels is tenant-scoped and uses the shared rule (C-34)", () => {
    const src = read("app/api/inventory/stock/levels/route.ts");
    expect(src).toMatch(/Stock\.find\(\{\s*tenantId,/);
    expect(src).toMatch(/effectiveQuantity\(movement\)/);
  });

  it("the transfer availability check casts product ids (C-08)", () => {
    expect(read("app/api/inventory/operations/transfers/[id]/route.ts")).toMatch(/product: \{ \$in: productObjectIds\(productIds\) \}/);
  });
});
