/**
 * The model words a reply; it must not be the source of a figure, vendor or status. The planner runs with a scripted
 * model and scripted tools, so these fail if a fabricated reply can reach the user.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ callModel: vi.fn(), runReadTool: vi.fn() }));
vi.mock("@/lib/ai/tenantAi", () => ({
  resolveTenantAiSettings: async () => ({ tier: "enterprise", aiSettings: {}, subscriptionBlocked: false }),
  callClaudeForTenant: h.callModel,
}));
vi.mock("@/lib/ai/brain/catalogue", () => ({
  READ_TOOLS: { inventory_summary: { spec: { parameters: { properties: {} } } }, purchase_order_summary: { spec: { parameters: { properties: {} } } }, finance_position: { spec: { parameters: { properties: {} } } }, purchase_lookup: { spec: { parameters: { properties: {} } } } },
  WRITE_TOOLS: {},
  toolSpecsFor: async () => [{ name: "purchase_order_summary" }, { name: "create_purchase_order" }],
  runReadTool: h.runReadTool,
  requireToolAccess: async () => {},
  allowlistArgs: (a: unknown) => a,
}));

import { planRequest } from "@/lib/ai/brain/planner";
import { UNVERIFIED_REPLY, groundedReply, hasUnsourcedFigures, indianMoney } from "@/lib/ai/brain/grounding";

const scope = { tenantId: "t1", userId: "u1", role: "finance" } as any;
const ask = (text: string, history: { role: "user" | "assistant"; content: string }[] = []) => planRequest({ text, history, scope, conversationId: "c1" });
const say = (text: string) => ({ text, toolCalls: [] });
const call = (name: string) => ({ text: "", toolCalls: [{ name, args: {} }] });
const ORDERS = { totalCount: 8, totalValue: 1321600, statuses: [{ status: "approved", count: 4, value: 613600 }, { status: "posted", count: 4, value: 708000 }], vendors: [], unlinkedCount: 8, unlinkedValue: 1321600 };
const FABRICATED = "You have 12 purchase orders worth ₹45,00,000:\n- Pending Approval: 3 from Sharma Steel\n- Draft: 2 from Global Traders";

beforeEach(() => {
  h.callModel.mockReset();
  h.runReadTool.mockReset().mockResolvedValue({ entity: "purchase_order_summary", total: 1, rows: [ORDERS], truncated: false });
});

describe("a model that answers without calling a tool", () => {
  it("is sent back to a tool, and the tool's result replaces the invention", async () => {
    h.callModel.mockResolvedValueOnce(say(FABRICATED)).mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say(FABRICATED));
    const out = await ask("how many purchase orders do we have?");
    expect(h.callModel.mock.calls[0][4].toolChoice).toBeUndefined();
    expect(h.callModel.mock.calls[1][4].toolChoice).toBe("required");
    expect(h.callModel.mock.calls[2][4].toolChoice).toBeUndefined();
    expect(h.runReadTool).toHaveBeenCalledTimes(1);
    expect(out.message).toContain("₹13,21,600");
    expect(out.message).not.toMatch(/Sharma|Global Traders|Pending|Draft|45,00,000/);
  });

  it("a forced lookup can't become a proposed write: a clarifying question stays safe", async () => {
    h.callModel.mockResolvedValueOnce(say("Should I apply 18% GST?")).mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say("Should I apply 18% GST?"));
    await ask("draft a purchase order");
    expect(h.callModel.mock.calls[0][4].tools.map((t: any) => t.name)).toContain("create_purchase_order");
    expect(h.callModel.mock.calls[1][4].tools.map((t: any) => t.name)).toEqual(["purchase_order_summary"]);
  });

  it("is refused if it still won't use a tool", async () => {
    h.callModel.mockResolvedValue(say(FABRICATED));
    expect((await ask("how many purchase orders do we have?")).message).toBe(UNVERIFIED_REPLY);
    expect(h.callModel).toHaveBeenCalledTimes(2);
  });

  it("isn't disturbed for a greeting or a clarifying question", async () => {
    h.callModel.mockResolvedValueOnce(say("Which supplier do you mean?"));
    expect((await ask("show that supplier")).message).toBe("Which supplier do you mean?");
    expect(h.callModel).toHaveBeenCalledTimes(1);
  });

  it("may repeat a figure the user or the conversation already gave", async () => {
    h.callModel.mockResolvedValueOnce(say("Yes, ₹2,69,100 is what you were told earlier."));
    const out = await ask("was that 269100?", [{ role: "assistant", content: "Customers owe ₹2,69,100." }]);
    expect(out.message).toContain("₹2,69,100");
    expect(h.callModel).toHaveBeenCalledTimes(1);
  });
});

describe("a model that called the tool and then embellished", () => {
  const afterTool = async (reply: string) => {
    h.callModel.mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say(reply));
    return (await ask("how many purchase orders do we have?")).message;
  };

  it.each([
    ["an invented vendor", "8 purchase orders, ₹13,21,600, mostly from Sharma Steel."],
    ["an invented status", "8 purchase orders, ₹13,21,600. Pending Approval: 2."],
    ["an invented amount", "8 purchase orders worth ₹99,00,000."],
    ["an invented count", "9 purchase orders worth ₹13,21,600."],
  ])("%s is replaced by the tool's own figures", async (_name, reply) => {
    const out = await afterTool(reply);
    expect(out).toContain("8 purchase orders, total ₹13,21,600");
    expect(out).toMatch(/approved: 4, ₹6,13,600[\s\S]*posted: 4, ₹7,08,000/);
    expect(out).toContain("8 purchase orders (₹13,21,600) have no linked vendor");
  });

  it("keeps a faithful reply in the model's own words", async () => {
    const reply = "You have 8 purchase orders worth ₹13.2 lakh: 4 approved and 4 posted.";
    expect(await afterTool(reply)).toBe(reply);
  });

  it("keeps a faithful Hinglish reply in the user's language, and still checks its figures", async () => {
    const asked = "kitne purchase orders hai aur total kitna hai?";
    const run = async (reply: string) => {
      h.callModel.mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say(reply));
      return (await ask(asked)).message;
    };
    const faithful = "Aapke paas 8 purchase orders hain, total ₹13,21,600.";
    expect(await run(faithful)).toBe(faithful);
    expect(await run("Aapke paas 8 purchase orders hain, total ₹99,00,000.")).toContain("total ₹13,21,600");
  });

  it("a failed tool gives the unavailable reply, not the model's figures", async () => {
    h.runReadTool.mockRejectedValue(new (await import("@/lib/ai/erpQuery")).ErpToolError("X", "unavailable", 503));
    expect(await afterTool(FABRICATED)).toBe(UNVERIFIED_REPLY);
  });

  it("leaves a reply built on record lookups to the model", () => {
    expect(groundedReply("The three rows total ₹300.", [{ tool: "purchase_lookup", result: { rows: [] } }], "q")).toBe("The three rows total ₹300.");
  });
});

describe("B18 with nothing in stock", () => {
  it("states the exact figures whatever the model wrote", async () => {
    h.runReadTool.mockResolvedValue({ rows: [{ productCount: 0, stockValue: 0, lowStockCount: 0, lowStockThreshold: 5, lowestProducts: [] }] });
    h.callModel.mockResolvedValueOnce(call("inventory_summary")).mockResolvedValueOnce(say("No products are recorded. Total stock value: ₹0. Low stock items: None."));
    expect((await ask("how many products, what stock value, any low?")).message).toBe("Products: 0\nStock value: ₹0\nLow-stock products: 0\nStock health: can't be assessed, because no inventory products are recorded.");
  });

  it("keeps the model's wording when products exist", async () => {
    h.runReadTool.mockResolvedValue({ rows: [{ productCount: 2, stockValue: 130, lowStockCount: 1, lowStockThreshold: 5, lowestProducts: [] }] });
    h.callModel.mockResolvedValueOnce(call("inventory_summary")).mockResolvedValueOnce(say("2 products worth ₹130, 1 low."));
    expect((await ask("what is our stock?")).message).toBe("2 products worth ₹130, 1 low.");
  });
});

describe("rupee formatting", () => {
  it.each([
    ["₹112,200,000 pipeline", "₹11,22,00,000 pipeline"],
    ["₹ 269100 owed", "₹2,69,100 owed"],
    ["₹2,69,100 stays", "₹2,69,100 stays"],
    ["₹130, 1 low keeps the comma", "₹130, 1 low keeps the comma"],
    ["₹112,200,000, then more", "₹11,22,00,000, then more"],
    ["₹1,250.50 keeps paise", "₹1,250.5 keeps paise"],
    ["₹11.22 Cr keeps its scale", "₹11.22 Cr keeps its scale"],
    ["₹13.2 lakh keeps its scale", "₹13.2 lakh keeps its scale"],
    ["no rupees, 112,200,000 units", "no rupees, 112,200,000 units"],
  ])("%s", (from, to) => expect(indianMoney(from)).toBe(to));

  it("reaches the user through the planner", async () => {
    h.callModel.mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say("8 purchase orders worth ₹1,321,600."));
    expect((await ask("how many purchase orders?")).message).toBe("8 purchase orders worth ₹13,21,600.");
  });
});

describe("figure matching", () => {
  it("understands Indian scales and rounding", () => {
    expect(hasUnsourcedFigures("₹11.22 Cr", ["112200000"])).toBe(false);
    expect(hasUnsourcedFigures("11.22 crore", ["₹11,22,00,000"])).toBe(false);
    expect(hasUnsourcedFigures("₹5 lakh", ["500000"])).toBe(false);
    expect(hasUnsourcedFigures("₹5 lakh", ["400000"])).toBe(true);
  });
  it("ignores small numbers in prose", () => expect(hasUnsourcedFigures("Pick 1 of the 2 options", [])).toBe(false));
});
