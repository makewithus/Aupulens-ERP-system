/** SCR-01 and SCR-02 (PRD §61.13): what Finance home and the Record screen show. Static render; clicks are a browser check. */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FinanceHome } from "@/components/finance/FinanceHome";
import { RecordPreview, RecordWorkspace } from "@/components/finance/RecordWorkspace";
import { homeHeadline, rankDecisions, withoutCodes } from "@/lib/finance/homeDecisions";

const preview = (over: Record<string, unknown> = {}): any => ({
  summary: "Office Rent to Sharma Traders",
  date: "2026-12-05",
  balanced: true,
  approvalReasons: [],
  duplicate: null,
  checks: [{ id: "period", label: "Period Dec 2026 open", status: "pass", value: "Pass" }],
  lines: [
    { accountCode: "619810", accountName: "Office Rent", debitMinor: 2_500_000, creditMinor: 0, partyName: "Sharma Traders", why: "Same payee booked here 11 of 11 times" },
    { accountCode: "110210", accountName: "HDFC Bank", debitMinor: 0, creditMinor: 2_500_000, why: 'You said "from bank"' },
  ],
  ...over,
});
const render = (over = {}, props = {}) => renderToStaticMarkup(<RecordPreview preview={preview(over)} busy={false} onPost={() => {}} {...props} />);
const postButton = (html: string) => html.match(/<button[^>]*>(Post|Post anyway|Send for approval)<\/button>/)!;

describe("SCR-02 Record screen", () => {
  it("shows party, reason per line and checks beside the entry, then Post", () => {
    const html = render();
    for (const s of ["Sharma Traders", "Why this account", "11 of 11 times", "Checks before posting", "Period Dec 2026 open"]) expect(html).toContain(s);
    expect(postButton(html)[1]).toBe("Post");
    expect(postButton(html)[0]).not.toMatch(/ disabled=""/);
  });
  it("shows the duplicate before posting and asks for approval when needed", () => {
    const html = render({ duplicate: { journalId: "x", number: "JV/26-27/0003", date: "2026-12-03", amountMinor: 2_500_000 }, approvalReasons: ["It may be a duplicate"] });
    expect(html).toContain("Possible duplicate");
    expect(html).toContain("JV/26-27/0003");
    expect(postButton(html)[1]).toBe("Send for approval");
  });
  it("cannot post while a check fails", () => {
    const html = render({ checks: [{ id: "period", label: "Period Dec 2026", status: "fail", value: "Locked" }] });
    expect(postButton(html)[0]).toMatch(/ disabled=""/);
  });
  it("hides account codes for a business owner and offers no Post button before a preview", () => {
    expect(render({}, { hideAccountCodes: true })).not.toContain("619810");
    const empty = renderToStaticMarkup(<RecordWorkspace />);
    expect(empty).toContain("Tell Aupulens what happened.");
    expect(empty).not.toMatch(/>Post<|Send for approval/);
  });
});

const need = (id: string, over: Record<string, unknown> = {}): any => ({ attentionItemId: id, workflowId: "ap-clerk", kind: "proposal", severity: "info", what: `Item ${id}`, why: "Because", ...over });
const proposal = (over: Record<string, unknown> = {}) => ({ _id: "p1", agentId: "ap-clerk", actionType: "create_doc", status: "proposed", params: {}, preview: {}, confidence: 0.95, ...over });
const home = (over: Record<string, unknown> = {}): any => ({
  approvals: { count: 0, items: [] }, reviewCount: 0, draftCount: 0, toClear: [], proactive: {},
  home: {
    asOf: "2026-12-04", companyName: "Kaveri Foods", hasEntries: true, trialBalanceOk: true, balanceSheetOk: true,
    bank: { statements: 1, unreconciledLines: 6 }, cash: { balanceMinor: 53_350_000, burnMinor: 3_600_000, burnMonth: "2026-11", runwayMonths: 14 },
    closeChecked: true, close: { period: "2026-12", readyForReview: false, day: 2, days: 5, tasksDone: 18, tasksTotal: 26, doneByAgents: 14, blocking: "Subledger/tax/bank tie-outs (INV-4/6/7/10) failed" },
    ...over,
  },
});
const digest = (needsYou: any[], doneCount = 0): any => ({ needsYou, doneCount, doneWithoutYou: [], needYouCount: needsYou.length });
const renderHome = (data: any, d: any) => renderToStaticMarkup(<FinanceHome data={data} digest={d} onReload={() => {}} onApprove={async () => {}} onUndo={async () => {}} />);

describe("SCR-01 Finance home", () => {
  it("ranks agent work and approval journals in one list by amount, without listing a journal twice", () => {
    const rows = rankDecisions(
      [need("small", { amountMinor: 100, proposal: proposal() }), need("linked", { amountMinor: 900, subject: { type: "finance.journal", id: "j1", label: "x" } })],
      [{ journalId: "j1", amountMinor: 900 }, { journalId: "j2", ref: "Adjustment: count", amountMinor: 500 }],
    );
    expect(rows.map((r) => r.id)).toEqual(["linked", "j2", "small"]);
  });
  it("offers one-click Approve only for an open, confident, unflagged proposal", () => {
    const can = (p: any, over = {}) => rankDecisions([need("a", { proposal: p, ...over })], [])[0].canApprove;
    expect(can(proposal())).toBe(true);
    expect(can(proposal({ confidence: 0.7 }))).toBe(false);
    expect(can(proposal({ status: "confirmed" }))).toBe(false);
    expect(can(proposal({ actionType: "message_draft" }))).toBe(false);
    expect(can(proposal({ lastError: "locked" }))).toBe(false);
    expect(can(proposal(), { severity: "critical" })).toBe(false);
    expect(can(undefined)).toBe(false);
  });
  it("drops internal codes but keeps real document numbers", () => {
    expect(withoutCodes("Books invariants failed (INV-1..3)", true)).toBe("Books invariants failed");
    expect(withoutCodes("Remind about INV-0001 (INV-0002)")).toBe("Remind about INV-0001 (INV-0002)");
    expect(homeHeadline(0, 0)).toBe("Nothing needs you.");
    expect(homeHeadline(200, 3)).toBe("200+ things need you. Agents handled 3 on their own.");
  });
  it("shows headline, decisions, close, books health and cash as the outcome screen does", () => {
    const html = renderHome(home(), digest([need("a", { amountMinor: 4_500_000, proposal: proposal() }), ...["b", "c", "d", "e", "f", "g"].map((i) => need(i))], 14));
    for (const s of ["4 Dec 2026 · Kaveri Foods", "7 things need you. Agents handled 14 on their own.", "Books are balanced through 04/12/2026. December close is on day 2 of 5.", "Review all 7", "+ 2 more", "18 / 26", "Not connected", "5,33,500.00", "Runway 14 months at Nov burn"]) expect(html).toContain(s);
    expect(html).toContain('href="/finance/record"');
    expect(html).not.toMatch(/\bINV-\d|\bAC-|PLT-|ap-clerk/);
  });
  it("offers first steps to a new company, and never calls an unread check a pass", () => {
    const empty = renderHome(home({ hasEntries: false, close: null, bank: { statements: 0, unreconciledLines: 0 } }), digest([]));
    for (const s of ["Start here", "Upload a bank statement", "Upload a bill", "No statement yet"]) expect(empty).toContain(s);
    expect(empty).not.toMatch(/Balanced<|₹0/);
    const unread = renderHome(home({ trialBalanceOk: null, balanceSheetOk: null, bank: null, cash: null, closeChecked: false, close: null }), null);
    expect(unread.match(/Not checked/g)).toHaveLength(3);
    for (const s of ["The decision list could not be loaded.", "The books could not be checked.", "Cash could not be read", "Close progress could not be read"]) expect(unread).toContain(s);
  });
});
