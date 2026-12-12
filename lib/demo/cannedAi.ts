/**
 * Deterministic, ledger-grounded AI replies for public guided demo mode
 * (`NEXT_PUBLIC_DEMO_MODE=true`).
 *
 * Ensures zero calls to Anthropic / Azure OpenAI and zero token burn on the
 * public demo site while matching Kaveri Precision's exact dataset figures.
 */

export interface DemoSuggestedPrompt {
  id: string;
  label: string;
  prompt: string;
}

export const DEMO_SUGGESTED_PROMPTS: readonly DemoSuggestedPrompt[] = [
  {
    id: "attention-today",
    label: "What needs my attention today?",
    prompt: "What needs my attention today?",
  },
  {
    id: "overdue-ar",
    label: "Overdue customers & AR risk",
    prompt: "Which customers are overdue and how much is at risk?",
  },
  {
    id: "vendor-bill-gst",
    label: "Sri Lakshmi bill & GST check",
    prompt: "Walk me through Sri Lakshmi Castings bill & GST compliance",
  },
  {
    id: "pl-bank-summary",
    label: "P&L & closing bank position",
    prompt: "Summarize FY 2025–26 P&L and closing bank position",
  },
  {
    id: "bank-reconcile",
    label: "Explain unreconciled bank lines",
    prompt: "Explain the 41 unreconciled HDFC bank lines",
  },
] as const;

export const DEMO_AI_FALLBACK_MESSAGE =
  "Live AI queries are disabled in this public demo. Pick one of the suggested prompts above, or join the waitlist for a sandbox with your own data.";

export interface CannedAiMatchResult {
  matched: boolean;
  promptId: string | null;
  message: string;
  actions?: Array<{ label: string; value: string }>;
}

const CANNED_REPLIES: Array<{
  id: string;
  exact: string[];
  patterns: RegExp[];
  message: string;
  actions?: Array<{ label: string; value: string }>;
}> = [
  {
    id: "attention-today",
    exact: ["what needs my attention today?"],
    patterns: [
      /\b(attention|pending|today|held|approv\w*|queue|action items?|ven-?023)\b/i,
    ],
    message: `Here is today's Finance queue for **Kaveri Precision Industries** (5 items waiting):

1. **Held Vendor Payment — ₹4,80,000 (` + "`VEN-023`" + ` Coimbatore Heat Treaters LLP)**
   *Hold rule triggered:* First payment to a new vendor above ₹1,00,000. Review and release in the Finance Tour queue.
2. **Overdue Customer Dunning — Kalinga Mining Equipment (` + "`CUS-016`" + `)**
   Outstanding receivable exceeds **90 days** beyond 60-day payment terms.
3. **2 Bank Short-Receipts (TDS Deduction Likely)**
   Two recent HDFC credits settled ₹200–₹4,200 shy of invoice total — likely customer **194C / 194J TDS** awaiting confirmation.
4. **1 Unknown Bank Credit — ₹23,600 (` + "`HDFCN52611`" + `)**
   Unidentified NEFT credit yesterday with no matching customer invoice or advance.
5. **1 Travel Expense Policy Flag**
   Hotel claim above the **₹4,000 / night** reimbursement cap requires manager override or cap trim.`,
    actions: [
      { label: "Overdue customers & AR risk", value: "Which customers are overdue and how much is at risk?" },
      { label: "Explain unreconciled bank lines", value: "Explain the 41 unreconciled HDFC bank lines" },
    ],
  },
  {
    id: "overdue-ar",
    exact: ["which customers are overdue and how much is at risk?"],
    patterns: [
      /\b(overdue|receivable|aging|ageing|kalinga|nilgiri|customers? at risk|collections?|dunning)\b/i,
    ],
    message: `**Accounts Receivable Position (` + "`112100 Trade Receivables`" + `)**

- **Closing AR Balance:** **₹1,05,62,821.83** across **34 open customer invoices** (ties to the paisa with the Trial Balance).
- **Primary Escalation:** **Kalinga Mining Equipment (` + "`CUS-016`" + `, Bhubaneswar, GSTIN ` + "`21AAACP1555B1Z5`" + `)** has overdue balance aged **> 90 days** beyond its 60-day credit terms (credit limit ₹18,00,000).
- **Deduction Follow-Up:** **Nilgiri Pumps Pvt Ltd (` + "`CUS-002`" + `, Coimbatore)** has recent partial settlements tied to customer TDS deductions awaiting certificate matching.

*Suggested next step:* Open the **AR Follow-up Queue** in the Guided Tour to inspect the customer ageing bucket and draft a dunning reminder.`,
    actions: [
      { label: "What needs my attention today?", value: "What needs my attention today?" },
      { label: "P&L & closing bank position", value: "Summarize FY 2025–26 P&L and closing bank position" },
    ],
  },
  {
    id: "vendor-bill-gst",
    exact: ["walk me through sri lakshmi castings bill & gst compliance"],
    patterns: [
      /\b(lakshmi|castings|bill|gst|gstin|3-way|three-way|po\/2026|hsn|tds|input credit)\b/i,
    ],
    message: `**Vendor Bill Audit — Sri Lakshmi Castings (` + "`VEN-005`" + `)**

- **Supplier:** Sri Lakshmi Castings, Coimbatore · **GSTIN:** ` + "`33AABCC2998O1Z2`" + ` (Active, Intra-state Tamil Nadu ` + "`33`" + `)
- **Recent Posted Bills:**
  - ` + "`BILL/2026-27/0274`" + ` (Ref ` + "`SRI-4704`" + `, matched to ` + "`PO/2026-27/0113`" + `): SG iron casting (valve housing) × 111 nos — Taxable **₹1,16,051.61** + **9% CGST ₹10,444.64** + **9% SGST ₹10,444.64** = **₹1,36,940.89**
  - ` + "`BILL/2026-27/0273`" + ` (Ref ` + "`SRI-3538`" + `, matched to ` + "`PO/2026-27/0112`" + `): Cast iron casting FG260 × 162 nos — **₹1,34,010.80**
- **Controls Verified:**
  1. **3-Way Match Passed:** PO quantity, Goods Receipt Note (GRN), and vendor bill rate align within ₹0.00.
  2. **Place of Supply:** Supplier state (` + "`33`" + `) matches Kaveri state (` + "`33`" + `) → **CGST + SGST** booked cleanly into ` + "`114100 Input CGST`" + ` and ` + "`114200 Input SGST`" + `.
  3. **Payables Subledger:** ` + "`210100 Trade Payables`" + ` closes at **₹38,49,103.54** across **21 open vendor bills**.`,
    actions: [
      { label: "What needs my attention today?", value: "What needs my attention today?" },
    ],
  },
  {
    id: "pl-bank-summary",
    exact: ["summarize fy 2025–26 p&l and closing bank position", "summarize fy 2025-26 p&l and closing bank position"],
    patterns: [
      /\b(p&l|profit and loss|profit & loss|revenue|ebitda|margin|bank balance|trial balance|fy\s*2025|financial summary|closing position)\b/i,
    ],
    message: `**Kaveri Precision Industries — Verified Financial Snapshot**

- **FY 2025–26 Revenue (12 months):** **₹7,43,51,808.36** (₹7.44 Cr)
- **FY 2026–27 YTD Revenue (Apr–Nov period):** **₹5,36,49,663.05** (₹5.36 Cr)
- **Cumulative Revenue Account (` + "`410100`" + `):** **₹13,02,69,955.08** · COGS / Material (` + "`510100`" + `): **₹7,28,63,394.32** · Employee Benefits (` + "`520100`" + `): **₹3,90,98,315.39**
- **HDFC Bank Current A/c (` + "`111100`" + `):** Closing cash balance **₹73,62,486.11** (24-month low never dropped below **₹21,65,288.35**)
- **Working Capital Snapshots:**
  - Receivables (` + "`112100`" + `): **₹1,05,62,821.83** (34 open invoices)
  - Inventory Total (` + "`113100/113300/113400`" + `): **₹1,10,94,229.65**
  - Payables (` + "`210100`" + `): **₹38,49,103.54** (21 open bills)

All **4,317 posted journals** tie cleanly to the Schedule III Trial Balance with **₹0.00 variance**.`,
    actions: [
      { label: "Overdue customers & AR risk", value: "Which customers are overdue and how much is at risk?" },
      { label: "Explain unreconciled bank lines", value: "Explain the 41 unreconciled HDFC bank lines" },
    ],
  },
  {
    id: "bank-reconcile",
    exact: ["explain the 41 unreconciled hdfc bank lines"],
    patterns: [
      /\b(reconcil\w*|unreconciled|bank lines?|hdfc|hdfcn|short receipt|unknown credit|41 lines?|38 matched)\b/i,
    ],
    message: `**HDFC Bank Statement (` + "`50200012345678`" + `) Reconciliation Summary**

- **Total Statement Lines Loaded:** **1,510 lines** (` + "`1,469`" + ` already reconciled; **41 open lines** remaining at close).
- **Auto-Match Breakdown on the Open Batch:**
  - **38 High-Confidence Matches:** Vendor payouts and customer NEFT receipts matched by UTR reference & exact amount.
  - **2 TDS Short-Receipt Review Items:** Customer receipts remitted ~2% shy of invoice total (likely **194C / 194J TDS** deduction awaiting confirmation).
  - **1 Unidentified Credit (` + "`₹23,600.00`" + `, UTR ` + "`HDFCN52611`" + `):** Bank-only credit with no linked voucher yet — park to customer advance or suspense until remitter confirms.

Reconciling these lines leaves GL cash (` + "`111100`" + ` **₹73,62,486.11**) and statement balance in exact alignment.`,
    actions: [
      { label: "What needs my attention today?", value: "What needs my attention today?" },
    ],
  },
  {
    id: "october-profit-dip",
    exact: ["why did profit dip in october?"],
    patterns: [
      /\b(october|dip|profit dip|seasonal|diwali|september|november|loss)\b/i,
    ],
    message: `**October Profitability Analysis (` + "`Kaveri Precision Industries`" + `)**

- **September Revenue:** **₹91,36,304.20** (₹91.36 L) → Net Profit **+₹17,79,344.56**
- **October Revenue:** **₹46,18,177.89** (₹46.18 L) → Net Loss **-₹8,01,364.90**
- **Why profit dipped:** Customer dispatches dropped by **~49%** during the festive shutdown week while fixed payroll (**₹17–18 L/month**), rent, and depreciation continued unchanged.
- **Recovery:** November billing rebounded cleanly to **₹57,47,568.60** (₹57.48 L).`,
    actions: [
      { label: "P&L & closing bank position", value: "Summarize FY 2025–26 P&L and closing bank position" },
    ],
  },
  {
    id: "year-margin",
    exact: ["explain this year's margin", "explain this year’s margin"],
    patterns: [
      /\b(margin|gross margin|material cost|ebitda|profitability)\b/i,
    ],
    message: `**Margin & Cost Structure (` + "`4,317`" + ` Posted Journals)**

- **Cumulative Revenue (` + "`410100`" + `):** **₹13,02,69,955.08** (₹7,43,51,808.36 in FY 2025–26 · ₹5,36,49,663.05 YTD FY 2026–27)
- **Raw Material / COGS (` + "`510100`" + `):** **₹7,28,63,394.32** (~55.9% of revenue)
- **Employee Benefits (` + "`520100`" + `):** **₹3,90,98,315.39** (~30.0% of revenue across 44 staff / 24 payroll runs)
- **Net Profit Benchmark:** ~4% net operating margin across FY 2025–26 after manufacturing overheads, power, freight, and depreciation.`,
    actions: [
      { label: "Why did profit dip in October?", value: "Why did profit dip in October?" },
    ],
  },
];

export function matchCannedDemoAiPrompt(prompt: string): CannedAiMatchResult {
  const normalized = prompt.trim().toLowerCase();
  if (!normalized) {
    return {
      matched: false,
      promptId: null,
      message: DEMO_AI_FALLBACK_MESSAGE,
    };
  }

  for (const item of CANNED_REPLIES) {
    if (item.exact.includes(normalized)) {
      return {
        matched: true,
        promptId: item.id,
        message: item.message,
        actions: item.actions,
      };
    }
  }

  for (const item of CANNED_REPLIES) {
    if (item.patterns.some((rx) => rx.test(normalized))) {
      return {
        matched: true,
        promptId: item.id,
        message: item.message,
        actions: item.actions,
      };
    }
  }

  return {
    matched: false,
    promptId: null,
    message: DEMO_AI_FALLBACK_MESSAGE,
    actions: DEMO_SUGGESTED_PROMPTS.slice(0, 3).map((p) => ({
      label: p.label,
      value: p.prompt,
    })),
  };
}

export function buildDemoCommandResponse(command: string) {
  const res = matchCannedDemoAiPrompt(command);
  return {
    action: "explain_report",
    handled: true,
    demoMode: true,
    matchedPromptId: res.promptId,
    message: res.message,
    response: res.message,
    actions: res.actions || [],
  };
}

export function buildDemoAssistantHttpResponse(
  message: string,
  options: { stream?: boolean; conversationId?: string } = {},
): Response {
  const res = matchCannedDemoAiPrompt(message);
  const convId = options.conversationId || "demo-conversation";
  if (options.stream) {
    return new Response(res.message, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "x-conversation-id": convId,
      },
    });
  }
  return Response.json({
    handled: true,
    demoMode: true,
    matchedPromptId: res.promptId,
    message: res.message,
    response: res.message,
    actions: res.actions || [],
    conversationId: convId,
  });
}

export const DEMO_EXTRACTED_BILL_SAMPLE = {
  vendorName: "Sri Lakshmi Castings",
  vendorGstin: "33AABCC2998O1Z2",
  invoiceNumber: "SRI-4704",
  poNumber: "PO/2026-27/0113",
  currency: "INR",
  taxableAmount: 116051.61,
  cgstAmount: 10444.64,
  sgstAmount: 10444.64,
  igstAmount: 0,
  totalAmount: 136940.89,
  gstRate: 18,
  hsnCode: "84819090",
  lineItems: [
    {
      description: "SG iron casting (valve housing)",
      hsn: "84819090",
      quantity: 111,
      unitPrice: 1045.51,
      taxRate: 18,
      taxableAmount: 116051.61,
      lineTotal: 136940.89,
    },
  ],
  confidence: 0.97,
  notes: "Extracted via deterministic demo fixture (live OCR / LLM disabled in public demo).",
};
