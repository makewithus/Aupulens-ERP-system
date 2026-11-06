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
import { UNVERIFIED_REPLY, hasUnsourcedFigures, indianMoney, lookupReplyGrounded } from "@/lib/ai/brain/grounding";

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

});

describe("lookup turns", () => {
  const PO = { entity: "purchase_order", total: 2, truncated: false, rows: [{ id: "a", number: "PO/2026/0001", total: 100000, supplierId: "x" }, { id: "b", number: "PO/2026/0002", total: 250000 }] };
  const ON_LOOKUP = () => h.runReadTool.mockResolvedValue(PO);
  const answer = async (...replies: string[]) => {
    h.callModel.mockResolvedValueOnce(call("purchase_lookup"));
    for (const r of replies) h.callModel.mockResolvedValueOnce(say(r));
    return (await ask("show purchase orders")).message;
  };

  it("accepts amounts and numbers the results show, and a column total", async () => {
    ON_LOOKUP();
    const reply = "PO/2026/0001 is ₹1,00,000 and PO/2026/0002 is ₹2.5 lakh, together ₹3,50,000.";
    expect(await answer(reply)).toBe(reply);
    expect(h.callModel).toHaveBeenCalledTimes(2);
  });

  it("accepts an average of what a sum covered", () => {
    expect(lookupReplyGrounded("The average invoice is ₹1,400.", [{ tool: "sales_lookup", result: { entity: "invoice", total: 5, rows: [], sum: 7000 } }], ["q"])).toBe(true);
  });

  it("never lets ledger or Finance invoice figures be combined, even beside a lookup", () => {
    const work = [
      { tool: "finance_position", result: { entity: "finance_position", total: 1, rows: [{ id: "f", receivables: 500000, payables: 200000, financeInvoiceReceivables: 70000, ledgerReceivables: 480000, ledgerPayables: 190000 }] } },
      { tool: "sales_lookup", result: { entity: "vendor_bill", total: 2, rows: [], sum: 350 } },
    ];
    expect(lookupReplyGrounded("Total receivables ₹5,70,000.", work, ["q"])).toBe(false);
    expect(lookupReplyGrounded("Combined ₹9,80,000.", work, ["q"])).toBe(false);
    expect(lookupReplyGrounded("Finance invoices are ₹70,000 and the ledger shows ₹4,80,000.", work, ["q"])).toBe(true);
    expect(lookupReplyGrounded("Receivables minus payables is ₹3,00,000.", work, ["q"])).toBe(true);
  });

  it("accepts the difference of two headline figures, as a cross-module answer needs", async () => {
    h.runReadTool.mockResolvedValueOnce({ entity: "invoice", total: 1, truncated: false, rows: [], sum: 900000 }).mockResolvedValueOnce({ entity: "vendor_bill", total: 1, truncated: false, rows: [], sum: 250000 });
    h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "purchase_lookup", args: { a: 1 } }, { name: "purchase_lookup", args: { a: 2 } }] }).mockResolvedValueOnce(say("Net of bills that leaves ₹6,50,000."));
    expect((await ask("how much after bills?")).message).toBe("Net of bills that leaves ₹6,50,000.");
  });

  it("asks once for a rewrite when an amount isn't in the results, and uses a faithful rewrite", async () => {
    ON_LOOKUP();
    expect(await answer("Your largest order is ₹9,99,000.", "Your largest order is ₹2,50,000.")).toBe("Your largest order is ₹2,50,000.");
    expect(h.callModel).toHaveBeenCalledTimes(3);
    expect(h.callModel.mock.calls[2][3]).toContain("isn't in these results");
  });

  it("shows the records themselves when the rewrite is wrong too", async () => {
    ON_LOOKUP();
    const reply = await answer("Your largest order is ₹9,99,000.", "Your largest order is ₹8,88,000.");
    expect(reply).not.toContain("9,99,000");
    expect(reply).not.toContain("8,88,000");
    expect(reply).toContain("PO/2026/0002");
    expect(reply).toContain("total: 250000");
    expect(reply).not.toContain("supplierId");
    expect(h.callModel).toHaveBeenCalledTimes(3);
  });

  it("catches an invented record number", async () => {
    ON_LOOKUP();
    expect(await answer("The latest is PO/2026/0099.", "The latest is PO/2026/0002.")).toBe("The latest is PO/2026/0002.");
  });

  it("doesn't take a month label for a record number", () => {
    expect(lookupReplyGrounded("Most were raised in NOV-2026 and FY-2026.", [{ tool: "purchase_lookup", result: PO }], [])).toBe(true);
  });

  it("allows a figure the user gave, or an earlier turn stated, in a follow-up", () => {
    expect(lookupReplyGrounded("Against your ₹5,00,000 budget.", [{ tool: "purchase_lookup", result: PO }], ["budget 500000"])).toBe(true);
  });

  it("refuses a figure only a generated summary supplied", async () => {
    ON_LOOKUP();
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("That was ₹7,77,000.")).mockResolvedValueOnce(say("That was ₹7,77,000."));
    const reply = (await ask("what was it?", [{ role: "assistant", content: "Verified summary of earlier turns in this conversation (source: saved conversation summary):\nTotal was 777000" }])).message;
    expect(reply).not.toContain("7,77,000");
  });

  it("doesn't check a turn with no lookups", () => {
    expect(lookupReplyGrounded("₹5", [], [])).toBe(true);
  });
});

describe("planner keeps what it found", () => {
  const SECOND = (i = 1) => h.callModel.mock.calls[i][3] as string;

  it("keeps every row and the truncated flag when line details overflow", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `id${i}`, number: `PO-${i}`, total: 100, lines: ["x".repeat(800)] }));
    h.runReadTool.mockResolvedValue({ entity: "purchase_order", total: 25, rows, truncated: true });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("Done."));
    await ask("list POs");
    for (const r of rows) expect(SECOND()).toContain(r.number);
    expect(SECOND()).toContain('"truncated":true');
    expect(SECOND()).toContain('"total":25');
    expect(SECOND()).toContain("line details removed");
    expect(SECOND()).not.toContain("xxxx");
  });

  it("says when whole rows had to go", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `id${i}`, number: `PO-${i}`, memo: "y".repeat(700) }));
    h.runReadTool.mockResolvedValue({ entity: "purchase_order", total: 10, rows, truncated: false });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("Done."));
    await ask("list POs");
    expect(SECOND()).toMatch(/\d of the 10 rows/);
    expect(SECOND().length).toBeLessThan(5000);
  });

  it("keeps a result's own note when it has to trim", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `id${i}`, number: `PO-${i}`, lines: ["x".repeat(800)] }));
    h.runReadTool.mockResolvedValue({ entity: "purchase_order", total: 10, rows, truncated: false, note: '"Acme" matched 2 different records; this result combines them.' });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("Done."));
    await ask("list POs");
    expect(SECOND()).toContain("this result combines them");
    expect(SECOND()).toContain("line details removed");
  });

  it("keeps the first lines of one large record instead of wiping them all", async () => {
    const components = Array.from({ length: 60 }, (_, i) => ({ name: `Part-${i}`, note: "z".repeat(100) }));
    h.runReadTool.mockResolvedValue({ entity: "bom_details", total: 1, rows: [{ id: "bom", totalComponentsCount: 60, components }], truncated: false });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("Done."));
    await ask("what goes into it?");
    expect(SECOND()).toContain("Part-0");
    expect(SECOND()).toContain("Part-19");
    expect(SECOND()).toContain("line lists cut to the first 20");
    expect(SECOND()).toContain('"totalComponentsCount":60');
  });

  it("leaves a small result exactly as it was", async () => {
    const result = { entity: "purchase_order", total: 1, rows: [{ id: "a", number: "PO-1" }], truncated: false };
    h.runReadTool.mockResolvedValue(result);
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("Done."));
    await ask("list POs");
    expect(SECOND()).toContain(JSON.stringify(result));
  });

  it("survives one failed read: the rest is answered and the raw error stays out of the prompt", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    h.runReadTool.mockRejectedValueOnce(new Error("mongodb://secret-uri")).mockResolvedValueOnce({ entity: "purchase_order", total: 1, rows: [{ id: "a", total: 100 }], truncated: false });
    h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "purchase_lookup", args: { a: 1 } }, { name: "purchase_lookup", args: { a: 2 } }] }).mockResolvedValueOnce(say("One order of ₹100. Bills are unavailable."));
    expect((await ask("orders and bills?")).message).toBe("One order of ₹100. Bills are unavailable.");
    expect(SECOND()).toContain("unavailable right now");
    expect(SECOND()).not.toContain("secret-uri");
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret-uri");
    error.mockRestore();
  });

  it("still offers tools on the last round while a plan is being built, so no step is lost", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    (WRITE_TOOLS as any).create_purchase_order = { action: "x", spec: { parameters: { properties: {} } } };
    for (let n = 0; n < 5; n++) h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "create_purchase_order", args: { n } }] });
    h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "create_purchase_order", args: { n: 5 } }] });
    await ask("six orders").catch(() => {}); // buildPlan needs the real catalogue: only what the model was offered matters here
    delete (WRITE_TOOLS as any).create_purchase_order;
    expect(h.callModel).toHaveBeenCalledTimes(6);
    expect(h.callModel.mock.calls[5][4].tools).toBeDefined();
  });

  it("answers from what it gathered on the last round instead of losing it", async () => {
    h.runReadTool.mockImplementation(async (_n: string, a: { n: number }) => ({ entity: "purchase_order", total: 1, rows: [{ id: `${a.n}`, total: 100 }], truncated: false }));
    for (let n = 0; n < 5; n++) h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "purchase_lookup", args: { n } }] });
    h.callModel.mockResolvedValueOnce(say("Five orders of ₹100 each."));
    expect((await ask("all of them")).message).toBe("Five orders of ₹100 each.");
    expect(h.callModel).toHaveBeenCalledTimes(6);
    expect(h.callModel.mock.calls[4][4].tools).toBeDefined();
    expect(h.callModel.mock.calls[5][4].tools).toBeUndefined();
  });
});

describe("money position questions", () => {
  const POSITION = (over = {}) => ({ entity: "finance_position", total: 1, truncated: false, rows: [{ id: "finance_position", cash: null, receivables: 500000, receivableInvoices: 5, overdueReceivables: 100000, overdueInvoices: 1, financeInvoiceReceivables: 70000, financeInvoices: 1, ledgerReceivables: null, payables: 200000, payableBills: 2, ledgerPayables: null, asOf: "2026-11-06", ...over }] });
  const net = async (reply: string, position = POSITION()) => {
    h.runReadTool.mockResolvedValue(position);
    h.callModel.mockResolvedValueOnce(call("finance_position")).mockResolvedValueOnce(say(reply));
    return (await ask("what is receivables minus payables?")).message;
  };

  it("keeps receivables minus payables when it is right", async () => {
    const reply = "Receivables are ₹5,00,000 and payables ₹2,00,000. Net position: ₹3,00,000.";
    expect(await net(reply)).toBe(reply);
  });

  it("keeps a negative net", async () => {
    const reply = "Payables exceed receivables: the difference is -₹1,00,000.";
    expect(await net(reply, POSITION({ receivables: 150000, payables: 250000 }))).toBe(reply);
  });

  it("still replaces a wrong net with the tool's own figures", async () => {
    const message = await net("Net position: ₹3,50,000.");
    expect(message).toContain("Customers owe ₹5,00,000");
    expect(message).not.toContain("3,50,000");
  });

  it("doesn't allow a net when payables have no data", async () => {
    const message = await net("Net position: ₹3,50,000.", POSITION({ payables: null }));
    expect(message).toContain("no vendor bills on record");
    expect(message).not.toContain("3,50,000");
  });

  it("doesn't allow Finance invoices to be added to receivables", async () => {
    expect(await net("Total receivables: ₹5,70,000.")).not.toContain("5,70,000");
  });
});

describe("a read that failed", () => {
  const silence = () => vi.spyOn(console, "error").mockImplementation(() => {});

  it("is still mentioned when the reply falls back to the other tool's figures", async () => {
    const error = silence();
    h.runReadTool.mockResolvedValueOnce({ entity: "purchase_order_summary", total: 1, rows: [ORDERS], truncated: false }).mockRejectedValueOnce(new Error("boom"));
    h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "purchase_order_summary", args: {} }, { name: "finance_position", args: {} }] }).mockResolvedValueOnce(say("Sharma Steel has 99 orders."));
    const { message } = await ask("orders and cash?");
    expect(message).toContain("8 purchase orders");
    expect(message).toMatch(/couldn't read finance position/);
    error.mockRestore();
  });

  it("is mentioned when the stored records are shown instead of the model's wording", async () => {
    const error = silence();
    h.runReadTool.mockResolvedValueOnce({ entity: "purchase_order", total: 1, rows: [{ id: "a", number: "PO-1", total: 100 }], truncated: false }).mockRejectedValueOnce(new Error("boom"));
    h.callModel.mockResolvedValueOnce({ text: "", toolCalls: [{ name: "purchase_lookup", args: { a: 1 } }, { name: "finance_position", args: {} }] }).mockResolvedValueOnce(say("₹999 in total.")).mockResolvedValueOnce(say("₹888 in total."));
    const { message } = await ask("orders and bills?");
    expect(message).toContain("PO-1");
    expect(message).toMatch(/couldn't read finance position/);
    error.mockRestore();
  });

  it("isn't reported once a retry of the same tool worked", async () => {
    const error = silence();
    h.runReadTool.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ entity: "purchase_order_summary", total: 1, rows: [ORDERS], truncated: false });
    h.callModel.mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(call("purchase_order_summary")).mockResolvedValueOnce(say("Sharma Steel has 99 orders."));
    expect((await ask("orders?")).message).not.toContain("couldn't read");
    error.mockRestore();
  });
});

describe("a result that must say what it covers", () => {
  const COVERS = "This counts approved and posted expenses only; draft, rejected and cancelled expenses are left out.";
  const spending = async (...replies: string[]) => {
    h.runReadTool.mockResolvedValue({ entity: "expense", total: 2, rows: [], truncated: false, sum: 18500, disclosure: COVERS });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup"));
    for (const r of replies) h.callModel.mockResolvedValueOnce(say(r));
    return (await ask("what did we spend this month?")).message;
  };

  it("adds it when the model leaves it out", async () => expect(await spending("We spent ₹18,500.")).toBe(`We spent ₹18,500.\n\n${COVERS}`));

  it("doesn't repeat it when the model already said it", async () => expect(await spending(`We spent ₹18,500. ${COVERS}`)).toBe(`We spent ₹18,500. ${COVERS}`));

  it("is kept when the stored records replace the model's wording", async () => expect(await spending("We spent ₹99,999.", "We spent ₹88,888.")).toContain(COVERS));

  it("adds nothing to a result without one", async () => {
    h.runReadTool.mockResolvedValue({ entity: "purchase_order", total: 1, rows: [], truncated: false, sum: 100 });
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("One order of ₹100."));
    expect((await ask("orders?")).message).toBe("One order of ₹100.");
  });
});

describe("stored records shown as the fallback", () => {
  const fallback = async (result: object) => {
    h.runReadTool.mockResolvedValue(result);
    h.callModel.mockResolvedValueOnce(call("purchase_lookup")).mockResolvedValueOnce(say("₹999 in total.")).mockResolvedValueOnce(say("₹888 in total."));
    return (await ask("total for Acme?")).message;
  };

  it("keeps the note that same-named records were combined", async () => {
    expect(await fallback({ entity: "purchase_order", total: 2, rows: [], truncated: false, sum: 500, note: '"Acme" matched 2 different records (Acme Ltd, Acme Inc); this result combines them.' })).toContain("this result combines them");
  });

  it("doesn't show no records as a ₹0 total", async () => {
    expect(await fallback({ entity: "purchase_order", total: 0, rows: [], truncated: false, sum: 0 })).not.toContain("₹0");
  });
});

describe("conversation memory", () => {
  const sent = () => h.callModel.mock.calls[0][4].history as { content: string }[];
  const turns = (n: number, size = 20) => Array.from({ length: n }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `turn${i} `.padEnd(size, ".") }));

  it("keeps a whole ordinary conversation, past the old 8 turns", async () => {
    h.callModel.mockResolvedValueOnce(say("Sure."));
    await ask("and that customer?", turns(30));
    expect(sent()).toHaveLength(30);
    expect(sent()[0].content).toContain("turn0");
  });

  it("keeps an older turn that matches the question when a long chat is cut down", async () => {
    h.callModel.mockResolvedValueOnce(say("Sure."));
    const long = turns(60, 500);
    long[20].content = "We were discussing Zenfield Traders and their credit terms";
    await ask("what about Zenfield?", long);
    const text = sent().map((t) => t.content).join("\n");
    expect(text).toContain("Zenfield Traders");
    expect(text).toContain("turn59");
    expect(text.length).toBeLessThan(13000);
  });

  it("gives the model the saved summary but not the cross-chat memory block", async () => {
    h.callModel.mockResolvedValueOnce(say("Sure."));
    await ask("continue", [{ role: "user", content: "APP-SUPPLIED HISTORICAL CONTEXT other chats" }, { role: "assistant", content: `Verified summary of earlier turns: ${"s".repeat(9000)}` }, ...turns(2)]);
    expect(sent()[0].content).toMatch(/^Verified summary/);
    expect(sent()[0].content.length).toBe(4000);
    expect(sent().some((t) => t.content.startsWith("APP-SUPPLIED"))).toBe(false);
  });

  it("tells the model how to treat follow-ups and questions across modules", async () => {
    h.callModel.mockResolvedValueOnce(say("Sure."));
    await ask("and that customer?");
    const { systemPrompt } = h.callModel.mock.calls[0][4];
    expect(systemPrompt).toContain("FOLLOW-UPS");
    expect(systemPrompt).toContain("ACROSS MODULES");
  });
});

describe("B18 with nothing in stock", () => {
  it("says inventory items exist when there are no product records, and keeps the product figures as they were", async () => {
    h.runReadTool.mockResolvedValue({ rows: [{ productCount: 0, inventoryItemCount: 20, stockValue: 0, lowStockCount: 0, lowStockThreshold: 5, lowestProducts: [] }] });
    h.callModel.mockResolvedValueOnce(call("inventory_summary")).mockResolvedValueOnce(say("You have no inventory."));
    const { message } = await ask("what is our current inventory position?");
    expect(message).toContain("Products: 0\nInventory items: 20\nStock value: ₹0\nLow-stock products: 0");
    expect(message).toContain("no product records exist");
    expect(message).toMatch(/Inventory items are kept as a separate list/);
    expect(message).not.toContain("no inventory products are recorded");
  });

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
    ["₹-107,500 net", "-₹1,07,500 net"],
    ["₹ -107,500 net", "-₹1,07,500 net"],
    ["₹−107,500 with a true minus", "-₹1,07,500 with a true minus"],
    ["₹-1,07,500 grouped already", "-₹1,07,500 grouped already"],
    ["-₹1,07,500 stays", "-₹1,07,500 stays"],
    ["₹-1,250.50 keeps paise", "-₹1,250.5 keeps paise"],
    ["₹-11.22 Cr keeps its scale", "-₹11.22 Cr keeps its scale"],
    ["₹100-₹200 is a range", "₹100-₹200 is a range"],
    ["₹5,000 - ₹2,000 is a sum", "₹5,000 - ₹2,000 is a sum"],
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
