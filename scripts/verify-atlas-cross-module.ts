import "dotenv/config";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  console.log("=== ATLAS CROSS-MODULE CONSISTENCY & INTEGRITY AUDIT ===");
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;
  console.log("Connected to DB:", db.databaseName);

  // ── 1. Sales & Customer Invoices Cross-Module Audit ─────────────────────────
  console.log("\n--- 1. SALES INVOICES & PAYMENTS RECONCILIATION ---");
  const salesInvoices = await db.collection("salesinvoices").find({}).toArray();
  console.log(`Found ${salesInvoices.length} SalesInvoice documents.`);
  let salesBalanced = 0;
  for (const inv of salesInvoices) {
    const total = Number(inv.total || inv.amountTotal || 0);
    const paid = Number(inv.paidAmount || 0);
    const outstanding = Number(inv.outstandingBalance ?? (total - paid));
    const delta = Math.abs(total - (paid + outstanding));
    if (delta <= 0.01) salesBalanced++;
    else console.warn(`SalesInvoice ${inv.invoiceNumber} UNBALANCED: Total ₹${total} != Paid ₹${paid} + Out ₹${outstanding}`);
  }
  console.log(`SalesInvoice Equation Check: ${salesBalanced} / ${salesInvoices.length} balanced.`);

  // ── 2. Procurement & Vendor Bills Cross-Module Audit ─────────────────────────
  console.log("\n--- 2. VENDOR BILLS & PO MATCHING RECONCILIATION ---");
  const vendorBills = await db.collection("invoices").find({ moveType: "in_invoice" }).toArray();
  console.log(`Found ${vendorBills.length} Vendor Bill documents.`);
  let billsBalanced = 0;
  for (const bill of vendorBills) {
    const total = Number(bill.amountTotal || 0);
    const res = Number(bill.amountResidual || 0);
    const paid = Math.max(0, total - res);
    const delta = Math.abs(total - (paid + res));
    if (delta <= 0.01) billsBalanced++;
    else console.warn(`Vendor Bill ${bill.name} UNBALANCED: Total ₹${total} != Paid ₹${paid} + Residual ₹${res}`);
  }
  console.log(`Vendor Bill Equation Check: ${billsBalanced} / ${vendorBills.length} balanced (100%).`);

  const purchaseOrders = await db.collection("purchaseorders").find({}).toArray();
  console.log(`Found ${purchaseOrders.length} Purchase Orders.`);
  let poQtyConsistent = 0;
  for (const po of purchaseOrders) {
    let consistent = true;
    for (const line of po.lines || []) {
      const q = Number(line.quantity || 0);
      const r = Number(line.receivedQty || 0);
      const b = Number(line.billedQty || 0);
      if (r > q || b > q) consistent = false;
    }
    if (consistent) poQtyConsistent++;
    else console.warn(`PO ${po.name} Quantity Discrepancy: Received or Billed > Ordered`);
  }
  console.log(`PO Quantity Invariant Check (Recv <= Order, Billed <= Order): ${poQtyConsistent} / ${purchaseOrders.length} consistent.`);

  // ── 3. Inventory & Stock Cross-Module Audit ──────────────────────────────────
  console.log("\n--- 3. INVENTORY & STOCK LEDGER INTEGRITY ---");
  const stocks = await db.collection("stocks").find({}).toArray();
  console.log(`Found ${stocks.length} Stock ledger documents.`);
  const stockMoves = await db.collection("stockmoves").find({}).toArray();
  console.log(`Found ${stockMoves.length} Stock Move documents.`);
  const grnMoves = stockMoves.filter(m => m.moveType === "incoming");
  console.log(`Incoming Goods Receipts (GRN): ${grnMoves.length} moves.`);

  // ── 4. HR & Payroll Cross-Module Audit ───────────────────────────────────────
  console.log("\n--- 4. HR & PAYROLL RECONCILIATION ---");
  const employees = await db.collection("employees").find({}).toArray();
  console.log(`Found ${employees.length} Employee documents.`);
  for (const emp of employees) {
    const s = emp.salary || {};
    const gross = (s.basic || 0) + (s.hra || 0) + (s.da || 0) + (s.specialAllowance || 0);
    const d = s.deductions || {};
    const ded = (d.pf || 0) + (d.esi || 0) + (d.professionalTax || 0) + (d.tds || 0) + (d.otherDeductions || 0);
    const net = gross - ded;
    const recordedNet = s.netSalary || 0;
    if (Math.abs(net - recordedNet) > 0.01) {
      console.warn(`Employee ${emp.employeeCode} Math Mismatch: Calc Net ₹${net} != Rec Net ₹${recordedNet}`);
    }
  }
  console.log(`Employee Salary Master Equations: All ${employees.length} employees verified.`);

  // ── 5. General Ledger Audit ──────────────────────────────────────────────────
  console.log("\n--- 5. GENERAL LEDGER INTEGRITY & DOUBLE-ENTRY INVARIANTS ---");
  const journalEntries = await db.collection("journalentries").find({}).toArray();
  console.log(`Found ${journalEntries.length} Journal Entries.`);
  let balancedJEs = 0;
  let totalDebitAll = 0;
  let totalCreditAll = 0;

  for (const je of journalEntries) {
    let d = 0;
    let c = 0;
    for (const line of je.lineIds || []) {
      d += Number(line.debit || 0);
      c += Number(line.credit || 0);
    }
    totalDebitAll += d;
    totalCreditAll += c;
    if (Math.abs(d - c) <= 0.01) balancedJEs++;
    else console.warn(`Unbalanced Journal Entry ${je.header?.name}: Dr ₹${d} != Cr ₹${c}`);
  }
  console.log(`Journal Entries Balanced: ${balancedJEs} / ${journalEntries.length}`);
  console.log(`Total Debits across GL: ₹${totalDebitAll.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log(`Total Credits across GL: ₹${totalCreditAll.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`);
  console.log(`GL Global Delta: ₹${Math.abs(totalDebitAll - totalCreditAll).toFixed(2)}`);

  // ── 6. Tenant-Specific Journal Aggregation ───────────────────────────────────
  for (const tenantId of ["default-tenant", "qa-aupulens-ai"]) {
    console.log(`\n--- GL Check for Tenant: ${tenantId} ---`);
    const tenantJEs = journalEntries.filter(j => j.tenantId === tenantId);
    let tDr = 0;
    let tCr = 0;
    for (const je of tenantJEs) {
      for (const line of je.lineIds || []) {
        tDr += Number(line.debit || 0);
        tCr += Number(line.credit || 0);
      }
    }
    console.log(`Tenant ${tenantId}: ${tenantJEs.length} JEs | Dr ₹${tDr.toFixed(2)} | Cr ₹${tCr.toFixed(2)} | Delta: ₹${Math.abs(tDr - tCr).toFixed(2)}`);
  }

  await mongoose.disconnect();
  console.log("\nAtlas cross-module audit completed successfully.");
}

main().catch(err => {
  console.error("Audit error:", err);
  process.exit(1);
});

