/** §62.1.6 notes: applicability, ageing (S3-V-006), other-expenses threshold, ratios (S3-V-011), questionnaire (S3-V-010), approvals (S3-V-015). */
import { describe, expect, it } from "vitest";
import { buildNotes, disclosureValidation, type NotesInput } from "@/lib/accounting/statements/notes";
import { listNoteTemplates } from "@/lib/accounting/statements/templates";

const P = (accountId: string, classId: string, element: string) => ({ accountId, code: accountId, name: accountId, classId, element }) as NotesInput["placements"][number];
const L = (line_id: string, amountMinor: number, accounts?: unknown[]) => ({ line_id, amountMinor, accounts }) as unknown as NotesInput["bsLines"][number];
const item = (day: string, openMinor: number, partyId: string) => ({ accountId: "ar", partyId, journalId: day, day, minor: openMinor, openMinor, origin: null, sourceId: null });

function input(over: Partial<NotesInput> = {}): NotesInput {
  return {
    layoutId: "IN-S3-DIV2", to: "2026-03-31", standard: "IGAAP",
    placements: [P("ar", "trade_receivable", "ASSET"), P("rev", "revenue", "INCOME"), P("rent", "other_expense", "EXPENSE"), P("tea", "other_expense", "EXPENSE")],
    subtypes: new Map(),
    bs: new Map([["ar", 1_500_00]]),
    pl: new Map([["rev", -1_00_000_00], ["rent", 2_000_000_00], ["tea", 50_000_00]]),
    opening: new Map(), journals: [],
    bsLines: [L("BS.A2.b2", 1_500_00, [{ accountId: "ar", classId: "trade_receivable", amountMinor: 1_500_00 }])],
    plLines: [L("PL.I", 1_000), L("PL.XIII", 100)],
    pyBsLines: [], pyPlLines: [L("PL.I", 1_000), L("PL.XIII", 50)],
    openItems: [item("2025-01-01", 500_00, "p2"), item("2026-03-01", 1_000_00, "p1")],
    facts: {},
    ...over,
  };
}
const note = (r: ReturnType<typeof buildNotes>, id: string) => r.notes.find((n) => n.noteId === id)!;
const v = (r: ReturnType<typeof buildNotes>, id: string) => r.validations.find((x) => x.id === id)!;

describe("Schedule III notes", () => {
  it("ages receivables by bucket from the open items and ties them to the line (S3-V-006)", () => {
    const r = buildNotes(input());
    expect(note(r, "N04").rows!.map((x) => x.values.undisputed)).toEqual([1_000_00, 0, 500_00, 0, 0]);
    expect(v(r, "S3-V-006").status).toBe("pass");
    const off = buildNotes(input({ bsLines: [L("BS.A2.b2", 1_600_00, [{ accountId: "ar", classId: "trade_receivable", amountMinor: 1_600_00 }])] }));
    expect(v(off, "S3-V-006")).toMatchObject({ status: "fail" });
    const disputed = buildNotes(input({ facts: { disputedPartyIds: ["p2"] } }));
    expect(note(disputed, "N04").rows![2].values).toEqual({ undisputed: 0, disputed: 500_00 });
  });

  it("shows other expenses above the threshold separately and the rest as miscellaneous", () => {
    const n = note(buildNotes(input()), "N13");
    expect(n.thresholdMinor).toBe(1_000_000_00); // max(1% of revenue, Rs 10 lakh), Verify
    expect(n.rows!.map((x) => [x.label, x.values.amount])).toEqual([["rent rent", 2_000_000_00], ["Miscellaneous expenses", 50_000_00]]);
  });

  it("applies notes by rule: Ind AS only, always, balance, given text", () => {
    const r = buildNotes(input());
    expect([note(r, "N09").applicable, note(r, "N01").applicable, note(r, "N02").applicable, note(r, "N14").applicable]).toEqual([false, true, false, false]);
    expect(note(buildNotes(input({ standard: "IND_AS" })), "N09").applicable).toBe(true);
    expect(note(buildNotes(input({ facts: { disclosures: { N14: "Director's firm: rent" } } })), "N14")).toMatchObject({ applicable: true, needsInput: false });
  });

  it("asks for the questionnaire and ratio explanations, and blocks FINAL until every note is approved", () => {
    const r = buildNotes(input());
    expect(note(r, "N18").ratios!.find((x) => x.id === "net_profit_ratio")).toMatchObject({ current: 10, previous: 5, changePercent: 100 });
    expect([v(r, "S3-V-010").status, v(r, "S3-V-011").status, v(r, "S3-V-015").status]).toEqual(["warn", "warn", "warn"]);
    const tpl = listNoteTemplates()[0];
    const done = buildNotes(input({ facts: { questionnaire: Object.fromEntries(tpl.questionnaire.map((q) => [q.id, "Nil"])), ratioExplanations: { net_profit_ratio: "Price rise" } } }));
    expect([v(done, "S3-V-010").status, v(done, "S3-V-011").status, note(done, "N18").needsInput]).toEqual(["pass", "pass", false]);
    expect(disclosureValidation(done.notes.map((n) => ({ ...n, approvedBy: "u1" }))).status).toBe("pass");
  });
});
