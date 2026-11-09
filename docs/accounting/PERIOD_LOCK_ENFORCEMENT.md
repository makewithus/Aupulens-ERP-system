# Accounting Period-Lock Enforcement (C-20, P1-04)

**Date:** 2026-11-09 · **Status:** all 7 path groups enforced and DB-verified. D-10 was decided by the owner (option b) on 2026-11-09.

## Existing mechanism (unchanged)
- **Helper:** `assertTransactionNotLocked(tenantId, module, date)` in `lib/accounting/transactionLock.ts`. It throws `TransactionLockError` when `date` is on or before an active lock for `module` **or** the tenant's `all` lock. A missing or invalid date passes, which is the existing behaviour.
- **Categories** (`TRANSACTION_LOCK_MODULE`), as described on `/finance/accounting/transaction-locking`:

| Category | Covers (on-screen description) |
|---|---|
| `sales` | invoices, sales receipts, credit notes |
| `purchases` | bills, expenses, purchase orders |
| `banking` | bank transactions, reconciliations |
| `accountant` | manual journal entries |
| `all` | freezes all transactions at once |

- **Already enforced before P1-04:** finance invoices and bills (document date), manual journals (create, edit, delete), bank reconcile, the GST ledger, and the AI Runtime write tools.

## Mapping implemented in P1-04
| Path | Code | Category | Date checked | Where |
|---|---|---|---|---|
| Sales invoice post, reclass, reversal (cancel) | `postSalesInvoiceJournal`; callers `POST/PATCH /api/sales/invoices`, `lib/sales/quoteInvoice.ts` | sales | invoice date; on edit, also the **original** invoice date | Inside the function, after the "nothing changed" return, before any write |
| Customer payment post, reclass, void | `postCustomerPaymentJournal`; callers `POST/PATCH /api/sales/payments`, 3 import routes, mark-fully-paid | sales ("sales receipts") | payment date | Inside the function, plus up front in `PATCH /api/sales/payments/[id]` on the original and new dates, because that route reverses invoice allocations before posting |
| Mark-fully-paid system payment | `settleInvoiceShortfallWithSystemPayment` | sales | payment date | Before a payment number is taken or a payment created |
| Invoice and bill payments | `postInvoicePayment`; callers `PATCH /api/finance/invoices/[id]` and `/bills/[id]` | `out_invoice` → sales, `in_invoice` → purchases (`lockModuleForMoveType`, the same split the finance routes already use) | payment date | Inside the function, plus up front in both routes, before the bill itself may be posted |
| Expense posting | `PATCH /api/finance/expenses/[id]` (approved → posted) | purchases | expense date and the posting date the journal gets (today) | Before the journal is created |
| Journal reversal | `POST /api/finance/journal-entries/[id]/reverse` | accountant (as the journal-entry routes apply) | the reversal date (today) | Before the reversal is created. Reversing a closed-period entry into an open period stays allowed: it's the documented correction path |

**Response conventions kept:**
- Finance routes return `403 { error }`, like their existing lock checks.
- The sales payment route's up-front check returns `403 { success: false, message }`.
- A lock raised inside a posting function surfaces through each caller's existing posting-error path (`400`), which already rolls back: the new invoice or payment is deleted, or nothing is saved.

**Not changed:** posting calculations, journal dates, schemas, permissions, and the paths below.

## D-10 paths (owner-approved option b, 2026-11-09)
| Path | Code | Category | Date checked | Where |
|---|---|---|---|---|
| Stock receipt (`incoming`) | `postStockMoveAccounting` (`lib/accounting/inventory.ts`, `stockMoveLockModule`) | purchases | the move's effective date (the journal date) | Inside the function, after the already-posted and `internal` (no journal) returns, before the journal. The route maps the refusal to 403 |
| Stock delivery (`outgoing`) | same | sales | same | same |
| Stock adjustment | same | accountant | same | same |
| Payroll accrual (approve) and payroll payment (disburse) | `PATCH /api/hr/payroll/[id]` | accountant | today (the date both journals get) | At the start of each step, before any account is created or journal written; the payroll keeps its status |
| Asset depreciation | `POST /api/finance/assets/compute` | accountant | today (the journal date) | Before the journal |

**Consequence to know (no code change):** a stock move executed before a period was locked, whose accounting step is attempted after the lock, can't be posted. It stays at "valuation updated" until the lock is lifted or moved. This is the lock working as intended (its journal would be dated in the closed period), but users may see moves stuck at that step.

**"Posted to GL" step of payroll:** only stamps journals already created and posted (status and timestamp). It moves no amounts, so it isn't lock-checked.

## Tests
`tests/accounting/periodLockPostingPaths.testdb.test.ts` (26 tests, real disposable DB; 10 of them added for D-10: stock by move type, payroll approve and disburse, depreciation). It covers:
- locked versus open periods;
- the right category, and that another category doesn't block;
- the `all` lock;
- an original invoice date in a locked period;
- an unchanged invoice still being a no-op;
- a void refused before invoices are touched;
- mark-fully-paid creating nothing;
- a bill payment refused with no orphan bill journal;
- expenses;
- reversals refused and allowed.

Each locked case asserts that **nothing was written.**
