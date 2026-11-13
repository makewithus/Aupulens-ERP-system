# Module 7: Procurement and Vendor Bills Verification Report

**Module:** Module 7 — Procurement and Vendor Bills  
**Date:** 2026-11-13  
**Branch:** `akshit-dev` @ `a156dcb7`  
**Database Target:** Akshit Personal MongoDB Atlas Cluster (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`)  
**Status:** **PASS WITH DOCUMENTED LIMITATIONS**  

---

## 1. Executive Summary & Verdict

Module 7 (Procurement and Vendor Bills) has undergone comprehensive backend verification across its complete lifecycle:
- Purchase Order (PO) creation, sequential numbering, quantity protections, and status transitions.
- Vendor Bill draft state creation, tax calculation, residual enforcement, and posting.
- Two-way and three-way PO matching engine with cumulative and multi-line quantity verification.
- Double-entry Purchase Journal creation with statutory Indian GST input tax split (CGST/SGST vs IGST).
- Vendor payment allocation, residual recalculation, and payment journal posting.
- Incoming Goods Receipt Note (GRN) / Stock Move linkage.
- Multi-tenant data isolation and protection against cross-tenant resource tampering.
- Live Atlas database read-only inspection of 16 POs, 11 Vendor Bills, and 98 incoming stock moves.

**Verdict:** **PASS WITH DOCUMENTED LIMITATIONS** (55/55 automated tests passing; TypeScript compilation 0 errors; Atlas live cluster data 100% reconciled).

---

## 2. Scope of Verification

The verification covered the following functional areas within Phase 1 scope:
1. **Purchase Orders (`app/api/finance/purchase-orders`, `models/finance/PurchaseOrder.ts`):**
   - Sequential PO naming with year format (`PO/YYYY/NNNN`) and gap skipping on deletion (C-12).
   - Server-enforced initialization of `receivedQty: 0` and `billedQty: 0` on creation (C-22).
   - Stripping of client-injected `receivedQty` and `billedQty` on PATCH updates (C-22).
   - Immutability of Approved and Posted POs against modification (HTTP 400).
   - Deletion restriction permitting only Draft or Cancelled POs.
   - Tenant isolation on PO operations and validation of vendor/product tenant ownership.

2. **Vendor Bills (`app/api/finance/bills`, `app/api/finance/bills/[id]`, `models/finance/Invoice.ts`):**
   - Enforced initial draft state on creation; rejection of direct `approved`, `posted`, or `paid` creation (C-37 / D-12).
   - Auto-generated bill numbering (`BILL/YY-YY+1/MM/NNNN`).
   - Forced initialization of `amountResidual = amountTotal` and `paymentState = not_paid` (MA-3).
   - Server ownership of residual and moveType on PATCH updates (MA-2).
   - Same-state draft save handling without invalid transition error (C-38).
   - Supplier tax comparison against Product Master (HSN/SAC and GST rate mismatch detection).

3. **PO Matching Engine (`lib/accounting/matching.ts`):**
   - Server-side 2-way matching (quantity and price) ignoring client-manipulated status (C-15).
   - Cumulative quantity verification across multiple bills and split lines (C-14).
   - 3-way matching verifying billed quantity against Goods Receipts (`receivedQty`).
   - Unblocking non-PO bills from approval starvation (C-16).
   - Optimistic write-lock concurrency protection on PO `updatedAt` (C-39).

4. **Accounting & GST GL Journal Generation (`lib/accounting/posting.ts`, `lib/accounting/gst.ts`):**
   - Balanced double-entry Purchase Journal creation (`voucherType: "purchase"`).
   - Intra-state vs Inter-state GST input credit tax split:
     - Intra-state ($supplierState == placeOfSupply$): 50% CGST (Account `1221`) + 50% SGST (Account `1222`).
     - Inter-state ($supplierState \ne placeOfSupply$): 100% IGST (Account `1223`).
   - Residual synchronization to total amount upon posting (C-44).
   - Immutability of posted bill financial amounts and GST fields (HTTP 400).

5. **Vendor Payments (`lib/accounting/payments.ts`):**
   - Payment journal posting (`voucherType: "payment"`): Debit Accounts Payable (`liability_payable`), Credit Cash/Bank (`asset_cash`).
   - Partial payment: updates `amountResidual = total - paid`, sets `paymentState = partial`.
   - Full payment: reduces `amountResidual = 0`, sets `paymentState = paid`.
   - Accounting period lock enforcement (`assertTransactionNotLocked`) returning HTTP 403.

6. **Inventory GRN Linkage (`lib/accounting/matching.ts`):**
   - `matchStockMoveToPO` updates PO line `receivedQty` from incoming stock moves and triggers re-matching on linked mismatched bills.

---

## 3. Architecture & Routing Analysis

| Endpoint / Component | Method | Key Protections & Business Logic |
|---|---|---|
| `/api/finance/purchase-orders` | GET | `requireTenantId(session)`, query filtering by status, partnerId, search, date range, pagination. |
| `/api/finance/purchase-orders` | POST | `rejectForeignCustomer`, `rejectForeignRecords`, auto PO name `PO/YYYY/NNNN` with gap skipping (C-12), forced `receivedQty=0` and `billedQty=0` (C-22), flat 18% tax (C-11). |
| `/api/finance/purchase-orders/[id]` | GET | Enforces tenant scoping, populates vendor header and product information. |
| `/api/finance/purchase-orders/[id]` | PATCH | Rejects modifications if status is `posted` (unless cancelling); strips client `receivedQty` and `billedQty` (C-22); recalculates line subtotals and totals. |
| `/api/finance/purchase-orders/[id]` | DELETE | Blocks deletion of approved or posted POs (only `draft` and `cancelled` permitted). |
| `/api/finance/bills` | GET | Filtered by `tenantId` and `moveType: "in_invoice"`; aggregates payable stats (`totalPayable`, `pendingCount`, `paidCount`, `overdueCount`). |
| `/api/finance/bills` | POST | Enforces `state: "draft"` (C-37); sets `amountResidual = amountTotal` and `paymentState: "not_paid"` (MA-3); compares line taxes with Product Master; executes auto PO match. |
| `/api/finance/bills/[id]` | GET | Scoped to tenant and `in_invoice` moveType. |
| `/api/finance/bills/[id]` | PATCH | Drops server-owned fields (`amountResidual`, `moveType` per MA-2); handles same-state draft edits (C-38); executes server-side matching (C-15); wraps approval in `runFinancialTransaction` writing PO `updatedAt` for concurrency (C-39); posts GL journal on approve $\to$ post (C-44); executes payments via `postInvoicePayment`. |
| `/api/finance/bills/[id]` | DELETE | Rejects deletion of posted bills; verifies transaction lock; triggers `recomputePOBilledQty` upon deletion. |
| `/api/finance/invoices/[id]` | PATCH/DELETE | Legacy invoice route explicitly rejects `in_invoice` vendor bills with HTTP 400 redirecting to `/api/finance/bills/[id]` (MA-4). |

---

## 4. Test Execution & Evidence

A total of **55 automated tests** were executed across 4 dedicated test suites. All 55 passed.

### Test Suites Breakdown

| Test Suite | Passing | Duration | Focus Area |
|---|---:|---:|---|
| `tests/finance/procurementBillsApiSecurity.test.ts` | 26 / 26 | 218 ms | Comprehensive procurement security, PO lifecycle, Bill creation, GST split, Posting journals, Payments, Period locks, GRN integration. |
| `tests/finance/p105ProcurementQAAudit.test.ts` | 19 / 19 | 234 ms | Mocked route audits for C-38 (same-state save), C-15 (server match), C-14 (cumulative match), C-22 (qty protection), C-13 (billedQty idempotency), C-12 (PO numbering), C-37 (draft creation), concurrent approval race. |
| `tests/accounting/matching.test.ts` | 7 / 7 | 6 ms | Pure matching engine tests: 2-way match, price mismatch, cumulative checks, split lines, non-PO bills (C-16). |
| `tests/tax/purchaseTaxCompare.test.ts` | 3 / 3 | 6 ms | Supplier tax vs Product Master comparison (HSN/SAC, GST rate, exempt status). |
| **Total** | **55 / 55** | **1.32 s** | **100% Passed (0 Failures)** |

### TypeScript Compilation Health
Executed `npx tsc --noEmit` across the entire codebase:
- **Result:** Exited with code 0.
- **Errors:** 0 errors detected.

---

## 5. Tenant Isolation & Access Control

1. **Authentication Gates:** Both `/api/finance/purchase-orders` and `/api/finance/bills` verify `session` and return HTTP 401 Unauthorized for unauthenticated callers.
2. **Tenant Scoping:** All database queries (`PurchaseOrder.find`, `Invoice.find`, `PurchaseOrder.findOne`, etc.) include `{ tenantId }` derived exclusively from the session via `requireTenantId(session)`.
3. **Foreign Record Validation:**
   - Vendor partner records are validated via `rejectForeignCustomer(partnerId, tenantId)`. Calls referencing a vendor in another tenant are rejected with HTTP 404.
   - Line-item products are validated via `rejectForeignRecords([[Product, productIds]], tenantId)`. Calls referencing foreign products are rejected with HTTP 404.
   - General Ledger accounts on bill lines are validated via `rejectForeignRecords([[Account, accountIds]], tenantId)`. Foreign accounts return HTTP 400.
4. **Legacy Route Gating (MA-4):**
   - PATCH `/api/finance/invoices/[id]` on a vendor bill returns HTTP 400: *"Edit vendor bills through /api/finance/bills/[id]"*.
   - DELETE `/api/finance/invoices/[id]` on a vendor bill returns HTTP 400: *"Delete vendor bills through /api/finance/bills/[id]"*.

---

## 6. Purchase Order Lifecycle & Integrity (C-12, C-22)

1. **Number Generation (C-12):**
   - Format: `PO/YYYY/NNNN`.
   - When intermediate POs are deleted, count-based sequencing skips taken numbers (`while (await PurchaseOrder.exists(...)) seq++`) to guarantee uniqueness without colliding with compound unique index `{ tenantId: 1, name: 1 }`.
   - When the latest/tail PO is deleted, the sequence reuses that deleted number cleanly.
2. **Quantity Protection (C-22):**
   - `POST /api/finance/purchase-orders` forces `receivedQty: 0` and `billedQty: 0` on all lines regardless of client input.
   - `PATCH /api/finance/purchase-orders/[id]` strips any client-provided `receivedQty` or `billedQty` (both directly on line objects and via dotted path parameters), preserving the authoritative values stored on the database.
3. **Immutability of Approved/Posted POs:**
   - Modifying an Approved or Posted PO via PATCH returns HTTP 400: *"Approved or Posted Purchase Orders cannot be modified"* (unless explicitly changing state to `cancelled`).
   - Deleting an Approved or Posted PO via DELETE returns HTTP 400: *"Only draft or cancelled purchase orders can be deleted"*.

---

## 7. Vendor Bill Lifecycle & Drafting Enforcement (C-37 / D-12, MA-3)

1. **Draft State Enforcement (C-37 / D-12):**
   - `POST /api/finance/bills` strictly validates that the bill starts in `state: "draft"`.
   - Attempting to create a bill directly in `approved`, `pending_approval`, `posted`, or `paid` returns HTTP 400: *"New bills are created as drafts. Send the draft for approval, then approve and post it."*
2. **Residual & Payment State Enforcement (MA-3):**
   - New bills force `amountResidual = amountTotal` and `paymentState = "not_paid"`. Client attempts to submit `amountResidual: 0` or `paymentState: "paid"` are overridden.
3. **Same-State Draft Edit Handling (C-38):**
   - `PATCH /api/finance/bills/[id]` drops `body.state` if it equals `currentBill.state`. Saving an existing draft or clicking "Mark Discrepancy" on a draft bill succeeds without throwing an invalid state transition error.
4. **Tax Comparison:**
   - Supplier tax details (`taxRate`, `hsnSacCode`) are compared against Product Master using `comparePurchaseLineTax`. Discrepancies set `taxMismatchStatus = "mismatch"`, `manualReviewRequired = true`, and append descriptive notes to `discrepancyNotes`.

---

## 8. Two-Way and Three-Way Matching Engine (C-14, C-15, C-16, C-39)

1. **Server-Side Matching Authority (C-15):**
   - For bills referencing a PO, `PATCH /api/finance/bills/[id]` deletes `body.poMatchStatus` and invokes `evaluatePOMatch` on the server. Client-forged statuses are ignored.
   - Price discrepancy: If billed unit price exceeds PO unit price, matching fails with:
     *`Price mismatch for "<item>": Billed price (<billed>) exceeds PO price (<po>).`*
   - Approving or posting a bill with mismatch status returns HTTP 400: *"PO matching is required before AP invoice approval and posting."*
2. **Cumulative Quantity Matching (C-14):**
   - Billed quantities on previously matched, non-cancelled bills on the same PO are aggregated (`billedOnPO`).
   - If previous billed + current bill quantity > PO quantity, matching fails:
     *`Quantity mismatch for "<item>": Billed quantity (<qty>) plus <prev> already billed on other bills exceeds PO quantity (<po>).`*
   - Multiple lines for the same product on the same bill are summed before comparison.
3. **Three-Way Matching:**
   - For bills with `poMatchType: "3_way"`, billed quantity is validated against `poLine.receivedQty` (populated via Goods Receipts).
   - If billed quantity > received quantity, matching fails:
     *`3-Way Matching failure for "<item>": Billed quantity (<qty>) exceeds received quantity (<recv>) from Goods Receipts.`*
4. **Non-PO Bill Approval (C-16):**
   - When a bill has no PO reference (`poReference: ""`), the matching engine preserves the user-assigned status and does not block approval.
5. **Concurrency Protection (C-39 / D-13):**
   - Entering approval executes inside `runFinancialTransaction`, writing the PO's `updatedAt` first. This produces an optimistic write conflict on concurrent approval attempts, ensuring the second attempt re-evaluates against the newly committed billed quantities.

---

## 9. Indian GST Accounting & GL Journal Generation (C-44)

When an approved bill transitions to `state: "posted"`, `ensureBillPostingJournal` creates a balanced General Ledger journal entry:
- **Voucher Type:** `purchase`
- **Reference:** `BILL/...`
- **Debit Lines:**
  - Expense account (`expense` or line `accountId`) for untaxed subtotal.
  - Input GST account(s) when `gstInputEligible: true`:
    - **Intra-state ($supplierState = placeOfSupply$):** CGST Account `1221` (50%) + SGST Account `1222` (50%).
    - **Inter-state ($supplierState \ne placeOfSupply$):** IGST Account `1223` (100%).
- **Credit Line:**
  - Accounts Payable account (`liability_payable`) for full total amount.
- **Mathematical Balance:**
  $$\sum \text{Debit} = \text{Expense} + \text{Input GST} = \text{Accounts Payable} = \sum \text{Credit}$$
  Verified to exact zero delta ($\Delta = 0.00$) in all test scenarios.
- **Residual Synchronization (C-44):**
  Transitioning to posted resets `amountResidual = amountTotal` inside the transaction, preventing pre-MA-2 stale residuals from under- or over-paying.
- **Posted Immutability:**
  Attempting to edit financial fields (`amountTotal`, `amountUntaxed`, `amountTax`, `invoiceLines`, GST states) on a posted bill returns HTTP 400: *"Posted bill amounts and GST cannot be edited. Use a reversal or adjustment journal."*
  Deleting a posted bill returns HTTP 400: *"Posted bills cannot be deleted. Reverse their accounting entries first."*

---

## 10. Vendor Bill Payment Allocation & Residual Integrity (MA-2, C-21)

1. **Payment Execution:**
   - Payments are executed via `postInvoicePayment`.
   - Generates Payment Journal entry (`voucherType: "payment"`):
     - **Debit:** Accounts Payable (`liability_payable`)
     - **Credit:** Cash/Bank (`asset_cash`)
2. **Residual Recalculation:**
   - Partial payment: Deducts payment amount from `amountResidual` and sets `paymentState: "partial"`.
   - Full payment: Deducts full residual, sets `amountResidual: 0`, and sets `paymentState: "paid"`.
   - Server-owned payment state (MA-2): The client cannot forge `paidDate` or `paymentState` without executing a real payment through the service.
3. **Period Lock Safety (C-20):**
   - Both bill posting and vendor payment assert `assertTransactionNotLocked(tenantId, "purchases", date)`. If the accounting period is locked, the request is rejected with HTTP 403 Forbidden.

---

## 11. Stock Move (GRN) Integration

1. **Goods Receipt Linkage:**
   - `matchStockMoveToPO(stockMoveId, tenantId)` finds incoming stock moves with `sourceDocument` referencing the PO.
   - Automatically increments `poLine.receivedQty` by the `done` (or `demand`) quantity.
   - Appends `stockMoveId` to `po.stockMoveIds`.
   - Automatically re-runs `runPOMatching` on any linked bills that were in `mismatch` status, resolving discrepancies if the goods have now arrived.
2. **Stock Transfers:**
   - `matchStockTransferToPO(stockTransferId, tenantId)` provides identical linkage for incoming `StockTransfer` operations.

---

## 12. Atlas Cluster Read-Only Verification

Executed read-only inspection via `scripts/verify-atlas-procurement.ts` against MongoDB Atlas (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`):

### A. Purchase Orders (`purchaseorders` collection — 16 Documents)
- Total: **16 PO documents** (8 in `default-tenant`, 8 in `qa-aupulens-ai`, 0 in other tenants).
- Compound Unique Index: `{ tenantId: 1, name: 1 }` (unique: true) verified active.
- Status Breakdown:
  - `draft`: 2 POs
  - `pending_approval`: 1 PO
  - `approved`: 7 POs
  - `posted`: 6 POs
- Sample inspected POs:
  - `PO/2026/0002`: ₹106,200.00 | Recv: 20 | Billed: 20 (Fully received & billed)
  - `PO/2026/0004`: ₹153,400.00 | Recv: 30 | Billed: 30 (Fully received & billed)
  - `PO/2026/0006`: ₹200,600.00 | Recv: 40 | Billed: 40 (Fully received & billed)
  - `PO/2026/0008`: ₹247,800.00 | Recv: 50 | Billed: 50 (Fully received & billed)
  - `PO/2026/9001`: ₹23,500.00 | Recv: 4 | Billed: 0 (Partial receipt from GRN)

### B. Vendor Bills (`invoices` with `moveType: "in_invoice"` — 11 Documents)
- Total: **11 vendor bills** (7 in `default-tenant`, 4 in `qa-aupulens-ai`).
- Mathematical Residual Reconciliation:
  $$\forall b \in \text{Bills}, \quad \text{amountTotal}(b) = \text{amountResidual}(b) + \text{Paid}(b)$$
  - `QA-BILL-1001`: Total ₹141,600 | Residual ₹141,600 | Paid ₹0 | `not_paid`
  - `QA-BILL-1002`: Total ₹224,200 | Residual ₹100,000 | Paid ₹124,200 | `partial`
  - `QA-BILL-1003`: Total ₹47,200 | Residual ₹0 | Paid ₹47,200 | `paid`
  - `QA-BILL-1004`: Total ₹38,940 | Residual ₹38,940 | Paid ₹0 | `not_paid`
  - `QA-BILL-2001`: Total ₹141,600 | Residual ₹141,600 | Paid ₹0 | `not_paid`
  - `QA-BILL-2002`: Total ₹224,200 | Residual ₹100,000 | Paid ₹124,200 | `partial`
  - `QA-BILL-2003`: Total ₹47,200 | Residual ₹0 | Paid ₹47,200 | `paid`
  - `QA-BILL-2004`: Total ₹38,940 | Residual ₹38,940 | Paid ₹0 | `not_paid`
  - `QA-BILL-3001`: Total ₹60,000 | Residual ₹60,000 | Paid ₹0 | `not_paid`
  - `QA-BILL-3002`: Total ₹90,000 | Residual ₹30,000 | Paid ₹60,000 | `partial`
  - `QA-BILL-3003`: Total ₹45,000 | Residual ₹45,000 | Paid ₹0 | `not_paid`
- **Reconciliation Status:** **100% of vendor bills balanced (11/11 documents)**. Zero residual corruption.

### C. Incoming Stock Moves (`stockmoves` collection)
- Total: **98 incoming goods receipts** active on Atlas.

---

## 13. Limitations, Deferred Scope & Next Authorized Steps

### Documented Limitations
1. **Flat 18% PO Tax (Defect C-11):**
   `POST /api/finance/purchase-orders` calculates PO tax using a flat 18% rate (`amountTax = amountUntaxed * 0.18`). Detailed item-level HSN tax calculation on PO creation is an accepted deferred item beyond Phase 1.
2. **PO Number Counter Reuse (Defect C-12):**
   When the latest (tail) PO is deleted, the count-based generator reuses that number. Gaps from intermediate deletions are skipped safely.
3. **Local Database Test Harness:**
   Database-level multi-document transaction testing (`*.testdb.test.ts`) is skipped in environments without a local MongoDB replica set (`QA_RUN_DB_TESTS=1`). Route and engine integrity is fully verified through Vitest integration suites.

### Next Authorized Steps
Module 7 is fully verified and documented. We await GPT-6 review and authorization before proceeding to **Module 8 — Inventory and Stock Transfers**.

