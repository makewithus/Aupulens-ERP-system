/**
 * QA-02 golden tests G1 to G8 (Finance guide, "Golden tests"). Each must stay green on main and fail when its
 * bug is reintroduced. Where a golden test already runs elsewhere it is listed here, not duplicated:
 *   G1 (B1)  account created through the API shows in the trial balance with name and code:
 *            tests/accounting/accountLifecycle.testdb.test.ts, "AT-14"
 *   G2 (B2)  fresh signup has exactly one §67.8 pack chart, every code matches ^[1-9]\d{5}$, none starts with SYS-:
 *            tests/accounting/coa05bSignup.testdb.test.ts, "G2 (B2)"
 *   G5 (B1)  assets = liabilities + equity + current-year profit after any postings and reversals:
 *            tests/accounting/randomPostings.testdb.test.ts (INV-2, QA-03)
 *   G6 (B6)  the creator approving their own manual journal gets SOD_VIOLATION; a second user succeeds:
 *            tests/accounting/postingPath.testdb.test.ts, "AT-22"
 *   G7 (B5)  Ask Aupulens 'total assets' equals the balance sheet and cites it with drill links:
 *            tests/agents/batch6fQaGoalsAssist.testdb.test.ts, "AGT-06 + G7 + EXP-AT-004"
 *   G8 (B4)  straight-line depreciation of ₹12,00,000 over 5 years on a running asset posts ₹20,000/month to accumulated_depreciation:
 *            tests/accounting/assetDepreciationG8.testdb.test.ts, "G8 (B4)"
 * The rest wait for the ticket named; each becomes a real test there. The five cross-module flow tests
 * (order to cash, procure to pay, plan to produce, hire to pay, record to report) come with the
 * module waves (REG-01..10).
 */
import { describe, it } from "vitest";

describe("golden tests waiting for their ticket (QA-02)", () => {
  it.todo("G3 (B3): a ₹1,18,000 intra-state bill posts Dr expense 1,00,000, Dr CGST 9,000, Dr SGST 9,000, Cr AP 1,18,000 (ACC-08 roles, bills on the engine)");
  it.todo("G4 (TDS): a ₹60,000 rent bill under 194-I posts 10% TDS; ₹25,000 posts none (TDS ticket, not built)");
});
