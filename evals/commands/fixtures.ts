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

export interface CrossModuleE1Fixture {
  id: string;
  module: string;
  role: string;
  enabledModules: string[];
  text: string;
  expectedCommandId: string | null;
  expectedSlotNames?: string[];
}

export const ALL_STAGE7_MODULES = [
  "sales",
  "procurement",
  "inventory",
  "manufacturing",
  "hr",
  "crm",
  "logistics",
  "projects",
];

/** Stage 7 AGT-13..16 cross-module understanding + RBAC boundary offline evaluation cases. */
export const CROSS_MODULE_E1_FIXTURES: CrossModuleE1Fixture[] = [
  { id: "xm-sales-quote-1", module: "sales", role: "sales", enabledModules: ["sales"], text: "Create quote of ₹50,000 for Acme Traders for Cloud Implementation", expectedCommandId: "sales.quote.create", expectedSlotNames: ["amount", "party", "item"] },
  { id: "xm-sales-quote-2", module: "sales", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Draft quotation ₹1.2L for Zenith Motors item Annual AMC", expectedCommandId: "sales.quote.create", expectedSlotNames: ["amount", "party", "item"] },
  { id: "xm-sales-rbac-block", module: "sales", role: "hr", enabledModules: ALL_STAGE7_MODULES, text: "Create quote of ₹50,000 for Acme Traders for Cloud Implementation", expectedCommandId: null },
  { id: "xm-proc-req-1", module: "procurement", role: "procurement", enabledModules: ["procurement"], text: "Request 20 Laptops for procurement", expectedCommandId: "proc.requisition.create", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-proc-req-2", module: "procurement", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Create purchase requisition for 50 units of Steel Sheets", expectedCommandId: "proc.requisition.create", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-proc-rbac-block", module: "procurement", role: "sales", enabledModules: ALL_STAGE7_MODULES, text: "Create purchase requisition for 50 units of Steel Sheets", expectedCommandId: null },
  { id: "xm-inv-xfer-1", module: "inventory", role: "inventory", enabledModules: ["inventory"], text: "Stock transfer 25 Steel Rods inside warehouse", expectedCommandId: "inv.stock.transfer", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-inv-xfer-2", module: "inventory", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Stock transfer 10 Industrial Pumps", expectedCommandId: "inv.stock.transfer", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-inv-rbac-block", module: "inventory", role: "crm", enabledModules: ALL_STAGE7_MODULES, text: "Stock transfer 10 Industrial Pumps", expectedCommandId: null },
  { id: "xm-mfg-mo-1", module: "manufacturing", role: "manufacturing", enabledModules: ["manufacturing"], text: "Produce 50 Electric Motors", expectedCommandId: "mfg.order.create", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-mfg-mo-2", module: "manufacturing", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Create manufacturing order for 100 units of Gearbox Housing", expectedCommandId: "mfg.order.create", expectedSlotNames: ["quantity", "item"] },
  { id: "xm-mfg-rbac-block", module: "manufacturing", role: "inventory", enabledModules: ALL_STAGE7_MODULES, text: "Produce 50 Electric Motors", expectedCommandId: null },
  { id: "xm-hr-leave-1", module: "hr", role: "hr", enabledModules: ["hr"], text: "Approve leave for Rohan Verma", expectedCommandId: "hr.leave.decide", expectedSlotNames: ["decision", "employee"] },
  { id: "xm-hr-leave-2", module: "hr", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Reject leave request for Priya Nair", expectedCommandId: "hr.leave.decide", expectedSlotNames: ["decision", "employee"] },
  { id: "xm-hr-rbac-block", module: "hr", role: "finance", enabledModules: ALL_STAGE7_MODULES, text: "Approve leave for Rohan Verma", expectedCommandId: null },
  { id: "xm-crm-case-1", module: "crm", role: "crm", enabledModules: ["crm"], text: "Open support case for Acme Traders: Shipment delayed by 2 days", expectedCommandId: "crm.case.create", expectedSlotNames: ["party", "subject"] },
  { id: "xm-crm-case-2", module: "crm", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Log case for Zenith Motors: Invoice GST mismatch", expectedCommandId: "crm.case.create", expectedSlotNames: ["party", "subject"] },
  { id: "xm-crm-rbac-block", module: "crm", role: "hr", enabledModules: ALL_STAGE7_MODULES, text: "Open support case for Acme Traders: Shipment delayed", expectedCommandId: null },
  { id: "xm-log-ship-1", module: "logistics", role: "logistics", enabledModules: ["logistics"], text: "Book shipment from Mumbai to Delhi via road for ₹1,50,000", expectedCommandId: "log.shipment.create", expectedSlotNames: ["origin", "destination", "mode", "amount"] },
  { id: "xm-log-ship-2", module: "logistics", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Create shipment from Pune to Chennai via air", expectedCommandId: "log.shipment.create", expectedSlotNames: ["origin", "destination", "mode"] },
  { id: "xm-log-rbac-block", module: "logistics", role: "sales", enabledModules: ALL_STAGE7_MODULES, text: "Create shipment from Pune to Chennai via air", expectedCommandId: null },
  { id: "xm-prj-ts-1", module: "projects", role: "projects", enabledModules: ["projects"], text: "Log 8 hours for Arjun on Apollo ERP", expectedCommandId: "proj.timesheet.log", expectedSlotNames: ["hours", "employee", "project"] },
  { id: "xm-prj-ts-2", module: "projects", role: "admin", enabledModules: ALL_STAGE7_MODULES, text: "Record timesheet 6.5 hrs for Priya on Website Migration on yesterday", expectedCommandId: "proj.timesheet.log", expectedSlotNames: ["hours", "employee", "project", "date"] },
  { id: "xm-prj-rbac-block", module: "projects", role: "finance", enabledModules: ALL_STAGE7_MODULES, text: "Log 8 hours for Arjun on Apollo ERP", expectedCommandId: null },
];

/** F36 deterministic offline E2 matrix (500+ currency & IST date assertions across Indian k/L/Cr & ISO forms). */
export function buildExpandedE2MoneyCases(): Array<{ id: string; input: string; expectedMinor: number | null }> {
  const cases: Array<{ id: string; input: string; expectedMinor: number | null }> = [...E2_VALUE_FIXTURES];
  for (let i = 1; i <= 150; i += 1) {
    cases.push({ id: `e2-k-${i}`, input: `₹${i}k`, expectedMinor: i * 100_000 });
    cases.push({ id: `e2-l-${i}`, input: `Rs ${i}L`, expectedMinor: i * 10_000_000 });
    cases.push({ id: `e2-cr-${i}`, input: `${(i * 0.25).toFixed(2)}Cr`, expectedMinor: Math.round(i * 0.25 * 1_000_000_000) });
  }
  for (let i = 1; i <= 60; i += 1) {
    cases.push({ id: `e2-neg-${i}`, input: `-${i * 100}`, expectedMinor: null });
  }
  return cases;
}

