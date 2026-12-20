/**
 * LED-04 (FTG pp. 40, 57): platform seed posting rules for `posting_rules`.
 * Platform defaults use `tenantId: "*"`. Idempotent upsert (`$setOnInsert`) never overwrites tenant rules.
 */
import type { ClientSession } from "mongoose";
import PostingRule, { type RuleJournalCode, type PostingRuleLineSpec } from "@/models/finance/PostingRule";

export interface SeedRuleInput {
  tenantId: "*";
  eventType: string;
  version: number;
  active: boolean;
  when?: string;
  journal: RuleJournalCode;
  requiresApproval?: boolean;
  amountUnit?: "major" | "minor";
  lines: PostingRuleLineSpec[];
}

export const DEFAULT_POSTING_RULES: readonly SeedRuleInput[] = [
  // FTG p. 40: Bill approval (fixes B3 + GST + optional TDS)
  {
    tenantId: "*",
    eventType: "purchase.bill.approved",
    version: 1,
    active: true,
    journal: "PUR",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accountId" },
        amount: "lines[].taxable",
        dims: "lines[].dims",
        label: "{{lines[].description}}",
      },
      {
        side: "D",
        foreach: "variances",
        account: { fromPayload: "variances[].accountId" },
        amount: "variances[].amount",
        dims: "variances[].dims",
        label: "{{variances[].description}}",
      },
      {
        side: "D",
        foreach: "taxes[?itcEligible]",
        account: { byRole: "gst_input_{{taxes[].kind}}" },
        amount: "taxes[].amount",
        tax: "taxes[]",
        label: "Input {{taxes[].kind}}",
      },
      {
        side: "D",
        foreach: "taxes[?!itcEligible]",
        account: { fromPayload: "taxes[].expenseAccountId" },
        amount: "taxes[].amount",
        label: "Ineligible ITC {{taxes[].kind}}",
      },
      {
        side: "C",
        when: "tds.amount > 0",
        account: { byRole: "tds_payable" },
        amount: "tds.amount",
        tax: "tds",
        label: "TDS {{tds.section}}",
      },
      {
        side: "C",
        account: { byRole: "ap_control" },
        partner: "partnerId",
        amount: "total - tds.amount",
        label: "Bill {{docNumber}}",
      },
    ],
  },

  // Sales invoice issued
  {
    tenantId: "*",
    eventType: "sales.invoice.issued",
    version: 1,
    active: true,
    journal: "SAL",
    lines: [
      {
        side: "D",
        account: { byRole: "ar_control" },
        partner: "partnerId",
        amount: "total - tds.amount",
        label: "Invoice {{docNumber}}",
      },
      {
        side: "D",
        when: "tds.amount > 0",
        account: { byRole: "tds_receivable" },
        amount: "tds.amount",
        tax: "tds",
        label: "TDS {{tds.section}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].accountId" },
        partner: "partnerId",
        amount: "lines[].taxable",
        dims: "lines[].dims",
        label: "{{lines[].description}}",
      },
      {
        side: "C",
        foreach: "taxes",
        account: { byRole: "gst_output_{{taxes[].kind}}" },
        amount: "taxes[].amount",
        tax: "taxes[]",
        label: "Output {{taxes[].kind}}",
      },
    ],
  },

  // SAL-05 (Cross-module 07 p. 4): Deferred revenue monthly recognition release
  {
    tenantId: "*",
    eventType: "sales.revenue.recognised",
    version: 1,
    active: true,
    journal: "SAL",
    lines: [
      {
        side: "D",
        account: { byRole: "customer_advance" },
        partner: "partnerId",
        amount: "amount",
        label: "Revenue recognition release {{docNumber}} {{periodLabel}}",
      },
      {
        side: "C",
        account: { byRole: "default_revenue" },
        amount: "amount",
        label: "Recognised revenue {{docNumber}} {{periodLabel}}",
      },
    ],
  },

  // Customer receipt
  {
    tenantId: "*",
    eventType: "sales.payment.received",
    version: 1,
    active: true,
    journal: "BNK",
    lines: [
      {
        side: "D",
        account: { fromPayload: "depositAccountId" },
        partner: "partnerId",
        amount: "netReceived",
        label: "Receipt {{docNumber}}",
      },
      {
        side: "D",
        when: "charges > 0",
        account: { byRole: "bank_charges" },
        amount: "charges",
        label: "Bank charges - {{docNumber}}",
      },
      {
        side: "D",
        when: "tds > 0",
        account: { byRole: "tds_receivable" },
        amount: "tds",
        label: "TDS deducted - {{docNumber}}",
      },
      {
        side: "C",
        when: "allocated > 0",
        account: { byRole: "ar_control" },
        partner: "partnerId",
        amount: "allocated",
        label: "AR settled - {{docNumber}}",
      },
      {
        side: "C",
        when: "unallocated > 0",
        account: { byRole: "customer_advance" },
        partner: "partnerId",
        amount: "unallocated",
        label: "Customer advance - {{docNumber}}",
      },
    ],
  },

  // Vendor payment
  {
    tenantId: "*",
    eventType: "purchase.bill.paid",
    version: 1,
    active: true,
    journal: "BNK",
    lines: [
      {
        side: "D",
        when: "allocated > 0",
        account: { byRole: "ap_control" },
        partner: "partnerId",
        amount: "allocated",
        label: "AP settlement - {{docNumber}}",
      },
      {
        side: "D",
        when: "unallocated > 0",
        account: { byRole: "advance_to_supplier" },
        partner: "partnerId",
        amount: "unallocated",
        label: "Supplier advance - {{docNumber}}",
      },
      {
        side: "C",
        when: "tds > 0",
        account: { byRole: "tds_payable" },
        amount: "tds",
        label: "TDS payable - {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "paymentAccountId" },
        partner: "partnerId",
        amount: "netPaid",
        label: "Payment {{docNumber}}",
      },
    ],
  },

  // Manual journal (runs guard control-account / SoD checks cleanly)
  {
    tenantId: "*",
    eventType: "journal.manual.posted",
    version: 1,
    active: true,
    journal: "GEN",
    lines: [
      {
        side: "D",
        foreach: "lines[?debit > 0]",
        account: { fromPayload: "lines[].accountId" },
        partner: "lines[].partnerId",
        dims: "lines[].dims",
        amount: "lines[].debit",
        label: "{{lines[].label}}",
      },
      {
        side: "C",
        foreach: "lines[?credit > 0]",
        account: { fromPayload: "lines[].accountId" },
        partner: "lines[].partnerId",
        dims: "lines[].dims",
        amount: "lines[].credit",
        label: "{{lines[].label}}",
      },
    ],
  },

  // Payroll finalisation v2 (HR-06: aggregated by department dimension & role; matches only when costLines array present)
  {
    tenantId: "*",
    eventType: "hr.payroll.finalised",
    version: 2,
    active: true,
    when: "costLines",
    journal: "PAY",
    lines: [
      {
        side: "D",
        foreach: "costLines",
        account: { byRole: "{{costLines[].accountRole}}" },
        amount: "costLines[].amount",
        dims: "costLines[].dims",
        label: "{{costLines[].code}} {{periodLabel}}",
      },
      {
        side: "C",
        when: "net > 0",
        account: { byRole: "salary_payable" },
        amount: "net",
        label: "Net pay {{periodLabel}}",
      },
      {
        side: "C",
        foreach: "liabilities",
        account: { byRole: "{{liabilities[].role}}" },
        amount: "liabilities[].amount",
        tax: "liabilities[].tax",
        label: "{{liabilities[].code}} {{periodLabel}}",
      },
    ],
  },

  // Payroll finalisation v1 (FTG p. 30: backwards compatible flat fields)
  {
    tenantId: "*",
    eventType: "hr.payroll.finalised",
    version: 1,
    active: true,
    journal: "PAY",
    lines: [
      {
        side: "D",
        account: { byRole: "salary_expense" },
        amount: "gross",
        label: "Salary Expense - {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "salary_payable" },
        amount: "net",
        label: "Salary Payable - {{docNumber}}",
      },
      {
        side: "C",
        when: "statutory > 0",
        account: { byRole: "statutory_payable" },
        amount: "statutory",
        label: "Statutory Deductions - {{docNumber}}",
      },
      {
        side: "C",
        when: "tds > 0",
        account: { byRole: "tds_payable" },
        amount: "tds",
        label: "Salary TDS - {{docNumber}}",
      },
    ],
  },

  // §70 Launch Command: immediate expense payment with optional TDS (BNK allows tds_payable tax_output cleanly)
  {
    tenantId: "*",
    eventType: "finance.expense.paid",
    version: 1,
    active: true,
    journal: "BNK",
    lines: [
      {
        side: "D",
        account: { fromPayload: "expenseAccountId" },
        partner: "partnerId",
        amount: "gross",
        label: "{{narration}}",
      },
      {
        side: "C",
        when: "tds > 0",
        account: { byRole: "tds_payable" },
        amount: "tds",
        label: "TDS {{tdsSection}} - {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "paymentAccountId" },
        partner: "partnerId",
        amount: "netPaid",
        label: "Payment {{docNumber}}",
      },
    ],
  },

  // §70 Launch Command: inter-bank contra transfer
  {
    tenantId: "*",
    eventType: "finance.bank.transferred",
    version: 1,
    active: true,
    journal: "BNK",
    lines: [
      {
        side: "D",
        account: { fromPayload: "toBankAccountId" },
        amount: "amount",
        label: "Transfer in - {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "fromBankAccountId" },
        amount: "amount",
        label: "Transfer out - {{docNumber}}",
      },
    ],
  },

  // §70 Launch Command: period-end / expense accrual (CLS permits accrued_expense liability cleanly)
  {
    tenantId: "*",
    eventType: "finance.accrual.created",
    version: 1,
    active: true,
    journal: "CLS",
    lines: [
      {
        side: "D",
        account: { fromPayload: "expenseAccountId" },
        partner: "partnerId",
        amount: "amount",
        label: "Accrual - {{narration}}",
      },
      {
        side: "C",
        account: { fromPayload: "accruedAccountId" },
        partner: "partnerId",
        amount: "amount",
        label: "Accrued expense - {{docNumber}}",
      },
    ],
  },

  // Stage 7 Wave 1 INV-04 (Cross-module 06 p. 5): Inventory movements in exact integer paise (`amountUnit: "minor"`).
  {
    tenantId: "*",
    eventType: "inventory.receipt.validated",
    version: 1,
    active: true,
    journal: "INV",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueMinor",
        dims: "lines[].dims",
        label: "Receipt {{docNumber}} - {{lines[].itemCode}} x {{lines[].qty}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { byRole: "grni" },
        partner: "partnerId",
        amount: "lines[].valueMinor",
        dims: "lines[].dims",
        label: "GRNI {{docNumber}} - {{lines[].itemCode}}",
      },
    ],
  },
  {
    tenantId: "*",
    eventType: "inventory.delivery.validated",
    version: 1,
    active: true,
    journal: "INV",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.cogs" },
        amount: "lines[].cogsValueMinor",
        dims: "lines[].dims",
        label: "COGS {{lines[].itemCode}} x {{lines[].qty}}",
      },
      {
        side: "C",
        foreach: "lines",
        when: "lines[].varianceMinor != 0",
        account: { fromPayload: "lines[].accounts.priceVariance" },
        amount: "lines[].varianceMinor",
        dims: "lines[].dims",
        label: "Standard cost variance {{lines[].itemCode}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueMinor",
        dims: "lines[].dims",
        label: "Issue {{docNumber}} - {{lines[].itemCode}}",
      },
    ],
  },
  {
    tenantId: "*",
    eventType: "inventory.adjustment.validated",
    version: 1,
    active: true,
    journal: "INV",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueDeltaMinor",
        dims: "lines[].dims",
        label: "Stock adjustment {{docNumber}} - {{lines[].itemCode}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.offset" },
        amount: "lines[].valueDeltaMinor",
        dims: "lines[].dims",
        label: "Inventory adjustment {{docNumber}} - {{lines[].itemCode}}",
      },
    ],
  },
  {
    tenantId: "*",
    eventType: "inventory.transfer.validated",
    version: 1,
    active: true,
    journal: "INV",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueMinor",
        dims: "lines[].toDims",
        label: "Branch transfer in {{docNumber}} - {{lines[].itemCode}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueMinor",
        dims: "lines[].fromDims",
        label: "Branch transfer out {{docNumber}} - {{lines[].itemCode}}",
      },
    ],
  },
  {
    tenantId: "*",
    eventType: "inventory.landed_cost.applied",
    version: 1,
    active: true,
    journal: "INV",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accounts.inventory" },
        amount: "lines[].valueMinor",
        dims: "lines[].dims",
        label: "Landed cost {{docNumber}} - {{lines[].itemCode}}",
      },
      {
        side: "C",
        account: { fromPayload: "clearingAccountId" },
        partner: "partnerId",
        amount: "totalMinor",
        label: "Landed cost clearing {{docNumber}}",
      },
    ],
  },
  // PRC-04 (Cross-module 05 p. 4): Purchase return debit note reversing AP, inventory, and input GST.
  {
    tenantId: "*",
    eventType: "purchase.return.validated",
    version: 1,
    active: true,
    journal: "PUR",
    lines: [
      {
        side: "D",
        account: { byRole: "ap_control" },
        partner: "partnerId",
        amount: "total",
        label: "Purchase return {{docNumber}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].accountId" },
        partner: "partnerId",
        amount: "lines[].taxable",
        dims: "lines[].dims",
        label: "{{lines[].description}}",
      },
      {
        side: "C",
        foreach: "taxes",
        account: { byRole: "gst_input_{{taxes[].kind}}" },
        amount: "taxes[].amount",
        tax: "taxes[]",
        label: "Reverse input {{taxes[].kind}}",
      },
    ],
  },
  // HR-06 (Cross-module 09 p. 5): Payroll payout after bank confirmation
  {
    tenantId: "*",
    eventType: "hr.payroll.paid",
    version: 1,
    active: true,
    journal: "PAY",
    lines: [
      {
        side: "D",
        account: { byRole: "salary_payable" },
        amount: "net",
        label: "Payroll payout {{docNumber}}",
      },
      {
        side: "C",
        when: "bankAccountId",
        account: { fromPayload: "bankAccountId" },
        amount: "net",
        label: "Bank payout {{docNumber}}",
      },
      {
        side: "C",
        when: "!bankAccountId",
        account: { byRole: "bank" },
        amount: "net",
        label: "Bank payout {{docNumber}}",
      },
    ],
  },
  // HR-06 (Cross-module 09 p. 5): Statutory remittance (PF/ESI/PT/TDS challan)
  {
    tenantId: "*",
    eventType: "hr.statutory.remitted",
    version: 1,
    active: true,
    journal: "PAY",
    lines: [
      {
        side: "D",
        foreach: "items",
        account: { byRole: "{{items[].role}}" },
        amount: "items[].amount",
        label: "Remit {{items[].code}} {{periodLabel}}",
      },
      {
        side: "C",
        when: "bankAccountId",
        account: { fromPayload: "bankAccountId" },
        amount: "total",
        label: "Statutory challan {{periodLabel}}",
      },
      {
        side: "C",
        when: "!bankAccountId",
        account: { byRole: "bank" },
        amount: "total",
        label: "Statutory challan {{periodLabel}}",
      },
    ],
  },
  // HR-06 (Cross-module 09 p. 5): Approved employee expense claim
  {
    tenantId: "*",
    eventType: "hr.expense_claim.approved",
    version: 1,
    active: true,
    journal: "PAY",
    lines: [
      {
        side: "D",
        foreach: "lines",
        account: { fromPayload: "lines[].accountId" },
        amount: "lines[].amount",
        dims: "lines[].dims",
        label: "{{lines[].description}}",
      },
      {
        side: "D",
        foreach: "taxes",
        account: { byRole: "gst_input_{{taxes[].kind}}" },
        amount: "taxes[].amount",
        tax: "taxes[]",
        label: "Input {{taxes[].kind}}",
      },
      {
        side: "C",
        account: { byRole: "salary_payable" },
        partner: "partnerId",
        amount: "total",
        label: "Expense claim {{docNumber}}",
      },
    ],
  },
  // HR-06 (Cross-module 09 p. 5): Full and final settlement
  {
    tenantId: "*",
    eventType: "hr.fnf.settled",
    version: 1,
    active: true,
    journal: "PAY",
    lines: [
      {
        side: "D",
        foreach: "components",
        account: { byRole: "{{components[].role}}" },
        amount: "components[].amount",
        label: "F&F {{components[].code}} {{employeeName}}",
      },
      {
        side: "C",
        foreach: "recoveries",
        account: { byRole: "{{recoveries[].role}}" },
        amount: "recoveries[].amount",
        label: "F&F recovery {{recoveries[].code}} {{employeeName}}",
      },
      {
        side: "C",
        when: "netPayable > 0",
        account: { byRole: "salary_payable" },
        partner: "partnerId",
        amount: "netPayable",
        label: "F&F settlement {{docNumber}}",
      },
    ],
  },
  // MFG-05 (Cross-module 10 pp. 2-3): Raw materials issued into WIP
  {
    tenantId: "*",
    eventType: "mfg.order.material_issued",
    version: 1,
    active: true,
    journal: "MFG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { fromPayload: "wipAccountId" },
        amount: "totalMinor",
        dims: "dims",
        label: "WIP material issue {{docNumber}}",
      },
      {
        side: "C",
        foreach: "lines",
        account: { fromPayload: "lines[].rawAccountId" },
        amount: "lines[].valueMinor",
        dims: "lines[].dims",
        label: "RM issued {{lines[].itemCode}} {{docNumber}}",
      },
    ],
  },
  // MFG-05 (Cross-module 10 pp. 2-3): Operation overhead / direct labour / subcontract absorbed into WIP
  {
    tenantId: "*",
    eventType: "mfg.operation.reported",
    version: 1,
    active: true,
    journal: "MFG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { fromPayload: "wipAccountId" },
        amount: "totalMinor",
        dims: "dims",
        label: "WIP conversion {{docNumber}}",
      },
      {
        side: "C",
        when: "overheadMinor > 0",
        account: { fromPayload: "overheadAccountId" },
        amount: "overheadMinor",
        dims: "dims",
        label: "Factory overhead absorbed {{docNumber}}",
      },
      {
        side: "C",
        when: "labourMinor > 0",
        account: { fromPayload: "labourAccountId" },
        amount: "labourMinor",
        dims: "dims",
        label: "Direct labour absorbed {{docNumber}}",
      },
      {
        side: "C",
        when: "subcontractMinor > 0",
        account: { fromPayload: "subcontractAccountId" },
        amount: "subcontractMinor",
        dims: "dims",
        label: "Subcontract conversion {{docNumber}}",
      },
    ],
  },
  // MFG-05: Scrap write-off from WIP
  {
    tenantId: "*",
    eventType: "mfg.scrap.recorded",
    version: 1,
    active: true,
    journal: "MFG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { fromPayload: "scrapAccountId" },
        amount: "amountMinor",
        dims: "dims",
        label: "Manufacturing scrap {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "wipAccountId" },
        amount: "amountMinor",
        dims: "dims",
        label: "WIP scrap credit {{docNumber}}",
      },
    ],
  },
  // MFG-05: Finished goods & by-product receipt from WIP at actual unit cost (GT-MFG-1)
  {
    tenantId: "*",
    eventType: "mfg.production.completed",
    version: 1,
    active: true,
    journal: "MFG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "fgValueMinor > 0",
        account: { fromPayload: "fgAccountId" },
        amount: "fgValueMinor",
        dims: "dims",
        label: "Finished goods produced {{docNumber}}",
      },
      {
        side: "D",
        foreach: "byproducts",
        account: { fromPayload: "byproducts[].accountId" },
        amount: "byproducts[].valueMinor",
        dims: "dims",
        label: "Byproduct {{byproducts[].itemCode}} {{docNumber}}",
      },
      {
        side: "C",
        when: "fgValueMinor > 0",
        account: { fromPayload: "wipAccountId" },
        amount: "fgValueMinor",
        dims: "dims",
        label: "WIP transferred to FG {{docNumber}}",
      },
      {
        side: "C",
        foreach: "byproducts",
        account: { fromPayload: "wipAccountId" },
        amount: "byproducts[].valueMinor",
        dims: "dims",
        label: "WIP byproduct credit {{docNumber}}",
      },
    ],
  },
  // MFG-05: Close residual WIP variance so closed MO WIP balance hits zero
  {
    tenantId: "*",
    eventType: "mfg.order.closed",
    version: 1,
    active: true,
    journal: "MFG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "varianceSign == 'debit_variance'",
        account: { fromPayload: "varianceAccountId" },
        amount: "varianceAbsMinor",
        dims: "dims",
        label: "MO close variance {{docNumber}}",
      },
      {
        side: "C",
        when: "varianceSign == 'debit_variance'",
        account: { fromPayload: "wipAccountId" },
        amount: "varianceAbsMinor",
        dims: "dims",
        label: "MO close WIP clear {{docNumber}}",
      },
      {
        side: "D",
        when: "varianceSign == 'credit_variance'",
        account: { fromPayload: "wipAccountId" },
        amount: "varianceAbsMinor",
        dims: "dims",
        label: "MO close WIP clear {{docNumber}}",
      },
      {
        side: "C",
        when: "varianceSign == 'credit_variance'",
        account: { fromPayload: "varianceAccountId" },
        amount: "varianceAbsMinor",
        dims: "dims",
        label: "MO close variance {{docNumber}}",
      },
    ],
  },
  // LOG-05 (Cross-module 13, PRD §67.16): Customs duty assessment (BCD + SWS -> Inventory landed cost; IGST -> Input ITC)
  {
    tenantId: "*",
    eventType: "logistics.customs.assessed",
    version: 1,
    active: true,
    journal: "LOG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "bcdPlusSwsMinor > 0",
        account: { byRole: "inventory" },
        amount: "bcdPlusSwsMinor",
        dims: "dims",
        label: "Customs BCD+SWS landed cost {{docNumber}}",
      },
      {
        side: "D",
        when: "igstMinor > 0",
        account: { byRole: "gst_input_igst" },
        amount: "igstMinor",
        dims: "dims",
        label: "Customs IGST input credit {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "ap_control" },
        partner: "customsAuthorityPartyId",
        amount: "totalMinor",
        dims: "dims",
        label: "Customs duty payable {{docNumber}}",
      },
    ],
  },
  // LOG-05: Customs duty challan paid from bank
  {
    tenantId: "*",
    eventType: "logistics.customs.paid",
    version: 1,
    active: true,
    journal: "LOG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { byRole: "ap_control" },
        partner: "customsAuthorityPartyId",
        amount: "totalMinor",
        dims: "dims",
        label: "Customs duty payment {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "bank" },
        amount: "totalMinor",
        dims: "dims",
        label: "Customs duty bank payment {{docNumber}}",
      },
    ],
  },
  // LOG-05: Carrier freight bill (inventory landed cost or operating freight expense + IGST ITC)
  {
    tenantId: "*",
    eventType: "logistics.freight.billed",
    version: 1,
    active: true,
    journal: "LOG",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "expenseScope == 'inventory_landed'",
        account: { byRole: "inventory" },
        amount: "freightMinor",
        dims: "dims",
        label: "Inbound freight landed cost {{docNumber}}",
      },
      {
        side: "D",
        when: "expenseScope != 'inventory_landed'",
        account: { byRole: "default_expense" },
        amount: "freightMinor",
        dims: "dims",
        label: "Outbound freight expense {{docNumber}}",
      },
      {
        side: "D",
        when: "gstMinor > 0",
        account: { byRole: "gst_input_igst" },
        amount: "gstMinor",
        dims: "dims",
        label: "Freight GST input {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "ap_control" },
        partner: "carrierPartyId",
        amount: "totalMinor",
        dims: "dims",
        label: "Carrier freight payable {{docNumber}}",
      },
    ],
  },
  // PRJ-02/03 (Cross-module 12, GT-PRJ-1): Approved timesheet labour cost (Dr Project labour / Cr Labour absorbed)
  {
    tenantId: "*",
    eventType: "projects.timesheet.approved",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { byRole: "salary_expense" },
        amount: "totalMinor",
        dims: "dims",
        label: "Project labour cost {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "factory_overhead" },
        amount: "totalMinor",
        dims: "dims",
        label: "Project labour absorbed {{docNumber}}",
      },
    ],
  },
  // PRJ-03 (GT-PRJ-1): Project material issue (Dr Material COGS / Cr Inventory)
  {
    tenantId: "*",
    eventType: "projects.cost.material_issued",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { byRole: "cogs" },
        amount: "totalMinor",
        dims: "dims",
        label: "Project material cost {{docNumber}}",
      },
      {
        side: "C",
        account: { byRole: "inventory" },
        amount: "totalMinor",
        dims: "dims",
        label: "Inventory issued to project {{docNumber}}",
      },
    ],
  },
  // PRJ-05 (GT-PRJ-1 Ind AS 115 Cost-to-Cost POC): Accrual or Reversal vs Unbilled Revenue
  {
    tenantId: "*",
    eventType: "projects.revenue.recognised",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "direction == 'accrual'",
        account: { fromPayload: "unbilledAccountId" },
        partner: "partnerId",
        amount: "absDeltaMinor",
        dims: "dims",
        label: "Unbilled contract asset {{docNumber}}",
      },
      {
        side: "C",
        when: "direction == 'accrual'",
        account: { byRole: "default_revenue" },
        amount: "absDeltaMinor",
        dims: "dims",
        label: "Contract revenue POC accrual {{docNumber}}",
      },
      {
        side: "D",
        when: "direction == 'reversal'",
        account: { byRole: "default_revenue" },
        amount: "absDeltaMinor",
        dims: "dims",
        label: "Contract revenue POC reversal {{docNumber}}",
      },
      {
        side: "C",
        when: "direction == 'reversal'",
        account: { fromPayload: "unbilledAccountId" },
        partner: "partnerId",
        amount: "absDeltaMinor",
        dims: "dims",
        label: "Unbilled contract asset reversal {{docNumber}}",
      },
    ],
  },
  // PRJ-05: Clear residual contract asset or liability on project close
  {
    tenantId: "*",
    eventType: "projects.project.closed",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        when: "direction == 'clear_asset'",
        account: { byRole: "default_revenue" },
        amount: "absResidualMinor",
        dims: "dims",
        label: "Close contract asset {{docNumber}}",
      },
      {
        side: "C",
        when: "direction == 'clear_asset'",
        account: { fromPayload: "unbilledAccountId" },
        amount: "absResidualMinor",
        dims: "dims",
        label: "Clear unbilled asset {{docNumber}}",
      },
      {
        side: "D",
        when: "direction == 'clear_liability'",
        account: { byRole: "customer_advance" },
        partner: "partnerId",
        amount: "absResidualMinor",
        dims: "dims",
        label: "Clear contract liability {{docNumber}}",
      },
      {
        side: "C",
        when: "direction == 'clear_liability'",
        account: { byRole: "default_revenue" },
        amount: "absResidualMinor",
        dims: "dims",
        label: "Recognise closing contract balance {{docNumber}}",
      },
    ],
  },
  // PRJ-09 (GT-PRJ-2): Onerous contract expected loss provision
  {
    tenantId: "*",
    eventType: "projects.loss.provided",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { fromPayload: "lossExpenseAccountId" },
        amount: "lossMinor",
        dims: "dims",
        label: "Expected loss on onerous contract {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "provisionAccountId" },
        amount: "lossMinor",
        dims: "dims",
        label: "Onerous contract provision {{docNumber}}",
      },
    ],
  },
  {
    tenantId: "*",
    eventType: "projects.loss.reversed",
    version: 1,
    active: true,
    journal: "PRJ",
    amountUnit: "minor",
    lines: [
      {
        side: "D",
        account: { fromPayload: "provisionAccountId" },
        amount: "lossMinor",
        dims: "dims",
        label: "Unwind onerous contract provision {{docNumber}}",
      },
      {
        side: "C",
        account: { fromPayload: "lossExpenseAccountId" },
        amount: "lossMinor",
        dims: "dims",
        label: "Reverse onerous contract expected loss {{docNumber}}",
      },
    ],
  },
];

export async function ensureDefaultPostingRules(session: ClientSession | null = null): Promise<void> {
  if (typeof PostingRule.bulkWrite !== "function") return;
  await PostingRule.bulkWrite(
    DEFAULT_POSTING_RULES.map((rule) => ({
      updateOne: {
        filter: { tenantId: rule.tenantId, eventType: rule.eventType, version: rule.version },
        update: { $setOnInsert: rule },
        upsert: true,
      },
    })),
    { session: session ?? undefined, ordered: false },
  ).catch((err) => {
    if ((err as { code?: number })?.code !== 11000) throw err;
  });
}

