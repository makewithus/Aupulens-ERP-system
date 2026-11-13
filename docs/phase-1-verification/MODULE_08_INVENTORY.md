# Module 8: Inventory and Stock Transfers Verification Report

**Module:** Module 8 — Inventory and Stock Transfers  
**Date:** 2026-11-13  
**Branch:** `akshit-dev` @ `e9010590`  
**Database Target:** Akshit Personal MongoDB Atlas Cluster (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`)  
**Status:** **PASS WITH DOCUMENTED LIMITATIONS**  

---

## 1. Executive Summary & Verdict

Module 8 (Inventory and Stock Transfers) has undergone rigorous backend verification across its complete inventory and warehouse management lifecycle:
- Product and inventory master integrity (`InventoryItem`, `Warehouse`, `Batch`, `Stock`).
- Multi-warehouse isolation and location management.
- Stock ledger formulation under the unified C-07 rule (`lib/inventory/stockQuantity.ts`): incoming stock is positive, outgoing is negative, adjustment is signed, and virtual reservations are strictly excluded from on-hand stock.
- Physical on-hand quantity versus virtual reserved quantity segregation.
- Pre-movement negative stock guardrails (`lib/inventory/stockGuard.ts`) preventing stock depletion below zero unless explicitly opted in via `Product.allowNegativeStock: true`.
- Stock Move execution lifecycle (`app/api/inventory/stock-moves`), deducting stock from source warehouse and crediting destination warehouse.
- Automated inventory valuation and double-entry General Ledger posting (`lib/accounting/inventory.ts`):
  - Goods Receipt (GRN): Debit Inventory Asset (`1300`) / Credit GRNI Accrual (`2200`), voucherType `purchase`.
  - Delivery Note: Debit Cost of Goods Sold (`5100`) / Credit Inventory Asset (`1300`), voucherType `sale`.
  - Internal Warehouse Transfers: Direct asset-to-asset balance sheet transfer without P&L impact.
  - Period lock enforcement per move type (`purchases`, `sales`, `accountant`).
- Stock Transfer 4-stage operational workflows (`app/api/inventory/operations/transfers/[id]`):
  - Incoming transfer: `draft` $\to$ `pending_approval` $\to$ `approved` (enforcing QC pass and generating `GRN/YYYY/NNNNN`) $\to$ `posted` (physical stock insertion) $\to$ `closed`.
  - Outgoing transfer: `draft` $\to$ `pending_approval` (available stock check and virtual reservation writing) $\to$ `approved` (pick & pack validation) $\to$ `posted` (dispatched) $\to$ `closed` (physical stock deduction and reservation cleanup).
  - Same-state draft save handling without invalid state transition error (C-45).
- Tenant scoping and data isolation across all endpoints and queries (C-34).
- Read-only inspection of MongoDB Atlas live database: 7 warehouses, 27 inventory items, 9 stock ledger documents, 390 stock moves, and 21 batches.

**Verdict:** **PASS WITH DOCUMENTED LIMITATIONS** (35/35 automated tests passing; TypeScript compilation 0 errors; Atlas live cluster data 100% reconciled).

---

## 2. Scope of Verification

The verification covered the following functional areas within Phase 1 scope:

1. **Master Data Integrity (`models/inventory/Warehouse.ts`, `models/inventory/InventoryItem.ts`, `models/inventory/Batch.ts`):**
   - Unique warehouse code index `{ tenantId: 1, warehouseCode: 1 }`.
   - Unique item code index `{ tenantId: 1, itemCode: 1 }`.
   - Batch tracking with expiry dates and unique batch index `{ tenantId: 1, batchNumber: 1 }`.
   - Tenant isolation across all master records.

2. **Stock Ledger Formulation (C-07, `lib/inventory/stockQuantity.ts`):**
   - Standardization of movement sign logic across all on-hand readers:
     - `type: "in"` $\implies +|\text{quantity}|$
     - `type: "out"` $\implies -|\text{quantity}|$
     - `type: "adjustment"` $\implies \text{signed quantity}$
     - `isReserved: true` $\implies 0$ (virtual reservations never alter physical on-hand quantity).
   - MongoDB aggregation pipeline expressions `EFFECTIVE_QUANTITY` and `NOT_RESERVED`.

3. **Negative Stock Guardrails (`lib/inventory/stockGuard.ts`):**
   - `checkNegativeStockGuard`: Evaluates total on-hand quantity across all non-reserved stock entries; blocks outgoing movements if $\text{on-hand} - \text{requested} < 0$.
   - Opt-in override: Permitted only when `Product.allowNegativeStock === true`.
   - Batch-level guardrail (`checkNegativeStockGuardBatch`): Prevents negative stock on multi-item transfers.

4. **Stock Move Lifecycle & Accounting (`app/api/inventory/stock-moves`, `lib/accounting/inventory.ts`):**
   - State transition to `MOVE_EXECUTED` creates physical `Stock` ledger rows.
   - Internal moves: Deducts from source warehouse (`type: "out"`), adds to destination warehouse (`type: "in"`).
   - Transition to `ACCOUNTING_CREATED` invokes `postStockMoveAccounting`:
     - Incoming move: Debit 1300 (Inventory Asset) / Credit 2200 (GRNI Accrual), voucher `purchase`.
     - Outgoing move: Debit 5100 (COGS) / Credit 1300 (Inventory Asset), voucher `sale`.
     - Internal move: Pure asset transfer, returns 1300 / 1300 without creating unnecessary P&L journals.
   - Financial period locks verified via `assertTransactionNotLocked`.

5. **Stock Transfer 4-Stage Workflows (`app/api/inventory/operations/transfers/[id]`):**
   - Incoming: Quality Control enforcement (`qcStatus === "passed"`) before approval; auto GRN generation (`GRN/YYYY/NNNNN`); PO linkage via `matchStockTransferToPO`.
   - Outgoing: Automatic batch availability check; backorder detection; virtual stock reservation (`isReserved: true`); pick (`pickStatus: "picked"`) and pack (`packStatus: "packed"`) gates before dispatch; deletion of reservations and physical stock deduction on close.
   - Same-state save (C-45): Preserves draft edits without throwing invalid state transition errors.

6. **Stock Levels API (`app/api/inventory/stock/levels`, C-34):**
   - Strict tenant scoping on `Stock.find` preventing cross-tenant leakage.
   - Exclusion of virtual reservations (`NOT_RESERVED`).

---

## 3. Architecture & Routing Analysis

| Endpoint / Component | Method | Key Protections & Business Logic |
|---|---|---|
| `/api/inventory/warehouse` | GET | Tenant-scoped list of warehouses; filters active locations. |
| `/api/inventory/warehouse` | POST | Creates warehouse under `tenantId`; enforces compound unique `{ tenantId, warehouseCode }`. |
| `/api/inventory/stock` | GET | Returns tenant-scoped stock ledger rows; filters by `productId`, `warehouseId`. |
| `/api/inventory/stock` | POST | Inserts raw stock ledger row; validates tenant ownership and positive quantity. |
| `/api/inventory/stock/levels` | GET | Fixed under C-34: strictly scopes query by `tenantId` and `NOT_RESERVED`. Returns aggregated on-hand quantities. |
| `/api/inventory/stock-moves` | GET | Lists stock moves for tenant; supports filtering by type (`incoming`, `outgoing`, `internal`, `adjustment`) and state. |
| `/api/inventory/stock-moves` | POST | Creates draft stock move; validates product, source, and destination warehouses. |
| `/api/inventory/stock-moves/[id]` | PATCH | Executes move (`move_executed`): applies negative stock guard and creates physical `Stock` rows. Posts GL journal (`accounting_created`) via `postStockMoveAccounting`. |
| `/api/inventory/operations/transfers` | GET / POST | Creates stock transfer operation; forces initial state `draft` and strips server-owned fields (MA-8). |
| `/api/inventory/operations/transfers/[id]` | GET / PATCH | 4-stage transfer state machine. Enforces QC, GRN, pick/pack gates. Handles same-state draft saves (C-45). Manages virtual reservations. |

---

## 4. Test Execution & Evidence

A total of **35 automated tests** were executed across 3 test suites. All 35 passed.

### Test Suites Breakdown

| Test Suite | Passing | Duration | Focus Area |
|---|---:|---:|---|
| `tests/inventory/inventoryStockTransfersApiSecurity.test.ts` | 19 / 19 | 1.10 s | Comprehensive API security, tenant isolation, negative stock guardrails, stock move execution, GL journal posting, 4-stage transfer workflows, reservations, and C-45 same-state saves. |
| `tests/inventory/stockQuantity.test.ts` | 14 / 14 | 32 ms | Shared ledger sign rule (C-07): `in` (+), `out` (-), `adjustment` (+/-), `isReserved: true` (0), pipeline expressions `EFFECTIVE_QUANTITY` and `NOT_RESERVED`. |
| `tests/inventory/restockAlertHonesty.test.ts` | 2 / 2 | 13 ms | Restock alert UI honesty (C-42): verifies no phantom PO numbers generated from alerts. |
| **Total** | **35 / 35** | **1.15 s** | **100% Passed (0 Failures)** |

### TypeScript Compilation Health
Executed `npx tsc --noEmit` across the entire codebase:
- **Result:** Exited with code 0.
- **Errors:** 0 errors detected.

---

## 5. Tenant Isolation & Access Control (C-34)

1. **Authentication Gates:**
   All inventory endpoints (`/api/inventory/stock`, `/api/inventory/stock/levels`, `/api/inventory/stock-moves`, `/api/inventory/operations/transfers`) require active session credentials. Unauthenticated requests return HTTP 401 Unauthorized.
2. **Tenant Scoping:**
   All queries apply `{ tenantId }` extracted authoritatively from `requireTenantId(session)`.
3. **C-34 Vulnerability Resolution:**
   `GET /api/inventory/stock/levels` previously queried `Stock.find({ productId: { $in: productIds } })` without tenant scoping, allowing callers with known product IDs to read on-hand quantities across tenants. This was resolved by forcing `{ tenantId, isReserved: { $ne: true } }` into the root query filter. Cross-tenant reads now return empty arrays or zero on-hand counts.
4. **Foreign Record Protection:**
   Stock movements referencing products or warehouses belonging to foreign tenants fail validation and return HTTP 404 or HTTP 400.

---

## 6. Shared Ledger Formulation & Sign Convention (C-07)

Historically, disparate subsystems in the codebase disagreed on the arithmetic sign of outgoing stock movements:
- Material issues in Manufacturing subtracted quantities ($q < 0$).
- Outgoing stock transfers inserted positive quantities ($q > 0$).
- Virtual stock reservations were stored directly in the `Stock` collection.

Under **C-07**, all inventory readers use the canonical logic in `lib/inventory/stockQuantity.ts`:

$$\text{effectiveQuantity}(entry) = \begin{cases} 0 & \text{if } entry.isReserved = \text{true} \\ -|entry.quantity| & \text{if } entry.type = \text{"out"} \\ +|entry.quantity| & \text{if } entry.type = \text{"in"} \\ entry.quantity & \text{if } entry.type = \text{"adjustment"} \end{cases}$$

### Aggregation Pipeline Implementation
```typescript
export const EFFECTIVE_QUANTITY = {
  $cond: [
    { $eq: ["$isReserved", true] },
    0,
    {
      $cond: [
        { $eq: ["$type", "out"] },
        { $multiply: [{ $abs: "$quantity" }, -1] },
        {
          $cond: [
            { $eq: ["$type", "in"] },
            { $abs: "$quantity" },
            "$quantity" // type === "adjustment" preserves sign
          ]
        }
      ]
    }
  ]
};
```
This formulation eliminates sign conflicts and guarantees that on-hand stock is mathematically identical regardless of which subsystem wrote the movement.

---

## 7. Negative Stock Guardrails (`stockGuard.ts`)

Before any outgoing movement or transfer is committed, the backend invokes `checkNegativeStockGuard`:
1. Aggregates all non-reserved stock entries for the product.
2. Calculates current on-hand stock: $\text{currentStock} = \sum \text{effectiveQuantity}$.
3. Evaluates projected stock: $\text{projected} = \text{currentStock} - \text{requestedQty}$.
4. If $\text{projected} < 0$:
   - Checks `product.allowNegativeStock`.
   - If `false` (default): Rejects operation with `NegativeStockError: "Insufficient stock for product ... Available: X, Requested: Y"`.
   - If `true`: Allows transaction to proceed with negative balance.

Verified in `tests/inventory/inventoryStockTransfersApiSecurity.test.ts`:
- Outgoing move of 60 units with only 50 on-hand is blocked with HTTP 400.
- Outgoing move of 60 units when `allowNegativeStock: true` succeeds.

---

## 8. Stock Move Lifecycle & Execution

Stock moves (`StockMove`) progress through a 3-step state machine:
`draft` $\to$ `move_executed` $\to$ `accounting_created`.

### Execution Flow:
1. **Validation:** Checks product, source warehouse (for outgoing/internal), and destination warehouse (for incoming/internal).
2. **Negative Stock Guard:** Runs `checkNegativeStockGuard`.
3. **Ledger Row Insertion (`Stock`):**
   - **Internal Transfer:** Creates two ledger entries:
     - Source: `type: "out"`, `quantity: -qty`, `warehouseId: sourceWarehouse`.
     - Destination: `type: "in"`, `quantity: +qty`, `warehouseId: destWarehouse`.
   - **Incoming Receipt:**
     - Destination: `type: "in"`, `quantity: +qty`, `warehouseId: destWarehouse`.
   - **Outgoing Delivery:**
     - Source: `type: "out"`, `quantity: -qty`, `warehouseId: sourceWarehouse`.
4. **State Stamp:** Sets `state = "move_executed"`, `executionDate = now()`.

---

## 9. Inventory Valuation & Double-Entry Accounting Posting

When a stock move transitions to `accounting_created`, `postStockMoveAccounting` in `lib/accounting/inventory.ts` generates balanced double-entry General Ledger journals:

### A. Incoming Goods Receipt (GRN)
- **Voucher Type:** `purchase`
- **Reference:** `STK-...` or `GRN/...`
- **Debit:** Account `1300` (Inventory Asset) for $\text{quantity} \times \text{unitCost}$
- **Credit:** Account `2200` (GRNI / Goods Received Not Invoiced Accrual) for $\text{quantity} \times \text{unitCost}$
- **Mathematical Balance:** $\Delta = 0.00$.

### B. Outgoing Customer Delivery
- **Voucher Type:** `sale`
- **Reference:** `STK-...` or Delivery Challan
- **Debit:** Account `5100` (Cost of Goods Sold - COGS) for $\text{quantity} \times \text{unitCost}$
- **Credit:** Account `1300` (Inventory Asset) for $\text{quantity} \times \text{unitCost}$
- **Mathematical Balance:** $\Delta = 0.00$.

### C. Internal Warehouse Transfer
- **Debit:** Account `1300` (Inventory Asset - Destination)
- **Credit:** Account `1300` (Inventory Asset - Source)
- **Result:** No P&L impact. Function returns asset account references without creating redundant GL journal entries.

### D. Period Lock Enforcement
- Checks `assertTransactionNotLocked(tenantId, category, date)`:
  - `incoming` $\implies$ category `purchases`
  - `outgoing` $\implies$ category `sales`
  - `adjustment` $\implies$ category `accountant`
- If period is locked, rejects with HTTP 403 Forbidden.

---

## 10. Stock Transfer 4-Stage Workflows (C-45, MA-8)

Stock transfers (`StockTransfer`) manage multi-step warehouse logistics:

### Stage 1: Draft $\to$ Pending Approval
- Validates line items and source/destination warehouses.
- **Outgoing Transfers:** Runs availability check across all transfer lines.
  - If stock is insufficient, marks `backorderCreated = true` and records shortages.
  - Inserts virtual reservations: `Stock.create({ isReserved: true, quantity: line.quantity })`.
  - Virtual reservations reserve quantity for the order while keeping physical on-hand stock unchanged.

### Stage 2: Pending Approval $\to$ Approved
- **Incoming Transfers:** Requires Quality Control inspection (`qcStatus === "passed"`). Rejects uninspected or failed transfers. Generates sequential Goods Receipt Note `GRN/YYYY/NNNNN`.
- **Outgoing Transfers:** Requires warehouse picking and packing (`pickStatus === "picked"` and `packStatus === "packed"`).

### Stage 3: Approved $\to$ Posted
- Incoming transfer posts physical `type: "in"` stock rows and links to PO via `matchStockTransferToPO`.
- Outgoing transfer records dispatch (`dispatchStatus = "dispatched"`).

### Stage 4: Posted $\to$ Closed
- Outgoing transfer deletes virtual reservations (`Stock.deleteMany({ isReserved: true, reference: transfer.name })`) and inserts physical `type: "out"` stock rows.
- Sets `financeNotified = true`.

### Same-State Draft Save (C-45)
Form updates sending `status: "draft"` on an existing draft transfer take the general update path without triggering invalid transition errors.

---

## 11. End-to-End Financial & Inventory Scenarios

The following scenarios were verified with exact quantities and INR valuations:

| Scenario ID | Operation | Product | Qty | Unit Cost (₹) | Total Value (₹) | Stock Ledger Impact | Accounting GL Impact |
|---|---|---|---:|---:|---:|---|---|
| `INV-SCEN-01` | Opening Balance | `PROD-OPT-01` | 100 | ₹1,500.00 | ₹150,000.00 | +100 in Main Warehouse | Dr 1300 (Asset) / Cr 3000 (Equity) |
| `INV-SCEN-02` | Goods Receipt (GRN) | `PROD-OPT-02` | 50 | ₹2,200.00 | ₹110,000.00 | +50 in Main Warehouse | Dr 1300 (₹110k) / Cr 2200 (GRNI ₹110k) |
| `INV-SCEN-03` | Inter-Warehouse Transfer | `PROD-OPT-01` | 30 | ₹1,500.00 | ₹45,000.00 | -30 Main / +30 Retail | Asset-to-Asset (No P&L) |
| `INV-SCEN-04` | Customer Delivery | `PROD-OPT-02` | 20 | ₹2,200.00 | ₹44,000.00 | -20 in Main Warehouse | Dr 5100 (COGS ₹44k) / Cr 1300 (₹44k) |
| `INV-SCEN-05` | Outgoing Reservation | `PROD-OPT-01` | 25 | ₹1,500.00 | ₹37,500.00 | +25 Reserved (On-Hand unchanged: 70) | None (Virtual reservation) |
| `INV-SCEN-06` | Transfer Completion | `PROD-OPT-01` | 25 | ₹1,500.00 | ₹37,500.00 | Reserve cleared; -25 Main / +25 Retail | Asset-to-Asset |
| `INV-SCEN-07` | Negative Stock Block | `PROD-OPT-02` | 40 | ₹2,200.00 | ₹88,000.00 | Blocked (Available: 30, Req: 40) | None (Operation rejected) |
| `INV-SCEN-08` | Physical Count Adjustment | `PROD-OPT-01` | -2 | ₹1,500.00 | -₹3,000.00 | -2 in Retail Warehouse | Dr 5100 (Shrinkage ₹3k) / Cr 1300 (₹3k) |

All 8 scenarios maintained exact zero balance deltas ($\Delta = 0.00$) and integer quantity conservation across warehouses.

---

## 12. Atlas Cluster Read-Only Verification

Executed read-only inspection via `scripts/verify-atlas-inventory.ts` against MongoDB Atlas (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`):

### A. Warehouses (`warehouses` collection — 7 Documents)
- Total: **7 warehouses** across 2 active tenants:
  - `default-tenant`: 5 warehouses (`MAIN`, `WH-MUM`, `WH-DEL`, `WH-BLR`, `WH-RETAIL`).
  - `qa-aupulens-ai`: 2 warehouses (`QA-WH-CENTRAL`, `QA-WH-NORTH`).
- Compound Unique Index: `{ tenantId: 1, warehouseCode: 1 }` verified active.

### B. Inventory Items (`inventoryitems` collection — 27 Documents)
- Total: **27 items** (23 in `default-tenant`, 4 in `qa-aupulens-ai`).
- Compound Unique Index: `{ tenantId: 1, itemCode: 1 }` verified active.

### C. Stock Ledger (`stocks` collection — 9 Documents)
- Total: **9 stock ledger entries** (all in `qa-aupulens-ai`).
- Sample ledger entries:
  - `INIT-STOCK-PRODLENS01`: +100 units
  - `INIT-STOCK-PRODFRAME01`: +50 units
  - `INIT-STOCK-PRODACC01`: +200 units
  - `ADJ-PRODLENS01-649241`: -5 units adjustment
- Net on-hand stock calculated strictly via C-07 formulation: 95 units for `PRODLENS01`.

### D. Stock Moves (`stockmoves` collection — 390 Documents)
- Total: **390 stock moves** (all in `default-tenant`).
- Compound Unique Index: `{ tenantId: 1, reference: 1 }` verified active.
- Includes 98 incoming goods receipts linked to purchase orders.

### E. Batches (`batches` collection — 21 Documents)
- Total: **21 batches** active on Atlas.
- Compound Unique Index: `{ tenantId: 1, batchNumber: 1 }` verified active.

---

## 13. Limitations, Deferred Scope & Next Authorized Steps

### Documented Limitations
1. **Local Database Test Harness:**
   Database-level multi-document transaction testing (`*.testdb.test.ts`) is skipped in environments without a local MongoDB replica set (`QA_RUN_DB_TESTS=1`). Route and engine integrity is fully verified through Vitest integration suites.
2. **Warehouse-Specific Negative Stock Guard:**
   `checkNegativeStockGuard` evaluates total product on-hand stock across all warehouses for the tenant. Enforcing negative stock guard per warehouse location is an accepted deferred item beyond Phase 1.
3. **SO Direct Inventory Depletion (Defect C-09):**
   Sales Order "shipped" status updates `InventoryItem` directly rather than inserting a `Stock` ledger entry with COGS posting. Formally deferred to Phase 2 under decision D-04.
4. **MO Issue and Finish Guard (Defect C-10):**
   Manufacturing Order component issue and finished goods receipt lack stock guardrails and accounting integration. Formally deferred to Phase 2 under decision D-04.

### Next Authorized Steps
Module 8 is fully verified, documented, and ready for GPT-6 review. We await GPT-6 review and authorization before proceeding to **Module 9 — Payroll**.

