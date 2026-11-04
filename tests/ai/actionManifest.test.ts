import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db", () => ({ default: async () => {} }));
import { COMMAND_ACTIONS, COMMAND_ACTION_TYPES, AI_REFUSED_ACTIONS, chatActionManifest, isCommandAction } from "@/lib/ai/commandActions";
import { AI_ACTION_GUIDANCE } from "@/lib/ai/actionGuidance";
import { parseErpIntent } from "@/lib/ai/erpIntent";
import { extractCustomerFields } from "@/lib/ai/customerDraft";

/** The fallback model is told only about actions the chat can really carry out, in phrasings the chat understands. */
describe("chat action manifest", () => {
  const advertised = Object.entries(COMMAND_ACTIONS).filter(([, def]) => def.chat);

  it("lists exactly the chat-capable registry actions", () => {
    expect(advertised.map(([type]) => type).sort()).toEqual(["create_customer", "update_customer"]);
    for (const [, def] of advertised) expect(chatActionManifest()).toContain(def.chat!.example);
    expect(AI_ACTION_GUIDANCE).toContain(chatActionManifest());
    expect(AI_ACTION_GUIDANCE).toMatch(/never say or imply that anything was created, changed, saved or deleted/);
  });

  it("every advertised request parses to its real action", () => {
    const intentOf = (type: string) => parseErpIntent(COMMAND_ACTIONS[type].chat!.example);
    expect(intentOf("create_customer")).toBe("customer_draft");
    expect(extractCustomerFields(COMMAND_ACTIONS.create_customer.chat!.example)).toMatchObject({ name: "Acme Traders", is_company: true, email: "accounts@acme.in" });
    expect(intentOf("update_customer")).toMatchObject({ type: "customer_field_update", customer: "Arun", field: "email", value: "arun@gmail.com" });
  });

  it("high-risk actions are not advertised to chat", () => {
    for (const type of ["delete_lead", "delete_ledger", "create_invoice", "create_journal_entry", "update_user_role", "create_stock_adjustment"]) expect(COMMAND_ACTIONS[type].chat).toBeUndefined();
  });

  it("owner-excluded actions can't be proposed or confirmed through the Command Center", () => {
    for (const type of ["update_user_role", "create_stock_adjustment", "delete_lead"]) {
      expect(AI_REFUSED_ACTIONS.has(type)).toBe(true);
      expect(isCommandAction(type)).toBe(false);
      expect(COMMAND_ACTION_TYPES).not.toContain(type);
    }
    expect(isCommandAction("create_journal_entry")).toBe(true); // drafts stay allowed
    expect(isCommandAction("update_lead_status")).toBe(true); // B15 blocks deletion only; lead updates stay allowed
  });
});
