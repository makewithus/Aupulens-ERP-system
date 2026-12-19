/** F39 #14: a frame from keyword rules (model call failed) is labelled "rules", and "which action?" choices rank by score. */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/llm", () => ({ run: vi.fn().mockRejectedValue(new Error("provider down")) }));
vi.mock("@/lib/db", () => ({ default: vi.fn() }));

import { rankCommandsForText, understandCommand } from "@/lib/commands/understand";
import { ensureLaunchCommandsRegistered } from "@/lib/commands/commands";
import type { CommandDefinition } from "@/lib/commands/types";

describe("understand keyword fallback (F39 #14)", () => {
  it("labels a keyword-rules frame as rules, never model", async () => {
    ensureLaunchCommandsRegistered();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const u = await understandCommand({ tenantId: "t-f39-14", text: "Paid 5000 to Sharma Properties", actor: { id: "u1", role: "finance" }, forceModel: true });
    expect(u.frame.commands[0]?.commandId).toBe("fin.payment.make");
    expect(u.frameSource).toBe("rules");
    const none = await understandCommand({ tenantId: "t-f39-14", text: "zzz qqq", actor: { id: "u1", role: "finance" }, forceModel: true });
    expect(none.frameSource).toBe("rules");
  });

  it("ranks commands by word overlap, best first, with real scores", () => {
    const def = (id: string, examples: string[]) => ({ id, examples }) as unknown as CommandDefinition;
    const ranked = rankCommandsForText("record the customer receipt", [def("fin.payment.make", ["Paid rent"]), def("fin.receipt.record", ["Received from customer"])]);
    expect(ranked.map((r) => r.def.id)).toEqual(["fin.receipt.record", "fin.payment.make"]);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });
});
