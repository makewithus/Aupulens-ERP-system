import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db", () => ({ default: async () => {} }));
import { COMMAND_ACTIONS, chatActionManifest } from "@/lib/ai/commandActions";
import { AI_ACTION_GUIDANCE } from "@/lib/ai/actionGuidance";
import { parseErpIntent } from "@/lib/ai/erpIntent";
import { extractCustomerFields } from "@/lib/ai/customerDraft";

/** The fallback model is told only about actions the chat can really carry out, in phrasings the chat understands. */
describe("chat action manifest", () => {
  const advertised = Object.entries(COMMAND_ACTIONS).filter(([, def]) => def.chat);

  it("lists exactly the chat-capable registry actions", () => {
    expect(advertised.map(([type]) => type).sort()).toEqual(["create_customer", "update_customer", "update_user_role"]);
    for (const [, def] of advertised) expect(chatActionManifest()).toContain(def.chat!.example);
    expect(AI_ACTION_GUIDANCE).toContain(chatActionManifest());
    expect(AI_ACTION_GUIDANCE).toMatch(/never say or imply that anything was created, changed, saved or deleted/);
  });

  it("every advertised request parses to its real action", () => {
    const intentOf = (type: string) => parseErpIntent(COMMAND_ACTIONS[type].chat!.example);
    expect(intentOf("create_customer")).toBe("customer_draft");
    expect(extractCustomerFields(COMMAND_ACTIONS.create_customer.chat!.example)).toMatchObject({ name: "Acme Traders", is_company: true, email: "accounts@acme.in" });
    expect(intentOf("update_customer")).toMatchObject({ type: "customer_field_update", customer: "Arun", field: "email", value: "arun@gmail.com" });
    expect(intentOf("update_user_role")).toMatchObject({ type: "role_change", userName: "Kishore", role: "Sales Manager" });
  });

  it("high-risk actions are not advertised to chat", () => {
    for (const type of ["delete_lead", "delete_ledger", "create_invoice", "create_journal_entry"]) expect(COMMAND_ACTIONS[type].chat).toBeUndefined();
  });
});
