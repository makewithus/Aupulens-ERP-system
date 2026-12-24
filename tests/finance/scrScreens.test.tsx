/** SCR-02 (PRD §61.13): what the Record screen shows before posting. Static render; clicks are a browser check. */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordPreview, RecordWorkspace } from "@/components/finance/RecordWorkspace";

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
