/**
 * M1 (§67.8) migration target mapping tables for ACC-07 (`classifyAccounts.ts`):
 * maps legacy `coa-seeder.ts` / `coa-feature-seeder.ts` account names and payroll accounts
 * onto the Indian starting-chart codes (`packs/in/coa/`), and defines the Suspense target
 * for unclassifiable accounts.
 */
import type { AccountClassId } from "./registry";

export const SUSPENSE_CODE = "999910";

export const PAYROLL_NAME_MAP: Array<{ classId: AccountClassId; pattern: RegExp; codes: string[] }> = [
  { classId: "employee_cost", pattern: /\bpf\b|\besi\b|provident/i, codes: ["710210"] },
  { classId: "employee_cost", pattern: /welfare/i, codes: ["710310"] },
  { classId: "employee_cost", pattern: /salar|wage|payroll/i, codes: ["710110"] },
  { classId: "employee_payable", pattern: /salar|wage|payroll/i, codes: ["212110"] },
  { classId: "tax_output", pattern: /statutory deduction|payroll tax|\bpf\b|\besi\b|professional tax/i, codes: ["211410"] },
];

/** Known names from legacy `coa-seeder.ts` / `coa-feature-seeder.ts` mapped onto §67.8 starting-chart codes. */
export const SEEDER_ALIASES: Record<string, Array<{ classId: AccountClassId; codes: string[] }>> = {
  "main cash": [{ classId: "cash", codes: ["110110"] }],
  "petty cash": [{ classId: "cash", codes: ["110110"] }],
  cash: [{ classId: "cash", codes: ["110110"] }],
  "undeposited funds": [{ classId: "cash", codes: ["110110"] }],
  "bank current": [{ classId: "bank", codes: ["110210"] }],
  "accounts receivable": [{ classId: "trade_receivable", codes: ["112110"] }],
  "tds receivable": [{ classId: "tax_input", codes: ["113310"] }],
  "advance tax": [{ classId: "tax_input", codes: ["113320"] }],
  "cgst input tax credit": [{ classId: "tax_input", codes: ["113210"] }],
  "sgst input tax credit": [{ classId: "tax_input", codes: ["113220"] }],
  "igst input tax credit": [{ classId: "tax_input", codes: ["113230"] }],
  "employee advance": [{ classId: "other_receivable", codes: ["113510"] }],
  "stock inventory": [{ classId: "inventory", codes: ["114110", "114230"] }],
  "inventory asset": [{ classId: "inventory", codes: ["114110", "114230"] }],
  stock: [{ classId: "inventory", codes: ["114110", "114230"] }],
  "finished goods": [{ classId: "inventory", codes: ["114230", "114110"] }],
  "raw materials": [{ classId: "inventory", codes: ["114210"] }],
  "work in progress": [{ classId: "inventory", codes: ["114220"] }],
  "accounts payable": [{ classId: "trade_payable", codes: ["210110"] }],
  "tds payable": [{ classId: "tax_output", codes: ["211110"] }],
  "cgst output tax payable": [{ classId: "tax_output", codes: ["211210"] }],
  "sgst output tax payable": [{ classId: "tax_output", codes: ["211220"] }],
  "igst output tax payable": [{ classId: "tax_output", codes: ["211230"] }],
  "goods received not invoiced grni": [{ classId: "accrued_expense", codes: ["212320"] }],
  "goods received not invoiced": [{ classId: "accrued_expense", codes: ["212320"] }],
  unearned: [{ classId: "customer_advance", codes: ["213120", "213110"] }],
  "owner share capital": [{ classId: "share_capital", codes: ["310110", "310210"] }],
  "capital stock": [{ classId: "share_capital", codes: ["310110", "310210"] }],
  "owner equity": [{ classId: "share_capital", codes: ["310110", "310210"] }],
  "owners equity": [{ classId: "share_capital", codes: ["310110", "310210"] }],
  "dividends paid": [{ classId: "dividend", codes: ["319920"] }],
  "opening balance offset": [{ classId: "opening_difference", codes: ["999920"] }],
  "opening balance adjustments": [{ classId: "opening_difference", codes: ["999920"] }],
  sales: [{ classId: "revenue", codes: ["410210", "410110"] }],
  "cost of goods sold": [{ classId: "material_cost", codes: ["510110", "510310"] }],
  "cost of goods sold cogs": [{ classId: "material_cost", codes: ["510110", "510310"] }],
  "cost goods sold": [{ classId: "material_cost", codes: ["510110", "510310"] }],
  "cost goods sold cogs": [{ classId: "material_cost", codes: ["510110", "510310"] }],
  "bank charges": [{ classId: "other_expense", codes: ["619930"] }],
  "bank fees charges": [{ classId: "other_expense", codes: ["619930"] }],
  "rent expense": [{ classId: "other_expense", codes: ["610310"] }],
  "repairs maintenance": [{ classId: "other_expense", codes: ["610510"] }],
  "office supplies": [{ classId: "other_expense", codes: ["610520"] }],
  "advertising marketing": [{ classId: "other_expense", codes: ["610530"] }],
  "travel expense": [{ classId: "other_expense", codes: ["610610"] }],
  "transportation expense": [{ classId: "other_expense", codes: ["610610"] }],
  "consultant expense": [{ classId: "other_expense", codes: ["610720"] }],
  "it internet expenses": [{ classId: "other_expense", codes: ["611010"] }],
  "telephone expense": [{ classId: "other_expense", codes: ["611010"] }],
  "bad debt": [{ classId: "other_expense", codes: ["611310"] }],
  "depreciation expense": [{ classId: "depreciation_expense", codes: ["810110"] }],
  "depreciation amortisation": [{ classId: "depreciation_expense", codes: ["810110"] }],
};

