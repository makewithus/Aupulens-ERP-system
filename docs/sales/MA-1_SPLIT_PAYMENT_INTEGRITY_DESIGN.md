# MA-1: Split Payment Integrity, verified design

**Date:** 2026-11-12 · **Code at:** `akshit-dev` @ `7a6adce7` plus the uncommitted MA-5..MA-8 / C-45 batch (which doesn't touch these files) · **Type:** read-only investigation (code reading only; nothing run, no database, no Git).
**Status (2026-11-12):** design verified; decisions **D-16** (`docs/PROJECT_STATUS.md` §4). **Implemented 2026-11-12 and committed (`706d194c`); DB-verified on a disposable replica set; Preview pending** (§14). SUPERSEDED: "Implementation pending: not started, not tested."

Evidence labels: **[C]** confirmed from source · **[I]** inferred, not proven · **[U]** unknown (needs data or runtime evidence).

## 1. Problem
The sales invoice form's "+ Split Payment" rows are written straight into `SalesInvoice.payments[]`. They create no `Payment` and no receipt journal, so invoice-level outstanding drops while the General Ledger (receivables, cash) doesn't move. The invoice routes also accept the whole `payments` array from the client, so saved rows can be lost, edited or invented.

## 2. Current implementation
| Area | Location | Behaviour |
|---|---|---|
| Form rows | `components/sales/invoices/InvoiceForm.tsx` `addPayment` / `updatePayment` / `removePayment` (≈ lines 348-350) | Rows `{notes, amount, date, mode}`; modes Cash, Bank, UPI. Saved and new rows are equally editable and removable **[C]** |
| Form load | same file, ≈ line 278 | Rebuilds rows as `{notes, amount, date, mode}`: **`paymentId` is dropped** **[C]** |
| Form save | same file, `buildPayload` ≈ line 481 | Sends `payments` (all rows, row `id` stripped) on **every** save, plus `markedFullyPaid` **[C]** |
| Create | `app/api/sales/invoices/route.ts` POST | `new SalesInvoice({...body, …})`, so client `payments` is stored. Saves the invoice, then (issued statuses) optional `settleInvoiceShortfallWithSystemPayment` and `postSalesInvoiceJournal`; on error deletes the journals, the system Payment and the invoice **[C]** |
| Edit | `app/api/sales/invoices/[id]/route.ts` PATCH | `merged = {...existing, ...body}`; status from `resolveInvoiceStatus(merged.payments …)`; `Object.assign(invoice, {...body, …})`, so the client array **replaces** the stored one. Same settle / post / delete-on-error sequence. No guard on moving to draft or cancelled **[C]** |
| Delete | same file, DELETE | Refuses issued, paid or `markedFullyPaid` invoices, or any with Σ payments > 0 **[C]** |
| Allocation helpers | `lib/sales/paymentAllocation.ts` | `validateAllocations`, `validateAllocationAmounts` (outstanding = total − Σ all rows, tolerance 0.005), `applyAllocationsToInvoices` (push `{amount, date, mode, notes, paymentId}`, recompute status, save, `advanceSaleOrderOnInvoicePaid`), `reverseAllocationsOnInvoices` (removes rows by `payments.paymentId`), `settleInvoiceShortfallWithSystemPayment` (lock check → number → `Payment.create` → `postCustomerPaymentJournal` → `payment.save` → push tagged row) **[C]** |
| Receipt journal | `lib/accounting/payments.ts` `postCustomerPaymentJournal` | Diff against `payment.postedSnapshot`; sales lock on `paymentDate`; `ensureChartOfAccounts`; account reads in **`Promise.all`**; `createPostedJournalEntry` **without `tx`** (Dr deposit, Cr receivable); mutates `postedSnapshot`/`journalEntryIds`, caller saves **[C]** |
| Invoice journal | `lib/accounting/salesInvoicePosting.ts` `postSalesInvoiceJournal` | Accepts `tx` and `idempotencyKey`; lock on invoice date and previous date **[C]** |
| Status | `lib/sales/invoiceStatus.ts` `resolveInvoiceStatus` | draft/cancelled as requested → `markedFullyPaid` or Σ ≥ total → paid → past due → overdue → Σ > 0 → partially_paid → saved **[C]** |
| Sale order | `lib/sales/q2cSync.ts` `advanceSaleOrderOnInvoicePaid` | One idempotent `updateMany`, no session **[C]** |
| Numbering | `lib/sales/paymentNumbering.ts` `generatePaymentNumber` → `lib/sales/invoiceNumbering.ts` `getNextSequence` | Atomic `$inc` upsert on `Counter` (unique `{tenantId, key}`); **no session parameter** **[C]** |
| Payments module | `app/api/sales/payments/route.ts` POST, `[id]/route.ts` PATCH (void, edit) | POST: validate → create → journal → save → apply; delete on error. Void: reverse invoice rows **before** the reversing journal. Edit: reverse → journal → re-apply → save **[C]** |
| Transactions | `lib/accounting/financialTransaction.ts` | `runFinancialTransaction` (`withTransaction`, retries transient errors, `afterCommit` once, 503 in production without transactions); `reloadUnchanged` (`updatedAt`; SalesInvoice has timestamps) **[C]** |

## 3. Confirmed bugs (static failure paths)
1. **GL-blind split rows [C].** An inline row is stored without a Payment or receipt journal.
2. **Edits detach real Payments [C].** The form drops `paymentId` on load, re-sends all rows, and the PATCH replaces the array. Afterwards:
   - voiding the Payment in `/sales/payments` removes nothing from the invoice (no `paymentId` match), so the invoice still shows paid while the GL is reversed;
   - editing the Payment there pushes a second tagged row, so the invoice **counts the payment twice**.
3. **Saved rows can be removed or edited from the form [C].** The Payment and its journal remain; the invoice reopens and can be collected again.
4. **Forged rows through the API [C]** (the original MA-1 finding).
5. **A paid invoice can be moved to draft or cancelled [C].** The PATCH zeroes the revenue snapshot, so `postSalesInvoiceJournal` reverses revenue and receivable while the receipt journals stay, leaving a credit balance in receivables.
6. **Non-atomic compensation [C]/[I].** The invoice routes and the Payments module delete what they created on error; a crash between steps leaves partial state **[I]**. Payments-module specifics are follow-up **C-46** (outside MA-1).
7. **Allocation race [I].** `validateAllocationAmounts` runs on a snapshot before any write, so concurrent payments on one invoice can overpay (follow-up C-46).
8. **POS mode lost [C].** `PosBillingDialog` sends `paymentMode`, which isn't in the SalesInvoice schema; its "Marked as Fully Paid" payment uses the default cash account (follow-up **C-47**).
9. **Deposit account type not checked [C].** `resolveDepositAccountForPosting` and Payments POST only check workspace ownership; the UI picker limits to bank/cash.

## 4. Transaction map and session propagation
Today nothing in these flows runs in a transaction.

| # | Write | Session support today | Required for MA-1 |
|---|---|---|---|
| 1 | Invoice number (`getNextSequence`) | No | Stays outside (gaps on aborted attempts already occur today) |
| 2 | Invoice insert / save | Possible (`save({session})`) | Inside the transaction |
| 3 | `postSalesInvoiceJournal` | **Yes (`tx`)** (C-40) | Pass `tx`. Its `ensureChartOfAccounts` stays session-less (idempotent seeding) |
| 4 | Payment number (`generatePaymentNumber`) | No | **Outside**, after the replay check (a counter inside the transaction would serialize every payment in the workspace). Gaps accepted (D-16.4) |
| 5 | `Payment.create` | Possible (`create([doc], {session})`) | Inside |
| 6 | `postCustomerPaymentJournal` | **No `tx`** | Add optional `tx` (to `createPostedJournalEntry`) and optional `journalName`; **make the `Promise.all` reads sequential when `tx` is given** (C-40: no parallel operations on one session). Without `tx` behaviour is unchanged |
| 7 | `payment.save` | Possible | Inside |
| 8 | Invoice `payments[]` push, status, save | Possible | Inside, on a document **read in the session** |
| 9 | Allocation records | n/a | Embedded in `Payment.allocations` (no separate collection) **[C]** |
| 10 | `advanceSaleOrderOnInvoicePaid`, `journal.posted` | n/a | After commit (`afterCommit`) |

## 5. Idempotency
**Existing pattern [C]:** journal names are unique per tenant (`JournalEntry` index `{"header.name": 1, tenantId: 1}`); `postSalesInvoiceJournal`'s `idempotencyKey` uses it (`Q2C/<quoteId>` in `quoteInvoice.ts`). There is no request-level idempotency store, and `Payment` has no unique business key other than `paymentNumber`.

**Design (no schema change):**
- **Key:** each new row carries `clientRowId`, the UUID the form already creates per row (`crypto.randomUUID()`, stripped today). The server validates it as a UUID and refuses a new row without one (400).
- **Persisted as:** the receipt journal name `RCPT/<clientRowId>` (implemented form; §14 explains why not `RCPT/<invoiceId>/<clientRowId>`), enforced by the existing unique index.
- **Per transaction attempt:**
  1. For each new row, look up the journal by name in the session; if it exists, the row is a **replay** and is skipped.
  2. Read the invoice in the session.
  3. Validate status, customer and outstanding against the fresh rows.
  4. For each remaining row: number (outside the session) → `Payment.create` (session) → `postCustomerPaymentJournal({tx, journalName})` → `payment.save` (session) → push the tagged row.
  5. "Mark as fully paid" shortfall (no key needed: computed from fresh rows, so a repeat finds zero).
  6. Save the invoice.
  7. After commit: sale-order advance, events.
- **Behaviour:**
  - **Double-click / retry after commit:** the journal exists, so nothing new is written; 200 with the invoice.
  - **Two identical concurrent requests:** both write the invoice; the second gets a write conflict, `withTransaction` retries, sees the committed journal and skips.
  - **Different rows from two tabs:** the second retries with fresh outstanding; 400 if the total would overpay.
  - **Timeout with unknown result:** the client resends the same keys (the form must keep `clientRowId` across a failed save).
- **Limits:** without transactions (local standalone only; production returns 503) a duplicate name would leave a Payment behind. The ledger shows the key as the journal name (cosmetic). Header-field edits stay last-writer-wins (the form sends no `updatedAt`; unchanged and outside MA-1).

## 6. Historical unlinked payment rows (D-16.1)
- **Counted today [C]** in invoice status, `validateAllocationAmounts`, the invoice GET/list due, `/api/sales/customers` balances, the PDF render, `invoiceEligibility`, the AI tools (`erpAssistant`, `erpQuery`), AI-05 and `PaymentForm`.
- **What they are:** a mix of (a) GL-blind rows typed in the form and (b) rows of real Payments detached by bug 2 (including "Auto-recorded (invoice marked fully paid)" and "Payment PAY…" notes) **[I]**. Which is which can't be told from code **[U]**. Where (a) exists, invoice outstanding is already below GL receivables **[I]**.
- **Decision (approved):** keep counting them in outstanding and status (unchanged); show them read-only, labelled "Unlinked: no receipt record"; never accept them from the client; no automatic repair. Excluding them would reopen invoices and let "Mark as fully paid" post receipts for amounts that may already be collected or in the GL (double counting).
- **No new unlinked rows** after MA-1: only the Payment flows write `payments[]`.
- **Reconciliation:** a later, separately approved **read-only** report (needs data access) matching unlinked rows to `Payment.allocations` by invoice, amount and date.

## 7. Amount and accounting conventions [C]
- **Units:** `Number` in **rupees**, two decimals; `computeInvoiceTotals` uses `round2`, the settlement `Math.round(x*100)/100`; comparisons use 0.005 (`POSTING_EPSILON`, `validateAllocationAmounts`). No paise or integer storage.
- **Outstanding:** `totalAmount − Σ payments[].amount` (no stored residual on SalesInvoice).
- **Status:** `resolveInvoiceStatus` (§2).
- **Locks:** sales lock on the invoice date (invoice journal) and on each payment date (receipt journal; the settlement checks before writing).
- **Draft and cancelled invoices** can't receive payments (already enforced in the Payments module).
- **Deposit accounts:** bank/cash means `account_type: asset_cash` or an `AccountType` named Bank or Cash (the `/api/accounting/accounts?type=bank` filter). Fallback: default `asset_cash` account.

## 8. Approved rules (D-16 and earlier decisions)
1. New split rows create a real Payment and receipt journal, linked by `paymentId`.
2. Stored rows are server-owned: the invoice routes never edit or delete them; a Payment is removed only by voiding it in `/sales/payments`.
3. Historical unlinked rows: counted, read-only, labelled unlinked; no automatic repair (D-16.1).
4. "Mark as fully paid" and POS keep the default-cash fallback; they settle only total − all stored rows (D-16.2).
5. New split rows need a workspace-owned **bank/cash** Deposit To account (D-16.3).
6. Payment-number gaps after aborted attempts are acceptable (D-16.4).
7. Moving to draft or cancelled is refused (409) when **any** stored payment row exists (D-16.5).
8. Overpayment is refused (advances go through `/sales/payments`); draft and cancelled invoices can't take payments (decided earlier).

## 9. UI changes (`InvoiceForm.tsx`)
- Saved rows: read-only, showing the payment number (via `paymentId`) or "Unlinked"; never sent back.
- New rows: amount, date, mode, notes, **Deposit To** (the `?type=bank` picker `PaymentForm` uses) and hidden `clientRowId`; sent as **`newPayments`**. The server ignores `payments`.
- ✕ only on unsaved rows. "+ Split Payment" disabled on drafts. Show outstanding (total − saved − new) and block overpaying rows.

## 10. Compatibility
- **POS** (`PosBillingDialog`): sends `markedFullyPaid`, no rows; unchanged because of D-16.2.
- **`/sales/payments`:** unchanged; void and edit find their rows again once rows keep `paymentId`. The new optional `tx`/`journalName` default to today's behaviour.
- **AI invoice creation** (`lib/ai/commandActions.ts`, drafts), **subscriptions** (`lib/sales/subscriptionBillingRunner.ts`, saved, no rows), **quote and sales-order conversion** (`lib/sales/quoteInvoice.ts`, drafts): none write `payments` **[C]**. No AI path records payments.
- **Void/reversal:** logic unchanged.

## 11. Implementation plan (ordered)
1. `lib/accounting/payments.ts`: optional `tx` and `journalName` on `postCustomerPaymentJournal`; sequential reads when `tx` is given.
2. `lib/sales/paymentAllocation.ts`: new `recordInvoicePayment({…, depositToAccountId, journalName, tx})`; `settleInvoiceShortfallWithSystemPayment` delegates to it (mode and fallback unchanged) and accepts `tx`.
3. `app/api/sales/invoices/route.ts` POST and `[id]/route.ts` PATCH: ignore `payments`; accept `newPayments`; run invoice save, invoice journal (`tx`), new payments, shortfall and status in `runFinancialTransaction` with in-session reads; status rollback guard (D-16.5); numbering outside the session after the replay check; sale-order advance after commit. Validation before writes: amount > 0, finite, rounded; Σ new ≤ outstanding; Deposit To present, workspace-owned (`rejectForeignRecords`) and bank/cash; lock per row date; not draft/cancelled; customer present.
4. `components/sales/invoices/InvoiceForm.tsx`: §9.
5. No schema change, no migration. Draft saves without payments may skip the transaction.

## 12. Focused test plan (disposable replica set)
- Two new rows → two Payments, two receipt journals (Dr deposit, Cr receivable), tagged rows, correct status.
- **Atomic rollback:** fault after the first Payment / after its journal (`failCommand`, as `billPaymentAtomicity`; run alone): no Payment, journal, invoice row or status change remains.
- **Concurrency:** same request ×2 in parallel → one payment; different rows in parallel → second retries; combined overpayment → 400.
- **Duplicate retry after commit:** same `clientRowId` → 200, no new Payment, journal or number.
- **Validation:** overpayment, missing/foreign/non-bank Deposit To, missing `clientRowId` → 400; locked period → 403 with nothing written; draft/cancelled invoice → 400.
- **Edits:** stored rows survive a PATCH that omits or forges them; forged `paymentId`s ignored; unlinked rows kept and counted.
- **Rollback guard:** paid → draft / cancelled → 409.
- **"Mark as fully paid"** with new rows settles only the remainder; POS create works (cash fallback).
- **Reversal:** void in `/sales/payments` removes the row; an edit there doesn't duplicate it.
- **Reruns:** suites importing the changed files (`quotes.route`, `quoteInvoiceTransaction.testdb`, `reportAudit20261024`, Payments-module tests), `tsc`, eslint.

## 13. Risks and limitations
- **Medium:** both invoice routes move into transactions (C-40 precedent); the `Promise.all` change in a shared posting function (`/sales/payments` uses it); the form rework; existing detached rows stay detached until a reconciliation is approved.
- **Outside MA-1 (follow-ups):** C-46 Payments-module atomicity and the allocation race; C-47 POS payment mode.
- **Accepted:** payment-number gaps; journal names shown as keys; last-writer-wins header edits; the GL/invoice gap from historical rows until reconciled.
- **Not established [U]:** whether production data has unlinked or detached rows and how many (needs a data read, off-limits); whether the `failCommand` harness works with the invoice routes; how the ledger UI displays long journal names; `advanceSaleOrderOnInvoicePaid` downstream effects beyond its single update.

## 14. Implementation (2026-11-12, committed `706d194c`)
**Files:**
- `lib/accounting/payments.ts`: `postCustomerPaymentJournal` takes optional `tx` (passed to `createPostedJournalEntry`) and `journalName`; its six account/customer lookups run one by one when `tx` is given, otherwise in parallel as before. All existing callers pass neither, so they behave as before.
- `lib/sales/paymentAllocation.ts`: new `recordInvoicePayment` (lock check → number → Payment → receipt journal → save → tagged row, all in `tx` when given); `settleInvoiceShortfallWithSystemPayment` delegates to it with the same mode, notes and cash fallback, and accepts `tx`.
- `lib/sales/invoiceSplitPayments.ts` (new): `parseNewPayments` (UUID `clientRowId`, no duplicates, amount > 0 rounded to paise, valid date, mode, Deposit To id, at most 20 rows); `depositAccountError` (workspace-owned `asset_cash` or AccountType Bank/Cash); `applyNewSplitPayments` (replay check by journal name → overpayment check on the invoice as read in the transaction → record); `retryOnDuplicateJournalName`; `paidTotal`; `receiptJournalName`.
- `app/api/sales/invoices/route.ts` POST and `[id]/route.ts` PATCH: drop client `payments`; take `newPayments`; payments on draft/cancelled → 400; D-16.5 rollback guard → 409 (checked before and again inside the transaction); issued invoices are written in `runFinancialTransaction` (invoice journal with `tx` → new payments → shortfall → status → save), the PATCH re-reading the invoice in the session; the sale-order advance runs after commit. Draft and cancelled invoices on POST keep the plain save (no journal, no payments).
- `components/sales/invoices/InvoiceForm.tsx`: saved rows read-only ("View payment" link, or "Unlinked: no receipt record"), never sent; new rows carry `clientRowId` (the row's UUID, kept across failed saves) and a Deposit To picker (`/api/accounting/accounts?type=bank`); outstanding shown; draft, overpayment and missing-account checks before saving; the payload sends `newPayments` only.

**Deviations from the design text (made during implementation, within the approved rules):**
1. **Journal key `RCPT/<clientRowId>`**, not `RCPT/<invoiceId>/<clientRowId>`. A duplicate *create* gets a new invoice id, so an invoice-scoped key couldn't detect it. With a row-scoped key, a create whose rows were already recorded is refused with **409** (no second invoice), and a PATCH replay returns **200** without writing. A row already recorded on a *different* invoice is refused with 409.
2. **`retryOnDuplicateJournalName`:** a duplicate key on the journal name, from a request that committed first, isn't a transient error, so the whole operation is run once more; the replay check then sees the committed row.
3. **Lock and posting errors keep the invoice routes' existing 400** (not 403), so the contract is unchanged; errors raised inside the transaction for validation use their own status (400/404/409).
4. **No delete-on-error code:** the old cleanup in both routes was removed; the transaction replaces it. A local standalone MongoDB (no transactions) runs the same steps non-atomically, as `runFinancialTransaction` does elsewhere; production refuses with 503.

**Tests (disposable replica set 127.0.0.1:27183, only admin/config/local before; stopped and deleted after):**
- `tests/sales/invoiceSplitPayments.testdb.test.ts`, 14/14: real Payments and receipt journals (debit the deposit account); stored rows survive omitted, emptied or forged `payments`; retry → one payment, repeated create → 409; identical concurrent requests → one payment; concurrent different rows → [200, 400]; overpayment → 400 with nothing written; bad Deposit To (income, foreign, missing), bad `clientRowId` (invalid, missing, duplicated) and a zero amount → 400; locked period → 400 with nothing written; draft/cancelled → 400; paid → draft/cancelled → 409 with no journal reversal, while an unpaid invoice can still go to draft; a historical unlinked row is kept and counted (it limits new payments); "Mark as fully paid" with a row settles only the remainder; POS (no rows, no Deposit To) → one cash-fallback payment; a Payments edit after an invoice edit doesn't duplicate the row, and void removes it. On the old code 13 fail (the POS compatibility case passes on both).
- `tests/sales/invoiceSplitPaymentAtomicity.testdb.test.ts` (run alone: global fail point), 3/3: an injected failure at the final invoice save, after the Payment and receipt journal were written (PATCH) → no Payment, no receipt, invoice unchanged (same `updatedAt`); the same on POST → no invoice, payment or journal; a transient `failCommand` on the first in-transaction insert → 200 with one payment, and the payment counter advanced by 2 (proof the attempt was retried; the gap is D-16.4). On the old code 2 fail (the PATCH case passes there only because the old code ignores `newPayments`).
- Existing suites importing the changed modules (`customerPaymentPosting`, `periodLockPostingPaths.testdb`, `foreignRefs.testdb`, `massAssignmentGuards`, `taskFlow/registryDrift`, `tenantRoutes.testdb`, `invoiceLineTotal.route`, `paymentAllocation`, `reportAudit20261024`, `salesBlockedCases`, `salesRemediationBugs`): 201/201.
- `tsc --noEmit` 0 errors; eslint clean on the 8 changed and new files.

**Not verified:** Preview and production; the form in a browser (there is no UI test: the payload and server were tested, the rendering wasn't); how the ledger shows `RCPT/<uuid>` names; performance with many rows. Not changed (follow-ups): C-46, C-47.
