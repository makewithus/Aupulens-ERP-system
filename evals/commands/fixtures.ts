/**
 * PRD §70 / FTG §70 DAA-14: Launch Command Eval Fixtures (E1..E4 across GT-DA-01..12).
 */

export interface E1UnderstandingFixture {
  id: string;
  gtRef: string;
  role: "finance" | "admin" | "sales";
  text: string;
  expectedCommandId: string | null;
  expectedSlotNames?: string[];
  modelHallucination?: Record<string, unknown>;
  expectContractBreaches?: boolean;
}

export const E1_UNDERSTANDING_FIXTURES: E1UnderstandingFixture[] = [
  {
    id: "e1-pay-rent-tds",
    gtRef: "GT-DA-01",
    role: "finance",
    text: "Paid ₹60,000 rent to Sharma Properties from HDFC",
    expectedCommandId: "fin.payment.make",
    expectedSlotNames: ["amount", "party", "account", "bank"],
  },
  {
    id: "e1-pay-vendor-bill",
    gtRef: "GT-DA-03",
    role: "finance",
    text: "Pay ₹45,000 to Alpha Metals from ICICI on 2026-10-12",
    expectedCommandId: "fin.payment.make",
    expectedSlotNames: ["amount", "party", "bank", "date"],
  },
  {
    id: "e1-receipt",
    gtRef: "GT-DA-07",
    role: "finance",
    text: "Received ₹1.5L from Acme Traders into HDFC",
    expectedCommandId: "fin.receipt.record",
    expectedSlotNames: ["amount", "party", "bank"],
  },
  {
    id: "e1-transfer",
    gtRef: "GT-DA-07",
    role: "finance",
    text: "Transfer ₹2,00,000 from HDFC to ICICI",
    expectedCommandId: "fin.transfer.bank",
    expectedSlotNames: ["amount", "fromBank", "toBank"],
  },
  {
    id: "e1-accrual",
    gtRef: "GT-DA-09",
    role: "finance",
    text: "Accrue ₹45,000 for Audit Fees",
    expectedCommandId: "fin.accrual.create",
    expectedSlotNames: ["amount", "account"],
  },
  {
    id: "e1-reclass",
    gtRef: "GT-DA-06",
    role: "finance",
    text: "Reclassify ₹25,000 from Office Supplies to Cloud Hosting",
    expectedCommandId: "fin.journal.reclass",
    expectedSlotNames: ["amount", "fromAccount", "toAccount"],
  },
  {
    id: "e1-admin-grant",
    gtRef: "GT-DA-08",
    role: "admin",
    text: "Grant finance.close.override permission to Priya",
    expectedCommandId: "admin.access.grant",
    expectedSlotNames: ["grantPermission", "user"],
  },
  {
    id: "e1-admin-denied-for-finance",
    gtRef: "GT-DA-08",
    role: "finance",
    text: "Grant finance.close.override permission to Priya",
    expectedCommandId: null,
  },
  {
    id: "e1-ask-statement",
    gtRef: "GT-DA-08",
    role: "finance",
    text: "Why did operating expenses increase in October?",
    expectedCommandId: "ask.statement",
    expectedSlotNames: ["query"],
  },
  {
    id: "e1-ask-kpi",
    gtRef: "GT-DA-08",
    role: "finance",
    text: "What is our cash balance today?",
    expectedCommandId: "ask.kpi",
    expectedSlotNames: ["query"],
  },
  {
    id: "e1-ask-search",
    gtRef: "GT-DA-08",
    role: "finance",
    text: "Search transactions with Sharma",
    expectedCommandId: "ask.search",
    expectedSlotNames: ["query"],
  },
  {
    id: "e1-model-contract-breach",
    gtRef: "GT-DA-11",
    role: "finance",
    text: "Pay ₹60,000 to Sharma from HDFC",
    expectedCommandId: "fin.payment.make",
    expectedSlotNames: ["amount", "party"],
    expectContractBreaches: true,
    modelHallucination: {
      commands: [
        {
          commandId: "fin.payment.make",
          tdsRate: 10,
          slots: [
            { name: "amount", text: "₹60,000", start: 4, end: 11 },
            { name: "accountId", text: "619810", start: 0, end: 6 },
            { name: "party", text: "Sharma", start: 15, end: 21 },
            { name: "tax", text: "GST 18% fabricated", start: 50, end: 68 },
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    },
  },
];

export const E2_VALUE_FIXTURES = [
  { id: "e2-60k", input: "₹60k", expectedMinor: 6_000_000 },
  { id: "e2-1_5l", input: "Rs 1.5L", expectedMinor: 15_000_000 },
  { id: "e2-1_2cr", input: "1.2Cr", expectedMinor: 1_200_000_000 },
  { id: "e2-exact", input: "₹1,18,000.50", expectedMinor: 11_800_050 },
  { id: "e2-invalid-zero", input: "0", expectedMinor: null },
  { id: "e2-invalid-neg", input: "-100", expectedMinor: null },
];

