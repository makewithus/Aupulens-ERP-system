/**
 * C-42: inventory alerts "Restock" used to wait, toast "Purchase Order Generated PO-<year>-<random>" and hide the
 * alert, although nothing was created. The button must not claim a purchase order or invent its number.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const page = readFileSync("app/inventory/alerts/page.tsx", "utf8");
const handler = page.slice(page.indexOf("const handleRestock"), page.indexOf("};", page.indexOf("const handleRestock")));

describe("inventory alerts Restock (C-42)", () => {
  it("doesn't claim a purchase order or invent its number", () => {
    expect(page).not.toMatch(/Purchase Order Generated|Created order/);
    expect(handler).not.toMatch(/Math\.random|PO-\$\{/);
  });

  it("doesn't hide the alert as if it were resolved, and says no order was created", () => {
    expect(handler).not.toMatch(/setAlerts/);
    expect(handler).toMatch(/No purchase order was created/);
  });
});
