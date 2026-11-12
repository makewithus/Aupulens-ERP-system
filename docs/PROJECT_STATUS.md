# Aupulens ERP: Project Status (canonical)

**Last updated:** 2026-11-12 · **Branch:** `akshit-dev` @ `1f5be8f1` (MA-5; after `9398d70f` MA-6, `993feffd` MA-8/C-45, `7847707c` MA-7, `7a6adce7` C-25, `82f94d73` D-03, `0d0b580a` MA-4, `5e9ed578` C-39/MA-2/MA-3/C-44 and `b291bffd` C-24). Phase 1 code is committed: `11f50cb6` (P1-01B, P1-02, P1-04/04b, P1-05, P1-05b) and the 16 commits `a31fb144`..`1f5be8f1` (§7 commit map). Nothing is pushed or deployed by Claude; Preview has verified none of it · `origin/main` (makewithus) is separate and not merged.
This is the **canonical ERP status document**. Read it at the start of every conversation (see `CLAUDE.md`), update it after every execution, and keep it short: evidence belongs in the linked documents. AI Brain detail: `docs/AI_BRAIN_STATUS.md`. Audit evidence for C-xx and R-xx: `docs/CLAUDE_INDEPENDENT_AUDIT.md`.

## 1. Programme tracker
| Phase | Description | Status |
|---|---|---|
| 0 | Baseline and architecture verification | **Completed** (owner accepted, 2026-11-09) |
| 1 | Core ERP stabilization | **In progress (implementation first, owner 2026-11-11).** Implemented, locally verified and committed: P1-01B, P1-02, P1-04/04b, P1-05/05b, C-21 (P1-08), C-40, C-36, C-28, C-41, C-31, C-26, C-23, C-43, C-32, C-37, C-42. C-24 committed (`b291bffd`, DB-verified). C-39, MA-2, MA-3, C-44 committed (`5e9ed578`). MA-4 committed (`0d0b580a`). D-03 (P1-03B) committed (`82f94d73`). C-25 committed (`7a6adce7`). MA-7 committed (`7847707c`), MA-8/C-45 committed (`993feffd`), MA-6 committed (`9398d70f`), MA-5 committed (`1f5be8f1`). Pending decision: MA-1. Deferred beyond Phase 1: C-09, C-10, C-11, C-29, F2. **Not implementation-complete; no Preview verification yet** (§7) |
| 2 | Regression testing and reliability | Not started (D-01 resolved: mocked tests or a verified local disposable database) |
| 2A | Zoho/Odoo benchmarking (read-only, parallel) | Not started |
| 3 | Charts and analytics | Not started (depends on Phase 1 task P1-01) |
| 4 | AI baseline | Not started |
| 5 | AI multi-flow | Not started |
| 6 | Advanced capabilities, production readiness | Not started |

## 2. Baseline (verified 2026-11-09)
- **Repository:** SUPERSEDED (2026-11-11): Phase 1 fixes are now committed (header and §7). As of 2026-11-09: the application code was unchanged since the audit (`git diff` touched docs only). The working tree holds untracked audit and status documents, plus a 5-line note added to `docs/AI_BRAIN_HANDOFF.md`. `CLAUDE.md` is git-ignored (`.gitignore:55`), so it exists only locally; whether to track it is the owner's call.
- **Architecture:** `docs/AUPULENS_TECHNICAL_BASELINE.md` (stack, 8 licensed modules, domains, request path).
- **Testing environment:** `CLAUDE.md` "Testing environment".
- **Module status (Static unless noted):**

| Module | State |
|---|---|
| Finance / GL | Double-entry core works. Period lock partly wired. Legacy `/api/accounting` unsafe. PO tax is a flat 18% |
| Procurement | PO → receipt → bill → payment flows exist. 3-way match exists but is weak. Supplier master split between Customer and Vendor |
| Sales | Quote-to-cash, GST posting, payments, subscriptions. No credit limits. SO "shipped" changes stock outside the ledger |
| Inventory | Stock ledger plus `InventoryItem`. Sign conflict. Valuation uses the unit cost entered on each line |
| Manufacturing | BOM and MO exist. No stock guard or accounting on issue and finish. 0 test files |
| CRM, HR, Projects | Implemented. Not audited in depth |
| AI Brain | 50 tools, confirmed writes. See `AI_BRAIN_STATUS.md` |
| AI Runtime | Separate system; off unless a tenant enables a workflow. Own docs in `docs/ai/`. Not audited against this baseline |
| Background jobs | 14 cron and scheduler routes. **Nothing schedules them on Vercel** (`vercel.json` is `{}` on the free plan) |
| Electron | Static export build (no API routes). Working state unverified |
| PWA / offline | Not implemented |

## 3. Issue register
Classes: Confirmed · Suspected · Static-code finding · Runtime verified · Fixed and verified · Fixed but verification pending · Not reproducible · Deferred · Blocked · Requires owner decision.
Statuses: Not started · Investigating · Awaiting approval · In progress · Implemented · Verification pending · Verified · Blocked · Deferred.
All findings were re-checked against the current code on 2026-11-09 (Phase 0).

| ID | P | Issue | Class | Status | Task |
|---|---|---|---|---|---|
| C-01..06 | P0 | Charts showed generated history (details §9). P1-01B fix: shared chart draws exact data by default; generators are demo-only; Campaign ROI reads `roi-trend`; pipeline synthesis removed; empty states replace seeded and zero-filled data on `DraggableVisualization` and admin analytics | Fixed but verification pending (mocked tests, type check, lint pass; no browser check yet) | Verification pending (owner Preview) · committed `11f50cb6` | P1-01B |
| C-31 | P2 | `roi-trend` built days with server-local `Date` (Vercel runs in UTC). **Fixed (2026-11-11):** `lib/crm/campaignROITrend.ts` walks IST business days (`businessDate`); output shape unchanged | Fixed; Test (mocked, `TZ=UTC` and `TZ=Asia/Kolkata`) | NEEDS VERIFICATION (Preview) · committed `ce7138c9` | P1-01 follow-up |
| C-32 | P2 | Delivery-challan numbers were generated client-side as `DC-<year>-<random 0-999>` under a unique `{tenantId, dcNumber}` index (50% collision chance by about 37 challans a year; a collision returned 409). **Fixed (2026-11-11):** a blank number is assigned by the server, `DC-<IST year>-NNNN` from the atomic `getNextSequence` counter, skipping numbers in use; a typed number is kept. The form leaves the field blank (placeholder "Assigned automatically"). The inventory-alerts part of the original finding is a different defect: **C-42** | Fixed; DB (disposable local MongoDB) | NEEDS VERIFICATION (Preview) · committed `22d72fa6` | separate task |
| C-33 | P3 | **New:** visualization panels on inventory orders and batch pages are mounted but can never open, and their data is never set | Static-code finding | Not started | cleanup |
| C-34 | P0 | **New (P1-02):** `GET /api/inventory/stock/levels` read `Stock` with no tenant filter, using product ids from the request, so it could read another workspace's stock quantities (callers: the MO and stock transfer popups). **Fixed:** tenant filter; invalid ids no longer throw | Fixed and verified at DB level (cross-tenant case tested) | Verified (DB) · committed `11f50cb6` | P1-02 |
| C-35 | P3 | **New (P1-02):** `tests/ai/aiRuntime/ai11InventoryCogs.test.ts` source-grep test fails on Windows only: `execSync` runs `cmd.exe`, which treats the `\|` in the quoted pattern as a pipe. A test-harness problem, not product code; the same grep in bash finds no writes | Confirmed (environment) | Not started | test infra |
| C-36 | P3 | **New (P1-04b):** payroll approval creates a "Salary Payable" account with code `2200` when none matches `/salary.*payable/`. The legacy chart seeder already uses `2200` for GRNI, so this fails ("Payroll accounting failed"). Workspaces that also ran the feature seeder (signup does) have "Net Salary Payable" and never reach this fallback. **Fixed (2026-11-10):** both fallbacks (approve and disburse) in `app/api/hr/payroll/[id]/route.ts` now use code `Payroll-005`, the feature chart's own code for Net Salary Payable | Fixed; DB (disposable local MongoDB) | NEEDS VERIFICATION (Preview: normal payroll path; the legacy-only chart case stays at DB level unless a legacy-only workspace exists) · committed `1b7cbd49` | separate small fix |
| C-07 | P0 | Stock sign conflict: outgoing transfers and MO material issue raised on-hand; reservations counted as stock. **Fixed (P1-02):** every on-hand reader uses `lib/inventory/stockQuantity.ts` (`in` +, `out` −, adjustment signed, reservations excluded), with no data migration | Fixed and verified at DB level (disposable local MongoDB); Preview check pending | Verification pending (owner Preview) · committed `11f50cb6` | P1-02 |
| C-08 | P1 | Transfer availability aggregate matched string ids against ObjectIds and ignored adjustments. **Fixed (P1-02):** ids cast, shared rule | Fixed (unit and source-scan tests; this route isn't exercised on the DB) | Verification pending · committed `11f50cb6` | P1-02 |
| C-17..19 | P0 | `/api/accounting/*`: no role or module gate on 8 handlers; PATCH lets the client skip approval, mass-assigns the body and posts with GST folded and today's date; POST creates posted or paid invoices from the raw body; referenced ids aren't tenant-checked (possible cross-tenant read through `populate`); full invoice list exposed to every role. Matrix: `docs/accounting/LEGACY_ACCOUNTING_API_SECURITY.md` | Static-code finding (re-verified with callers, P1-03A). **Fixed (2026-11-12, D-03):** role checks in every handler (accounts: finance/sales/inventory/manufacturing/admin/master-admin; invoices: finance/admin/master-admin); accounts POST allow-list, account type checked against `GROUP_MAPPING`, `parent_id` saved as `parentId` and the parent must be this workspace's account (reserved-tenant aliases kept via `ownTenantIds`); invoices POST allow-list, forced unpaid draft `out_invoice` (residual = total), tenant-checked partner/accounts/products, sales period lock; GETs never populate another workspace's partner; `[id]` PATCH and `from-order` return 410; DELETE refuses vendor bills and locked periods | Fixed; DB (disposable standalone) · NEEDS VERIFICATION (Preview) · committed `82f94d73` | P1-03B |
| C-20 | P0 | Period lock missing on posting paths. **Fixed:** P1-04 (sales invoices, customer payments, mark-fully-paid, invoice and bill payments, expenses, reversals) plus D-10 (stock receipts → purchases, deliveries → sales, adjustments → accountant; payroll accrual and payment → accountant; depreciation → accountant). No partial writes on refusal. Mapping: `docs/accounting/PERIOD_LOCK_ENFORCEMENT.md` | Fixed and verified at DB level (26 lock tests plus regression) | Verification pending (owner Preview) · committed `11f50cb6` | P1-04, P1-04b |
| C-11 | P1 | PO tax is a flat 18% | Static-code finding | DEFERRED beyond Phase 1 (owner, 2026-11-11; tax policy) | — |
| C-12 | P1 | PO numbering fails after delete (count-based numbering in 12 routes). **Fixed for POs (P1-05):** the next free number after `count + 1` is used. Verified by automated tests (F1: intermediate deleted gap skipped; F2: tail deleted sequence reused). The other 11 count-based routes are unchanged | Fixed and verified at DB/mock test level (POs only) | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-13 | P1 | `billedQty` added on every bill save. **Fixed:** recomputed from matched, non-cancelled bills on each match and after a bill delete. Verified by automated tests (E1: idempotency, E2: cancelled bill exclusion) | Fixed and verified at DB/mock test level | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-14 | P1 | 2-way and 3-way checks not cumulative. **Fixed:** quantities other matched bills already billed on the PO count against it; a product split across lines is checked as one total. Verified by automated tests (C1: multiple bills, C2: split lines) | Fixed and verified at DB/mock test level | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-15 | P1 | Client-supplied `poMatchStatus` trusted. **Fixed:** for bills with a PO reference, the bills PATCH gate uses `evaluatePOMatch` (server) and ignores the request's status; POST stores `pending` until the server match runs. Verified by automated tests (B1: manipulated client match rejected, B2: clean 2-way match approved) | Fixed and verified at DB/mock test level | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-16 | P1 | Non-PO bills got stuck in pending approval: `runPOMatching` reset their status to `pending` after "Match PO & Send Approval", so "Approve" was always refused. **Fixed:** no reset; the user's marking is kept (existing workflow, D-11) | Confirmed statically; fixed and verified at DB level | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-22 | P2 | PO PATCH could edit `receivedQty`/`billedQty`. **Fixed:** PATCH keeps the stored values (by line id, then product) and drops dotted-path keys; POST starts them at 0. Verified by automated tests (D1: PATCH strips values, D2: POST enforces 0) | Fixed and verified at DB/mock test level | Verification pending (owner Preview) · committed `11f50cb6` | P1-05 |
| C-09 | P1 | SO ship changes `InventoryItem` by name; no ledger row, no COGS | Static-code finding | DEFERRED beyond Phase 1 (owner, 2026-11-11; D-04) | P1-06 |
| C-10 | P1 | MO issue and finish have no guard and no accounting | Static-code finding | DEFERRED beyond Phase 1 (owner, 2026-11-11; D-04) | P1-07 |
| C-21 | P2 | Bill post, journal and payment were not atomic: the payment journal was inserted before the bill's residual was saved, so concurrent or retried payments could double-post (reproduced on a disposable DB). **Fixed (2026-11-10, D-14):** bill post/pay and customer-invoice payments run in one MongoDB transaction with reload and 409 on concurrent change; events after commit; production without transactions refuses with 503. Details: §8 C-21 implementation. F2 (client retry after commit) is out of scope by owner decision | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview on Atlas) · committed `f176a21a` | P1-08 |
| C-40 | P2 | On a replica set (Atlas is one), quote-to-invoice conversion (`lib/sales/quoteInvoice.ts`) failed at random with "transaction number ... does not match any in-progress transactions", and its sales journal was written outside the transaction (a rolled-back conversion left a revenue journal with no invoice). **Fixed (2026-11-10):** the two reads that ran in parallel on the transaction session now run one after the other; the journal joins the transaction (optional `tx` on `postSalesInvoiceJournal`); `journal.posted` fires after commit; the ended session is detached from the returned documents. Details: §8 C-40 | Fixed; DB (disposable replica set + standalone) | NEEDS VERIFICATION (Preview on Atlas) · committed `198bbae7` | done |
| C-41 | P0 | **New (2026-11-10, found during the C-24 investigation):** unauthenticated `POST /api/auth/register` took the workspace from the request body and, for an EXISTING workspace, created the caller as `admin` and overwrote `Organization.ownerUserId` (and re-ran COA seeding). Only an exact `ALLOW_PUBLIC_REGISTRATION="false"` blocked it (unset, `true` and `FALSE` allowed it). No subdomain or `default` joined `default-tenant` as admin; a user-less organisation was claimed by the next signup; two companies with the same name collided by accident (the signup screen derives the subdomain from the company name). Reproduced on a disposable DB. **Fixed (D-15):** the route only creates a new workspace plus its first admin; missing, invalid and reserved subdomains get 400; an existing organisation or any user on that tenant id gets 409 (whatever the flag); a concurrent loser gets 409 from the unique subdomain index before any user exists; a failed admin creation deletes the new organisation; the flag branch is removed; the signup billing event is best-effort (display history only). Details: §8 C-41 | Fixed; DB (disposable local MongoDB) | NEEDS VERIFICATION (Preview: one new signup; one signup into an existing subdomain refused) · committed `2faa1504` (includes the best-effort billing event) | P1-09 |
| C-23 | P2 | Document Intelligence created a new "Unknown Vendor" partner (Customer collection) for every document with no vendor name and no GSTIN, and matched names case-sensitively. **Fixed (2026-11-11):** confirm returns 422 "Enter the vendor name or GSTIN" (it used to accept a total-only document); `createDraftBill` throws instead of inventing a partner; names match case-insensitively and exactly (escaped); a GSTIN-only document names the partner after the GSTIN. AI-01 is unaffected: it calls `draft_bill` only after a Vendor-directory name match and falls back to propose-only on any error. No supplier marker (R-10, schema) | Fixed; DB (disposable local MongoDB) | NEEDS VERIFICATION (Preview) · committed `99d8664f` (with C-43) | P1-09 |
| C-24 | P2 | Signup auto-login token used `Math.random`, travelled in the URL query, was stored in plain text, and could be consumed twice in a race. **Fixed (2026-11-11):** new `lib/auth/signupToken.ts` (`randomBytes(32)` hex token; only its SHA-256 is stored in the existing `tempToken` field, no schema change; `consumeSignupToken` clears it with one conditional `updateOne` on user, tenant, hash and unexpired expiry). `auth.ts` `authorize` uses it; the bcrypt fallback is unchanged. Signup redirects to `/autologin?session_active=true#autologin=…&email=…`; `/autologin` reads the fragment once and removes it with `history.replaceState`. Register route: token lines only (C-41 logic untouched). Signups in flight at deploy fall back to manual login | Fixed; DB (disposable standalone MongoDB) | NEEDS VERIFICATION (Preview) · committed `b291bffd` (separate from C-41) | P1-09 |
| C-25 | P2 | Legacy draft invoices all named "Draft" under a unique `{tenantId, name}` index. `/finance/bills` "Generate invoice from bill" sends no name, so a second draft collides | Static-code finding (P1-03A; still needs runtime proof). Also in `/api/finance/invoices` POST (`body.name || body.invoiceNumber || "Draft"`, found 2026-11-11) | **APPROVED 2026-11-12:** `DRAFT-<ObjectId>` on both invoice POST routes, client `name`/`invoiceNumber` ignored. **Fixed (2026-11-12):** both routes create the document with a pre-generated `_id` and `name: DRAFT-<_id>`; nothing else in either POST changed. Fixed; DB (disposable replica set) · NEEDS VERIFICATION (Preview) · uncommitted | P1-03B |
| C-26 | P3 | Comments disagree with the code (Stock, catalogue). Stock comment fixed in P1-02; **catalogue comment fixed 2026-11-11** (`create_journal_entry` is registered and drafts only) | Fixed (comment only) | COMPLETED · committed `e67c494e` | — |
| C-27 | P3 | No PWA or offline layer | Confirmed | Deferred (Phase 6) | — |
| C-28 | P3 | `cron/crm/sla-check` accepted `Bearer undefined` if `CRON_SECRET` was unset (all other cron routes check that it is set). **Fixed (2026-11-10):** the route returns 401 when the secret is unset or empty, before any DB access, same shape as `cron/crm/contract-check`. Vercel env not checked | Fixed; Test (mocked) | NEEDS VERIFICATION (owner: confirm `CRON_SECRET` is set for Preview and Production) · committed `a31fb144` | P1-09 |
| C-29 | P1 | **New:** no scheduler for the 14 cron routes on the free Vercel plan, so subscription billing, reminders, SLA, AI Runtime sweep and retention don't run unless called externally | Confirmed (config); runtime effect unverified | DEFERRED beyond Phase 1 (owner, 2026-11-11; D-05) | — |
| C-30 | P2 | **New:** the Electron production build is a static export with no API routes or middleware, so a packaged app likely has no working backend | Suspected (needs runtime) | Not started | Phase 6 |
| C-37 | P2 | `POST /api/finance/bills` accepted any initial `state` except `posted`, so a bill could be created directly as `approved`. **Fixed (2026-11-11, D-12):** POST returns 400 for any `state` other than `draft` (or none). Gemini's G1 now asserts the refusal; G2 asserts drafts still work | Fixed; Test (mocked) | NEEDS VERIFICATION (Preview) · committed `5d2e7a09` | P1-05b |
| C-38 | P2 | Bills PATCH refused a same-state request (`draft -> draft`): "Update Draft" on an existing bill and "Mark Discrepancy" on a bill without a PO returned 400 (confirmed by Gemini QA). **Fixed (P1-05b):** a requested state equal to the current one is dropped, so the PATCH behaves like one without a state; real transitions are validated as before | Fixed and verified at DB level (real screen payload) | Verification pending (owner Preview) · committed `11f50cb6` | P1-05b |
| C-39 | P2 | **New (P1-05b, confirmed by Gemini QA H1):** two bills on the same PO evaluated at the same moment can both match, because neither sees the other as matched yet (no transaction or lock); concurrent matches could also leave `billedQty` wrong (last write wins). **Fixed (2026-11-11, D-13):** when a PO bill moves to `pending_approval`, `approved` or `posted`, `PATCH /api/finance/bills/[id]` runs in `runFinancialTransaction`: it first writes the PO (`updatedAt`), reloads the bill (409 if changed), re-evaluates the match with the session (same 400 "PO matching is required…" on a mismatch, nothing written), saves the bill (and any posting/payment) and runs `runPOMatching` with the session, all in one transaction. Concurrent approvals on one PO write-conflict; the retried one sees the other bill as matched. `evaluatePOMatch`, `billedOnPO` and `runPOMatching` take an optional session (other callers unchanged). Production without transactions refuses with 503 (as C-21); a local standalone `mongod` keeps the old non-atomic path. A failure inside now rolls everything back (500) instead of keeping an approved bill with a failed match | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview on Atlas) · committed `5e9ed578` | P1-05c |
| R-12 | P1 | AI Runtime execute-level tools not reviewed against this baseline | — | Not started | Phase 4 |
| Mass assignment | P1 | About 60 routes apply the raw request body (tenant change is blocked; other server-owned fields are not). **Focused review 2026-11-11 (financial and workflow fields only, static):** MA-1..MA-8 below | Static-code finding | Specs sent 2026-11-11 (MA-1..MA-8); pending implementation after final owner review | P1-09 |
| MA-1 | P1 | `POST /api/sales/invoices` and `PATCH /api/sales/invoices/[id]` copy `...body`, including **`payments`**: a client can mark an invoice paid with a fabricated allocation (no Payment, no receipt journal) or wipe real allocations (journals stay). The invoice form's "+ Split Payment" rows are a real UI feature that writes `payments` directly; they create no Payment and no receipt journal (GL-blind) and reduce the system payment "Mark as fully paid" posts | Static-code finding | **Requires owner decision:** (A) ignore client `payments` and remove the form's Split Payment section (recommended); (B) post each new inline row as a real Payment; (C) defer as a known ledger gap | P1-09 |
| MA-2 | P1 | `PATCH /api/finance/bills/[id]` final `$set: body` accepts `amountResidual`, `paymentState` (other than the paid path), `paidDate` and `moveType`, also on posted bills, with no journal **Fixed (2026-11-11):** the PATCH drops client `amountResidual` and `moveType`; an unposted bill's residual is set to its total by the server (a bill can only be paid once posted; this also fixes edited drafts keeping the old residual, which Execute Payment would then have paid); client `paymentState` is kept only for `not_paid -> in_payment` (Schedule Payment) or `paid` on a bill that isn't paid (the C-21 payment branch, which posts a real payment), otherwise the stored value stays; `paidDate` is kept only with a payment request, and after a partial payment it is not stored (the payment sets `paidDate` itself when the bill is fully paid). Echoing `paid` on a paid bill no longer starts another payment | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview) · committed `5e9ed578` | P1-09 |
| MA-3 | P1 | `POST /api/finance/bills` takes `amountResidual` and `paymentState` from the client (a draft can be created already paid) **Fixed (2026-11-11):** POST always creates `paymentState: not_paid`, `amountResidual = amountTotal` (server-computed total) and no `paidDate`, whatever the body says | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview) · committed `5e9ed578` | P1-09 |
| MA-4 | P2 | `/api/finance/invoices` POST and `[id]` PATCH: any `state` (draft to posted with no journal, no transition check), free `amountResidual`/`paymentState`. **No UI caller** (customer invoices moved to `/api/sales/invoices`); admin/finance only **Fixed (2026-11-11):** POST always creates a draft `out_invoice`, `not_paid`, residual = total, no `paidDate`, and also tenant-checks `receivableAccountId` and line `productId`. PATCH: state changes need `isValidTransition`, `posted` is refused (no posting path here); `amountResidual`, `paymentState` and `paidDate` change only in the C-21 payment branch; the header period lock uses the document's own category (`lockModuleForMoveType`: purchases for bills; it was always `sales`). **Vendor bills** (the route never filtered `moveType`): only a payment is accepted (posted bills, same `postInvoicePayment` as the bills route); any other PATCH and DELETE return 400 pointing to `/api/finance/bills/[id]`, so the PO gate (C-15/C-39), MA-2 and C-44 and the PO `billedQty` refresh on delete can't be bypassed | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview; no UI caller, API only) · **uncommitted** | P1-09 |
| MA-5 | P2 | `PATCH /api/sales/sale-orders/[id]`: legacy `status` set with no transition check (any to done/cancel) and server-owned `invoiceIds` settable; `q2cStatus` is validated | Static-code finding | **Fixed (2026-11-12, owner Q1, Q2):** status mapped then checked with the shared `isValidTransition` before any Q2C transition (resent status = no change, as C-38; legacy draft → sale and sale → done refused); `invoiceIds`, `salesInvoiceIds`, `invoiceConversionStartedAt`, `revenueRecognition` (and dotted paths) ignored · Fixed; DB (disposable) · NEEDS VERIFICATION (Preview) · committed `1f5be8f1` | P1-09 |
| MA-6 | P3 | `PATCH /api/sales/quotes/[id]` allow-list includes `status`, so a client can set `invoiced` (server-owned; locks the quote with no invoice) | Static-code finding | **Fixed (2026-11-12, owner Q3):** quote PATCH (unless already invoiced) and `createSalesQuote` (quote POST and AI paths) return 400 for client `invoiced`; only `quoteInvoice.ts` (C-40) sets it · Fixed; DB (disposable) · NEEDS VERIFICATION (Preview) · committed `9398d70f` | P1-09 |
| MA-7 | P3 | Journal entries: `approvalDetails` and `ledgerUpdatedAt` client-settable on drafts (audit fields). Quick-post without approval is existing design | Static-code finding | **Fixed (2026-11-12, owner Q4):** POST and PATCH drop client `approvalDetails`, `ledgerUpdatedAt`, `validatedAt`, `validatedBy` (and dotted paths) in the routes only (`createJournalEntry` unchanged; PATCH strips after the posted-is-immutable check); transitions and quick-post stamp them · Fixed; DB (disposable) · NEEDS VERIFICATION (Preview) · committed `7847707c` | P1-09 |
| MA-8 | P3 | Stock-transfer general update (`$set: body`, no status) accepts `grnNumber`, `grnDate`, `financeNotified`, `backorderCreated`. `qcStatus` is set by the transfer popup by design (QC separation of duties would be a policy decision) | Static-code finding | **Fixed (2026-11-12, owner Q5a, Q5b):** POST forces `status: draft` and drops `grnNumber`, `grnDate`, `financeNotified`, `inventoryChecked`, `backorderCreated`; the general PATCH drops them and any empty/null `status`; QC and the transitions unchanged; also includes C-45 form save with unchanged status · Fixed; DB (disposable) · NEEDS VERIFICATION (Preview) · committed `993feffd` | P1-09 |
| C-42 | P2 | Inventory alerts "Restock" created nothing but toasted "Purchase Order Generated … PO-<year>-<random>" and hid the alert. **Fixed (2026-11-11, owner: remove the claim, no PO generation):** the button now says no purchase order was created and to create one in Purchase Orders; the alert stays; the fake delay and spinner are gone | Fixed; Test (source check) | NEEDS VERIFICATION (Preview) · committed `83a01698` | — |
| C-44 | P1 | **New (2026-11-11, MA-2 follow-up):** a bill's payment amount comes from its stored `amountResidual` (`postInvoicePayment` → `getPaymentResidualForPosting`), while its posting journal credits payables with `amountTotal`. Before MA-2 every draft edit kept the old residual (the form echoed it), so bills whose lines changed after creation can hold a stale residual. Reproduced on a disposable replica set with the current code: approved bill total 300 / residual 100, payables Mark Paid pays 100 and marks it paid while 200 stays open in payables; residual 250 on a 100 bill pays 250 (payables debit 150); same for a posted bill and for a bill scheduled before the fix; a residual set through `/api/finance/invoices/[id]` (no `moveType` filter; MA-4) is paid the same way. Schedule Payment after MA-2 heals an approved bill (any PATCH of an unposted bill resets residual = total). Partial payments stay consistent | Fixed (a) 2026-11-11; DB (disposable replica set) | **(a) implemented (owner-approved), committed `5e9ed578`:** in `PATCH /api/finance/bills/[id]` `postPayAndUpdate`, both approved → posted transitions (Post to GL; payment on an approved bill) set `amountResidual = amountTotal` right after the posting journal, inside the C-21 transaction (journal and residual commit or roll back together). Already-posted bills and the payment calculation are unchanged. **Still open:** (b) bills already posted with a stale residual (owner-run read-only check, decision per bill; no data repair done); (c) `/api/finance/invoices/[id]` closed by MA-4 (2026-11-11, uncommitted; bills only take payments there); legacy `/api/accounting/invoices/[id]` waits for D-03. NEEDS VERIFICATION (Preview) | P1-09 |
| C-45 | P2 | **New (2026-11-12, found during MA-8):** editing an existing stock transfer from the receipts/deliveries/returns forms sends the whole record, including its unchanged `status`; the PATCH treats any `status` as a transition, and `draft → draft` isn't valid, so the save returns 400 ("Error saving receipt"). Same class as C-38 on bills | Reproduced 2026-11-12 (DB test fails on the MA-8 code without the fix) | **Fixed (2026-11-12, owner approved; ships in the MA-8 commit):** a `status` equal to the current one takes the general-update branch (no transition), and that branch never writes `qcStatus`/`pickStatus`/`packStatus` (they change only through their gated sub-updates; the forms show them read-only). Real transitions are still validated. Test: C-45 case in `tests/inventory/stockTransferServerFields.testdb.test.ts` · Fixed; DB (disposable) · NEEDS VERIFICATION (Preview) · uncommitted | P1-09 |
| C-43 | P2 | Document Intelligence confirm checked the status and then created the bill: **reproduced on a disposable replica set, 5 simultaneous confirms gave 5 × 200 and 5 bills.** **Fixed (2026-11-11):** the document is claimed atomically (filter on its validated `status` and `updatedAt`) before the bill is created; losers get 409; a failed bill creation puts the status back so the user can retry; the record link is written after. **Open cross-flow item:** an AI-01 run and a manual confirm on the same document at the same time are not covered (AI-01 has its own idempotency key and runs only where a tenant enables it); not verified | Fixed; DB (disposable replica set) | NEEDS VERIFICATION (Preview) · committed `99d8664f` (with C-23) | — |

## 4. Decision register
| ID | Decision | Current instruction / state |
|---|---|---|
| D-01 | Database testing | **RESOLVED 2026-11-09:** the owner's database (Atlas, `default-tenant`) is off-limits. Mocked tests first; otherwise an isolated, disposable local database Claude creates and verifies. Never bypass `mongoSafety.ts` |
| D-02 | Campaign ROI endpoint | **APPROVED 2026-11-09: `/api/crm/reports/roi-trend`.** Implemented in P1-01B; `roi` and its 3 consumers unchanged |
| D-03 | Accounting permissions | **Directions APPROVED 2026-11-11 (D-03a-d); implementation spec sent 2026-11-11 (roles: `accounts` GET finance/sales/inventory/manufacturing/admin, POST finance/sales/manufacturing/admin; invoices POST finance-only with allow-list and forced draft; `[id]` PATCH and `from-order` retired with 410; `DRAFT-<ObjectId>` names).** SUPERSEDED (2026-11-12): "awaiting final owner review; not implemented". **Final spec APPROVED 2026-11-12** with D1 (inventory may POST accounts: deliveries/receipts customer popup creates accounts inline), D2 (legacy DELETE refuses vendor bills), D3 (tenant-matched partner populate), master-admin in all lists, strict parent check keeping reserved-tenant aliases. Implemented and committed 2026-11-12 (`82f94d73`); C-25 implemented 2026-11-12, uncommitted. Matrix: `docs/accounting/LEGACY_ACCOUNTING_API_SECURITY.md`. Sub-decisions: **D-03a** may sales and manufacturing keep inline GL-account creation (recommended: yes, with a field allow-list); **D-03b** retire the unused PATCH and from-order routes, and restrict GET list, GET by id and DELETE to finance (recommended); **D-03c** role lists for `accounts` GET/POST (no module gate; workspaces without finance use it); **D-03d** unique placeholder names for legacy drafts (C-25). No authorization change until approved |
| D-04 | Inventory costing and COGS | **DEFERRED beyond Phase 1 (owner, 2026-11-11)** with C-09 and C-10 |
| D-05 | Background-job scheduling | **DEFERRED beyond Phase 1 (owner, 2026-11-11)** with C-29 |
| D-06 | `CLAUDE.md` in Git | **RESOLVED:** keep it local; don't change `.gitignore` or Git tracking |
| D-07 | `requirePermission("campaign.analytics")` on `GET /api/crm/reports/roi-trend` | **DECIDED 2026-11-11: no permission change** (owner accepted the recommendation: the permission would break the Campaign ROI chart for sales and crm users, and the trend only aggregates data those roles already read) |
| D-08 | `/charts-demo` labelling | **APPROVED 2026-11-09: persistent "Demo Data" label; page kept.** Implemented in P1-01B |
| D-09 | **New (P1-02):** review corrected stock figures | On-hand now drops where transfers, MO issues or reservations had inflated it. If anyone entered manual counts to compensate for the inflated figures, those adjustments now over-correct. Recommended: compare `/inventory/stock` with physical counts on Preview, then decide whether any compensating adjustment needs reversing. A data decision for the owner; Claude makes no data changes |
| D-10 | Lock category for payroll, depreciation and stock accounting | **APPROVED 2026-11-09: option (b).** Implemented in P1-04b |
| D-12 | C-37, bills created directly as approved | **APPROVED and implemented 2026-11-11:** POST refuses any non-draft `state` with 400 |
| D-14 | **APPROVED and implemented 2026-11-10** (without D-13 and without F2 idempotency): bill post/payment atomicity | Recommended: in `PATCH /api/finance/bills/[id]`, reload the bill inside `session.withTransaction` and do the bill-journal, payment-journal and bill writes there when the DB supports transactions (Atlas); emit `journal.posted` after commit; standalone DBs keep today's behaviour. Alternative without transactions: a `__v` compare-and-set on the bill before the payment journal. No API, schema or accounting change. Best approved and implemented together with D-13 |
| D-13 | **New (P1-05b):** C-39, concurrent matching on one PO | Recommended: run the match and the bill/PO writes in one MongoDB transaction that also updates the PO document, so two concurrent matches on one PO write-conflict and the retry sees the first. **APPROVED 2026-11-11; implemented 2026-11-11 (uncommitted; C-39 row)** |
| D-15 | **APPROVED and implemented 2026-11-10 (C-41):** public registration | (1) public signup never joins an existing workspace, whatever `ALLOW_PUBLIC_REGISTRATION` says; joining is by invitation only; (2) it never changes an existing organisation's owner; (3) missing, invalid and reserved subdomains are refused; (4) user-less organisations left by failed signups can't be reclaimed publicly (master-admin can delete them); (5) the `ALLOW_PUBLIC_REGISTRATION` branch is removed, so the variable has no effect (Vercel value untouched). Known gap, unchanged: an invitee needs an existing account to accept; there is no sign-up-from-invite flow |
| D-11 | **Recorded, not a change (P1-05):** bills without a PO reference | Kept the existing workflow: the user's "Match PO & Send Approval" marking counts as the match for a bill with no PO (approval is still a separate human step). Alternatives: let non-PO bills skip the PO gate, or forbid approving them. Owner may revisit |
| F2 | Payment retry idempotency (client retry after a committed payment) | **DEFERRED beyond Phase 1 (owner, 2026-11-11)** |
| C-11 policy | Flat 18% PO tax | **DEFERRED beyond Phase 1 (owner, 2026-11-11)** |

## 5. Phase 1 task list (proposed order)
Status 2026-11-11: P1-01, P1-02, P1-04, P1-05, P1-08 implemented and committed; P1-03 implemented 2026-11-12 (D-03 committed `82f94d73`; C-25 uncommitted); P1-06 and P1-07 deferred beyond Phase 1 (D-04); P1-09 mostly done (C-23, C-28, C-41, C-24, MA-2..MA-4 committed; MA-5..MA-8 and C-45 implemented 2026-11-12, uncommitted; MA-1 option B design requested).

P1-01 charts (C-01..06) → P1-03 accounting API (C-17..19, C-25) → P1-04 period locks (C-20) → P1-02 stock signs (C-07/08, with a separate reconciliation proposal) → P1-05 procurement (C-11..16, C-22) → P1-06 sales ship (C-09) → P1-07 manufacturing (C-10) → P1-08 transactions (C-21) → P1-09 security leftovers (C-23, C-24, C-28, mass assignment).

## 6. Pending verification
- **Consolidated local regression:** not run; needs owner approval after the remaining implementation (plan in the 2026-11-11 report: every Phase 1 DB test on one disposable replica set, the mocked Phase 1 tests, the AI Brain mocked suite, `tsc`, one `next build`).
- **Consolidated Preview cycle:** not started; checklist in §7.
- C-43 cross-flow: AI-01 and a manual confirm on the same document at the same time (not covered).
- C-36 legacy-only chart on Preview (only if such a workspace exists); C-28 `CRON_SECRET` on Vercel.
- Runtime: C-08, C-12, C-16, C-25, C-29, C-30.
- AI Brain regression after `79cd3994`/`109c7aee` (depends on D-01).
- Full suite (depends on D-01).
- B10 two-tab check (owner).
- HSN rows loaded per tenant.

## 7. Next recommended task
**Implementation first (owner, 2026-11-11):** finish all approved Phase 1 implementation, run one consolidated local regression (owner approval), then one consolidated Preview cycle. Phase 1 is **not** implementation-complete.

**Commit map (owner commits, `akshit-dev`):** `11f50cb6` P1-01B, P1-02, P1-04/04b, P1-05, P1-05b · `a31fb144` C-28 · `1b7cbd49` C-36 · `f176a21a` C-21 · `198bbae7` C-40 · `2faa1504` C-41 · `ce7138c9` C-31 · `e67c494e` C-26 · `99d8664f` C-23 + C-43 · `22d72fa6` C-32 · `5d2e7a09` C-37 · `83a01698` C-42 · `37703703` this document · `b291bffd` C-24 · `5e9ed578` C-39, MA-2, MA-3, C-44 · `0d0b580a` MA-4 · `82f94d73` D-03 · `7a6adce7` C-25 · `7847707c` MA-7 · `993feffd` MA-8, C-45 · `9398d70f` MA-6 · `1f5be8f1` MA-5.

**1. Implemented, locally verified and committed; awaiting Preview:** C-01..06, C-07, C-08, C-34, C-20, C-12..16, C-22, C-38, C-21, C-40, C-36, C-28, C-41, C-31, C-23, C-43, C-32, C-37, C-42. C-26 is a comment fix (COMPLETED, nothing to verify).

**2. Pending implementation (approved):**
- ~~**C-24**~~ signup token: committed `b291bffd`; Preview pending.
- ~~**C-39 / D-13**~~ concurrent PO matching: implemented 2026-11-11, DB-verified on a replica set, committed `5e9ed578`; Preview pending.
- ~~**P1-03B / D-03a-d**~~ (C-17..19): implemented 2026-11-12, DB-verified (standalone), committed `82f94d73`.
- ~~**C-25**~~ draft naming: committed `7a6adce7`.
- ~~**MA-2, MA-3**~~: committed `5e9ed578`.
- ~~**MA-4**~~: committed `0d0b580a`.
- ~~**MA-5..MA-8**~~: committed (`7847707c` MA-7, `993feffd` MA-8/C-45, `9398d70f` MA-6, `1f5be8f1` MA-5); Preview pending.

**3. Waiting for owner decisions:** **MA-1** option B design (2026-11-12, design only, not implemented) and its decisions; note: the invoice form drops `paymentId` when it reloads payments, so every edit-save of a paid invoice detaches its real Payments (static, part of MA-1); D-09 stock-figure review (at Preview time).

**4. Deferred beyond Phase 1 (owner, 2026-11-11):** D-04 (C-09, C-10), C-11 tax policy, D-05 (C-29), F2 payment retry idempotency. D-11 stays recorded with no action. D-07: no permission change (decided).

**Consolidated Preview checklist (later, not started):**
- P1-01B charts (no invented history; Campaign ROI on IST days, C-31) and P1-02 stock figures (D-09).
- P1-04/P1-04b: posting into a locked period is refused.
- P1-05/05b: over-quantity match refused with the reason; a bill without a PO can be sent and approved; PO numbers skip deleted ones; "Update Draft" and "Mark Discrepancy" save. C-37: creating a bill as approved is refused. After D-13: two concurrent approvals on one PO, only one succeeds.
- C-21: post an approved bill; pay a posted bill (full, then partial on another); pay a customer invoice; each shows one journal and the right balance. Double-click Pay: one payment.
- C-40: convert a quote to an invoice and move a deal to "Invoice Posted": one invoice and one journal each, no error.
- C-36: payroll approve and disburse on a normal workspace.
- C-28: a call without the secret gets 401; `CRON_SECRET` is set.
- C-41 (+ C-24 once done): a new workspace signs in automatically (no token left in the address bar); the same subdomain again is refused and the owner is unchanged; `default` is refused; invite and accept still work.
- C-23 + C-43: a document without a vendor asks for one; a known vendor is reused regardless of case; a double confirm creates one bill.
- C-32: two new challans get different numbers. C-42: Restock says no purchase order was created.
- After P1-03B: hr/crm/project are refused on `/api/accounting/accounts`, and every non-finance role on `/api/accounting/invoices*`; inline "add account" still works on sales and manufacturing product screens and on the inventory deliveries/receipts customer popup; "Generate invoice from bill" still creates a draft (twice in a row C-25).
- Before starting: the deployed commit matches the final Phase 1 commit; Preview environment variables checked; a dedicated test workspace, not `default-tenant`; no AI endpoints called.

## 8. Execution history
| Date | Phase / task | Objective | Files changed | Tests | Result |
|---|---|---|---|---|---|
| up to 2026-11-07 | AI Brain phases 1–6, stabilization, client bugs, intelligence batch | See `AI_BRAIN_STATUS.md` §9 | commits through `109c7aee` | per handoff | — |
| 2026-11-09 | Audit | Independent static audit and Gemini reconciliation | docs only | none | 27 findings (C-01..27) |
| 2026-11-09 | Docs | Documentation and handoff system | `CLAUDE.md`, this file, `AI_BRAIN_STATUS.md`, handoff note | none | Done |
| 2026-11-09 | **Phase 0 / P0-BASELINE** | Baseline and architecture verification (read-only) | `CLAUDE.md` (testing environment, runtime facts, programme rules; rule 7 and client order revised), this file (restructured) | none (static only; no DB or AI calls) | See entry below |
| 2026-11-09 | **Phase 1 / P1-01A** | Read-only investigation of analytics C-01..06 | `CLAUDE.md` (D-01 database rule, autonomy policy), this file, handoff note | none (read-only; no DB, no AI) | Findings and plan in §9 |
| 2026-11-09 | **Phase 1 / P1-01B** | Remove fabricated production analytics (C-01..06) | 6 code files + 1 new test (detail below); `CLAUDE.md`; this file | new test 15/15; `tsc --noEmit` 0 errors; eslint clean; `next build` exit 0 | Fixed but verification pending. **Owner review: provisionally positive (2026-11-09); keep the changes; Preview check outstanding** |
| 2026-11-09 | **Phase 1 / P1-03A** | Read-only security investigation of legacy `/api/accounting/*` (8 handlers) | New `docs/accounting/LEGACY_ACCOUNTING_API_SECURITY.md`; `CLAUDE.md`; this file | none (read-only; no DB, no AI) | Matrix delivered; D-03a..d awaiting owner |
| 2026-11-09 | **Phase 1 / P1-02** | Inventory on-hand correctness (C-07, C-08) and the levels tenant leak (C-34) | 1 new lib, 7 code files, 2 new tests (detail below) | 8 files / 343 tests on a verified disposable DB: 342 passed, 1 failed (C-35, Windows harness, pre-existing); `tsc` 0 errors; eslint clean | Fixed; DB-verified; Preview pending |
| 2026-11-09 | **Phase 1 / P1-04** | Period-lock enforcement on posting paths (C-20) | 3 libs + 6 routes changed; 1 new test; new `docs/accounting/PERIOD_LOCK_ENFORCEMENT.md` | new DB test 16/16; regression 20 files / 208 passed, 0 failed, 0 skipped; `tsc` 0; eslint clean | 4 of 7 path groups done; D-10 for the rest |
| 2026-11-11 | **Phase 1 / C-31** | ROI trend on IST business days | `lib/crm/campaignROITrend.ts`; new `tests/crm/roiTrendBusinessDate.test.ts` (2) | new 2/2 under `TZ=UTC` and `TZ=Asia/Kolkata`, with `analyticsIntegrity` 17/17 each; old code fails 1/2 under UTC; eslint clean | Fixed (Test) |
| 2026-11-11 | **Phase 1 / C-26** | Catalogue comment | `lib/ai/brain/catalogue.ts` (comment) | none needed | Done |
| 2026-11-11 | **Phase 1 / C-23** | No invented "Unknown Vendor" partners | `lib/docIntel/billCreate.ts`, `app/api/document-intelligence/[id]/confirm/route.ts`; new `tests/docIntel/billCreateVendor.testdb.test.ts` (8) | new 8/8 + `ai01DocumentIngestion` 9/9 on a verified disposable replica set; old code fails 6/8; eslint clean | Fixed (DB) |
| 2026-11-11 | **Phase 1 / C-32** | Server-assigned challan numbers | `app/api/sales/delivery-challans/route.ts`, `app/sales/delivery-challans/page.tsx`, `.../popup/DeliveryChallanPopup.tsx`; new `tests/sales/deliveryChallanNumbering.testdb.test.ts` (6) | new 6/6 (old route fails 4/6); `tenantRoutes.testdb` + `reportAudit20261024` 59/59; eslint clean | Fixed (DB) |
| 2026-11-11 | **Phase 1 / C-37 (D-12)** | Bills start as drafts | `app/api/finance/bills/route.ts`; `tests/finance/p105ProcurementQAAudit.test.ts` (G1 now asserts refusal for approved/pending_approval/posted/paid; new G2) | Gemini file 19/19 + `procurementMatching.testdb` 12/12; old route fails 3 of the 4 G1 cases (`posted` was already refused); eslint clean | Fixed (Test) |
| 2026-11-11 | **Security reports** | D-03 (matrix re-confirmed: `app/api/accounting` unchanged since 2026-09-26), D-07, mass assignment (MA-1..MA-8), C-41 boundary check | docs only | none | Awaiting owner decisions |
| 2026-11-11 | **Type check** | All changes so far | — | `tsc --noEmit` 0 errors | — |
| 2026-11-11 | **C-41 follow-up** | Signup billing event best-effort | `app/api/auth/register/route.ts` (try/catch around `appendSubscriptionEvent`); `tests/auth/registerWorkspaceTakeover.testdb.test.ts` (+1) | 22/22 on a verified disposable replica set. Consumers checked: the `created` event is read only by billing history, platform org detail, dashboard recent list and global search; entitlements read only `plan_assigned` | Done (DB) |
| 2026-11-11 | **C-42** | Remove the false Restock success | `app/inventory/alerts/page.tsx`; new `tests/inventory/restockAlertHonesty.test.ts` (2) | 2/2; old page fails 2/2; eslint clean | Fixed (Test) |
| 2026-11-11 | **Owner commits** | 12 Phase 1 commits on `akshit-dev` (`a31fb144`..`37703703`; map in §7) | — | none rerun (docs sync only) | Committed; Preview pending |
| 2026-11-11 | **C-43** | One bill per Document Intelligence confirm | `app/api/document-intelligence/[id]/confirm/route.ts`; `tests/docIntel/billCreateVendor.testdb.test.ts` (+2) | reproduced first (5 × 200, 5 bills); after the fix 10/10 + `ai01DocumentIngestion` 9/9 on a verified disposable replica set; eslint clean; `tsc` 0 | Fixed (DB) |
| 2026-11-11 | **Phase 1 / C-24** | Signup auto-login token: crypto random, hash stored, atomic single use, fragment not query | new `lib/auth/signupToken.ts`; `auth.ts` (authorize token branch); `app/api/auth/register/route.ts` (token lines only); `app/onboarding/signup/page.tsx` (redirect); `app/autologin/page.tsx` (read fragment once, clear it); new `tests/auth/signupToken.testdb.test.ts` (7, drives the real `authorize` with only the NextAuth wrapper mocked), new `tests/auth/signupTokenFragment.test.ts` (2, source) | DB, verified disposable standalone mongod (127.0.0.1:27183, only admin/config/local before; stopped and deleted after): new 7/7 + `registerWorkspaceTakeover.testdb` 22/22 = 29/29; old `auth.ts` + register route fail 4/7 (hash storage, concurrent use, wrong-token case, plain-text token). Mocked/source: `signupTokenFragment` 2/2 + `organizationCreation` 29/29. `tsc --noEmit` 0 errors; eslint clean on all 7 files | Fixed (DB). Not done: browser check of the redirect and fragment clearing (source test only); Preview. Limits: a token issued before deploy no longer works (manual login); auto-login on a `*.vercel.app` Preview host depends on pre-existing host-to-tenant resolution (`lib/tenant/resolution.ts`), unchanged by C-24 |
| 2026-11-11 | **Phase 1 / MA-4** | Finance invoice API integrity | `app/api/finance/invoices/route.ts` (POST: forced draft/`not_paid`/residual = total; account and product tenant checks); `app/api/finance/invoices/[id]/route.ts` (PATCH: transition check, no `posted`, payment fields only via payment branch, lock category per move type, vendor bills payment-only; DELETE refuses vendor bills); new `tests/finance/financeInvoiceIntegrity.testdb.test.ts` (18). Callers: none in the UI (receivables reads `/api/sales/invoices`); tests import the POST (`foreignReference`, `tenantRoutes.testdb`) and C-21 test 8 uses the PATCH payment branch | Verified disposable replica set (`rs0`, 127.0.0.1:27183, only admin/config/local before; stopped and deleted after): new 18/18 (HEAD routes fail 11/18); `billPaymentAtomicity.testdb` (C-21) 10/10 alone; `periodLockPostingPaths.testdb` + `tenantRoutes.testdb` + `foreignReference` + `moduleGate` 180/180. `tsc --noEmit` 0; eslint clean | Fixed (DB). Not done: Preview |
| 2026-11-11 | **C-44 fix (a)** | Posting an approved bill sets residual = total | `app/api/finance/bills/[id]/route.ts` (2 lines in `postPayAndUpdate`); new `tests/finance/billPostingResidual.testdb.test.ts` (9) | Verified disposable replica set (`rs0`, 127.0.0.1:27183, only admin/config/local before; stopped and deleted after): new 9/9; without the two lines 4/9 fail (stale low and high + Mark Paid, scheduled then Execute, post and pay in one request). Regression: `billPaymentAtomicity.testdb` (C-21) 10/10 alone; `billPaymentFields.testdb` (MA-2/3) 17 + `poMatchConcurrency.testdb` (C-39) 6 + `procurementMatching.testdb` 12 + `periodLockPostingPaths.testdb` 27 = 62/62. `tsc --noEmit` 0; eslint clean | Fixed (DB). Not done: Preview; (b) and (c) of C-44 |
| 2026-11-11 | **C-44 investigation** | Stale bill residual vs payment amount | none (a temporary repro test was created, run and deleted) | Disposable replica set (127.0.0.1:27183, only admin/config/local before; deleted after): 7 scenarios reproduced the under/over-payment (C-44 row) | Confirmed; fix proposed, awaiting owner |
| 2026-11-11 | **Phase 1 / MA-2 + MA-3** | Bill payment and accounting fields server-owned | `app/api/finance/bills/[id]/route.ts` (drop client `amountResidual`/`moveType`; unposted residual = total; `paymentState` only schedule or real payment; `paidDate` only with a payment, not stored after a partial one); `app/api/finance/bills/route.ts` (create: `not_paid`, residual = total, no `paidDate`); new `tests/finance/billPaymentFields.testdb.test.ts` (17). Callers checked: bills screen create/update/Post to GL (whole form, echoes stored `amountResidual`, `paymentState`, `moveType`), Schedule Payment `{paymentState: in_payment, paymentScheduledDate}`, Execute Payment `{paymentState: paid, paidDate}`, payables Mark Paid `{status: paid, paidDate}`, payables Add bill (no payment fields) | Verified disposable replica set (`rs0`, 127.0.0.1:27183, only admin/config/local before; stopped and deleted after): new 17/17 (old routes fail 10/17); `billPaymentAtomicity.testdb` (C-21) 10/10 alone; `poMatchConcurrency.testdb` (C-39) 6 + `procurementMatching.testdb` 12 + `p105ProcurementQAAudit` + `matching.test` (mocked) = 44/44; `periodLockPostingPaths.testdb` 27/27; `foreignReference` + `qa/inventorySalesGst` 27/27. `tsc --noEmit` 0; eslint clean | Fixed (DB). Not done: Preview. Known: a bill approved before this change whose stored residual is stale is paid at that stored residual by its first Execute Payment, unless it is edited first (any PATCH resets an unposted residual to the total); re-saving a posted bill with the whole document (all line fields) is refused by the existing posted-amount guard, unchanged |
| 2026-11-12 | **Phase 1 / C-45** | Transfer form save with unchanged status | `app/api/inventory/operations/transfers/[id]/route.ts` (same status → general update; general update drops `qcStatus`/`pickStatus`/`packStatus`); `tests/inventory/stockTransferServerFields.testdb.test.ts` (+1) | Disposable standalone 127.0.0.1:27183 (only admin/config/local before; stopped and deleted after): file 5/5; without the fix the C-45 case fails (4 others pass). eslint clean. Other MA suites, the 85 reruns and tsc not rerun (owner instruction; change is local to one branch) | Fixed (DB); uncommitted (with MA-8); Preview pending |
| 2026-11-12 | **Phase 1 / MA-5..MA-8** | Server-owned fields and status rules (owner Q1–Q5b) | `lib/api/editableFields.ts` (new `dropFields` + `JOURNAL_AUDIT_FIELDS`, `STOCK_TRANSFER_SERVER_FIELDS`, `SALE_ORDER_SERVER_FIELDS`); MA-7 `app/api/finance/journal-entries/route.ts`, `[id]/route.ts`; MA-8 `app/api/inventory/operations/transfers/route.ts`, `[id]/route.ts`; MA-6 `app/api/sales/quotes/[id]/route.ts`, `lib/sales/createQuote.ts`; MA-5 `app/api/sales/sale-orders/[id]/route.ts`; new tests `tests/finance/journalAuditFields.testdb.test.ts` (6), `tests/inventory/stockTransferServerFields.testdb.test.ts` (4), `tests/sales/quoteInvoicedStatus.testdb.test.ts` (4), `tests/sales/saleOrderLegacyPatch.testdb.test.ts` (5) | Disposable replica set 127.0.0.1:27183 (only admin/config/local before; stopped and deleted after): new 19/19; HEAD sources: all 12 security tests fail (the 7 workflow-preservation tests pass on both). Reruns of suites importing the changed files: `foreignReference`, `foreignRefs.testdb`, `stockQuantity`, `quotes.route`, `reportAudit20261024`: 85/85. `tsc --noEmit` 0 errors; eslint clean on changed files. Found C-45 (not fixed) | Fixed (DB); uncommitted; Preview pending |
| 2026-11-12 | **Phase 1 / C-25** | Unique draft invoice names | `app/api/accounting/invoices/route.ts`, `app/api/finance/invoices/route.ts` (pre-generated `_id`, `name: DRAFT-<_id>`; client `name`/`invoiceNumber` ignored); new `tests/accounting/draftNaming.testdb.test.ts` (4) | Disposable replica set 127.0.0.1:27183 (only admin/config/local before; stopped and deleted after): new 4/4; HEAD routes fail 4/4; `financeInvoiceIntegrity.testdb` 18/18 (run once). `tsc --noEmit` 0 errors; eslint clean on changed files | Fixed (DB); uncommitted; Preview pending |
| 2026-11-12 | **Phase 1 / D-03 (P1-03B), commit 1** | Legacy `/api/accounting/*` security | `app/api/accounting/accounts/route.ts`, `invoices/route.ts`, `invoices/[id]/route.ts` (PATCH 410; ~210 lines of unreferenced posting helpers removed), `invoices/from-order/route.ts` (410); `lib/tenant/foreignCustomer.ts` (exports `ownTenantIds`, same behaviour); comments in `lib/accounting/reports.ts`, `tests/ai/aiRuntime/ai14FluxAnalysis.test.ts`; new `tests/accounting/legacyAccountingSecurity.testdb.test.ts` (13); `tests/accounting/legacy-accounts.route.test.ts` (sessions given a role) | Disposable standalone mongod 127.0.0.1:27183 (only admin/config/local before; stopped and deleted after): 16/16 (12 new + 4 existing). HEAD routes: 11/12 new tests fail (the reserved-alias guard passes trivially). Review follow-up: +1 test, `[id]` GET/DELETE for finance, admin and master-admin (200) and hr (403); file 13/13. `tsc --noEmit` 0 errors; eslint clean on changed files | Fixed (DB); committed `82f94d73`; Preview pending |
| 2026-11-11 | **Phase 1 / C-39 (D-13)** | Concurrent PO matching on bill approval | `lib/accounting/matching.ts` (optional `session` on `billedOnPO`, `evaluatePOMatch`, `runPOMatching`, passed as a query option so existing mocks keep working); `app/api/finance/bills/[id]/route.ts` (approval of a PO bill runs PO write + re-evaluation + bill update + matching in one transaction); new `tests/finance/poMatchConcurrency.testdb.test.ts` (6) | Verified disposable replica set (`rs0`, 127.0.0.1:27183, writable primary, only admin/config/local before; stopped and deleted after): new 6/6; `procurementMatching.testdb` 12/12; `billPaymentAtomicity.testdb` 10/10 when run alone (its test 6 failed once when run in parallel with other files: its one-shot global `failCommand` fail point was consumed by another file's `findAndModify`; test interference, not a regression). Old route + matching fail 3/6 (over-PO race: several approved; fitting pair: `billedQty` wrong; rollback). Mocked: `matching.test` + `p105ProcurementQAAudit` 26/26. `tsc --noEmit` 0; eslint clean | Fixed (DB). Not done: Preview. Gemini's H1 still passes because it calls `evaluatePOMatch` directly (evaluation alone takes no lock; the route transaction does); its title now describes the engine, not the route. Bill delete (`recomputePOBilledQty`) and bill create (`runPOMatching` on a new draft) stay outside a transaction (not approvals; `billedQty` is derived and corrected by the next match) |
| 2026-11-10 | **Phase 1 / C-41 (D-15)** | Public registration must not join or take over existing workspaces | `app/api/auth/register/route.ts`; `tests/ai/organizationCreation.test.ts` (reserved names now expect 400; mocks gain `exists`/`save`); new `tests/auth/registerWorkspaceTakeover.testdb.test.ts` (21) | new 21/21 on a verified disposable DB (13/21 fail on the original route, including the race); `organizationCreation` + `orgInvite` 61/61 (mocked); eslint clean; `tsc`: 0 errors in changed files (1 pre-existing error in the uncommitted C-40 test, see §8 C-41) | Fixed (DB level); Preview pending |
| 2026-11-10 | **Phase 1 / C-40** | Quote-to-invoice transaction error on replica sets | `lib/sales/quoteInvoice.ts`, `lib/accounting/salesInvoicePosting.ts` (optional tx); new `tests/sales/quoteInvoiceTransaction.testdb.test.ts` | new 5/5 on a disposable replica set (4/5 fail on the original code; rollback test fails with only the query fix); 18 caller files on the replica set: 239/240 (1 period-lock test timed out under parallel load, 27/27 when rerun alone); 8 caller files on a standalone mongod: 50/50; `tsc` 0; eslint clean | Fixed (DB level); Preview pending |
| 2026-11-10 | **Phase 1 / C-21 (D-14)** | Atomic bill post/payment and invoice payment | new `lib/accounting/financialTransaction.ts`; `lib/accounting/posting.ts`, `lib/accounting/payments.ts` (optional tx); `app/api/finance/bills/[id]/route.ts`, `app/api/finance/invoices/[id]/route.ts`; new `tests/finance/billPaymentAtomicity.testdb.test.ts` | new 10/10 on a disposable replica set (7/10 fail on the old path); 9 regression files passed; `inventorySalesGst` 13/15 (2 pre-existing, now C-40); `tsc` 0; eslint clean | Fixed (DB level); Preview pending; C-40 found |
| 2026-11-10 | **Phase 1 / C-21 (investigation)** | Bill post and payment atomicity, read-only | docs only (`CLAUDE.md`, this file) | none (static; no DB, no AI) | Double-payment race and partial-failure windows confirmed by code reading; fix proposed as D-14 |
| 2026-11-10 | **Phase 1 / C-36** | Payroll approval failed on legacy-chart workspaces (Salary Payable fallback code 2200 collided with GRNI) | `app/api/hr/payroll/[id]/route.ts` (2 lines: `2200` → `Payroll-005`); `tests/accounting/periodLockPostingPaths.testdb.test.ts` (+1 test, 1 comment) | `periodLockPostingPaths.testdb` + `payrollStages`: 29/29 passed on a verified disposable DB (127.0.0.1:27183, stopped and deleted); new test fails on the old code (400 vs 200); eslint clean | Fixed (DB level). Not done: Preview check; the 5100 Salary Expense fallback can also collide with COGS 5100, but only if a legacy-chart tenant renamed or deleted 5200 Salary Expense (left as is); fallback accounts lack `accountName`, so a later feature-seeder run adds a second Net Salary Payable (pre-existing) |
| 2026-11-10 | **Phase 1 / C-28** | `cron/crm/sla-check` must refuse when `CRON_SECRET` is unset | `app/api/cron/crm/sla-check/route.ts` (3 lines); new `tests/crm/slaCheckCronAuth.test.ts` (5) | new test 5/5 (mocked; no DB, no AI); eslint clean on both files | Fixed (Test level). Not done: Vercel env check; unused `validateCronSecret` in `lib/crm/security.ts` still has a `dev-cron-secret` fallback (no callers) |
| 2026-11-10 | **Phase 1 / P1-05b** | Gemini QA follow-up: fix C-38; investigate C-37 and the concurrent-match race (C-39) | `app/api/finance/bills/[id]/route.ts` (1 line); tests: `procurementMatching.testdb` (+3), Gemini's `p105ProcurementQAAudit` A1/A2 flipped to the fixed behaviour | Gemini file 15/15 (mocked); `procurementMatching.testdb` 12/12 on a verified disposable DB; eslint clean | C-38 fixed (Preview pending); C-37 and C-39 await D-12 and D-13 |
| 2026-11-09 | **Phase 1 / P1-05** | Procurement integrity (C-12..16, C-22); C-11 left unchanged | `lib/accounting/matching.ts`, bills `route.ts` + `[id]/route.ts`, purchase-orders `route.ts` + `[id]/route.ts`; tests: `matching.test.ts` (+4), new `tests/finance/procurementMatching.testdb.test.ts` (9) | 8 files / 129 passed, 0 failed, 0 skipped on a verified disposable DB; `tsc` 0; eslint clean | Fixed; DB-verified; Preview pending |
| 2026-11-09 | **Phase 1 / P1-04b (D-10)** | Period locks on stock accounting, payroll and depreciation (owner option b) | `lib/accounting/inventory.ts` (+`stockMoveLockModule`), `app/api/inventory/stock-moves/[id]`, `app/api/hr/payroll/[id]`, `app/api/finance/assets/compute`; +10 tests | lock file 26/26; regression `payrollStages`, `tenantRoutes.testdb`, `qa/inventorySalesGst` 3 files / 44 passed; `tsc` 0; eslint clean | C-20 closed (Preview pending) |
| 2026-11-09 | **QA-P1-05-AUDIT** | Automated QA verification of P1-05 fixes and C-37/C-38/Concurrency findings | 1 new test file: `tests/finance/p105ProcurementQAAudit.test.ts` (15 tests); this file; `CLAUDE.md` | 15/15 passed; no app source modifications | Verified: C-13, C-14, C-15, C-22 working. Confirmed bug: C-38. Confirmed finding: C-37. Confirmed race: concurrency |

### 2026-11-11: Specs ready for implementation (read before starting the next task)
**C-24, signup token (approved; next task).** Today: `app/api/auth/register/route.ts` creates `autologin_` + two `Math.random()` strings, stores it in plain text in `User.tempToken` (5 minutes) and returns it; `app/onboarding/signup/page.tsx` redirects to `/autologin?autologin=<token>&email=<email>&session_active=true` on the new subdomain; `app/autologin/page.tsx` calls `signIn("credentials")` with the token as password; `auth.ts` `authorize` (about lines 159-174) compares with `===`, clears the token and saves (two simultaneous uses can both pass).
- Fix: new `lib/auth/signupToken.ts` (`crypto.randomBytes(32)` hex token; store `sha256` hex in the existing `tempToken` field: no schema change); `auth.ts` consumes atomically (`findOneAndUpdate({ _id, tempToken: sha256(input), tempTokenExpiry: { $gt: now } }, { $unset: { tempToken: 1, tempTokenExpiry: 1 } })`), bcrypt fallback unchanged; signup page puts token and email in the URL fragment (`/autologin?session_active=true#autologin=…&email=…`; `TenantInitializer` keeps the hash when it rewrites the URL); autologin page reads the fragment once (ref, because it waits for the tenant) and clears it with `history.replaceState`. `auth.ts` runs only in Node (middleware imports `auth.config`), so `crypto` is safe there.
- Compatibility: signups in flight at deploy fall back to manual login (stored plain-text tokens no longer match); no migration. Touch only the token lines of the register route (C-41 logic stays).
- Tests: new `tests/auth/signupToken.testdb.test.ts` (hash stored, raw token returned; single use; concurrent use: one wins; expired, wrong and old plain-text tokens refused and password login still works) + a source check that the signup page uses the fragment; rerun `registerWorkspaceTakeover.testdb` and `organizationCreation`.

**C-39 / D-13, concurrent PO matching (approved).** Plan in the P1-05b detail below (§8, item 4): optional `session` on `evaluatePOMatch`, `billedOnPO`, `runPOMatching`; in the bills PATCH, when a PO bill moves to `pending_approval`, `approved` or `posted`, evaluate + bill update + PO `billedQty` write in one transaction (reuse `runFinancialTransaction`), so concurrent matches on one PO write-conflict and the retry refuses. Test on a disposable replica set with two concurrent PATCHes.

**D-03 / P1-03B (approved 2026-11-12; D-03 committed `82f94d73`, C-25 uncommitted):** `docs/accounting/LEGACY_ACCOUNTING_API_SECURITY.md` §6–7.

**Mass assignment (directions approved for MA-2..MA-8; specs awaiting final review; MA-1 needs a decision).** Callers verified 2026-11-11:
- **MA-1** sales invoices (`app/api/sales/invoices/route.ts` POST, `[id]/route.ts` PATCH): `components/sales/invoices/InvoiceForm.tsx` has a "+ Split Payment" editor (`payments` state, sent at about line 481) that saves `payments` directly: no Payment record, no receipt journal; "Mark as fully paid" (`settleInvoiceShortfallWithSystemPayment`) then posts only the shortfall. POS (`PosBillingDialog`) sends `markedFullyPaid: true` (correct path). Options: (A) server ignores client `payments` (keep stored on PATCH, empty on create) and the Split Payment section is removed; payments go through `/sales/payments` (recommended); (B) post each new inline row as a real Payment + journal; (C) defer as a known ledger gap.
- **MA-2** `app/api/finance/bills/[id]/route.ts`: screen flows are Schedule Payment `{paymentState: in_payment, paymentScheduledDate}`, Execute Payment `{paymentState: paid, paidDate}`, payables Mark Paid `{status: paid, paidDate}`, and draft saves echo `moveType: in_invoice`, `paymentState: not_paid`. Fix: always ignore client `amountResidual` and `moveType`; accept `paymentState` only as `in_payment` (from `not_paid`) or `paid` (payment branch); otherwise keep stored; `paidDate` only for the payment.
- **MA-3** `app/api/finance/bills/route.ts` POST: always `paymentState: not_paid`, `amountResidual = amountTotal` (bills page sends `not_paid`; payables sends neither).
- **MA-4** `/api/finance/invoices` (no UI caller; C-21 tests use the PATCH payment path): restrict, don't retire. POST: draft, `not_paid`, residual = total. PATCH: `isValidTransition` on `state`, refuse `posted` (no posting path here), ignore `amountResidual`/`paymentState` outside the payment branch.
- **MA-5** `app/api/sales/sale-orders/[id]/route.ts` (no UI caller; the pipeline uses `/api/sales/pipeline/transition`): `isValidTransition` on `status` (after `toDbStatus`), ignore client `invoiceIds`; `q2cStatus` is already validated by `transitionDeal`.
- **MA-6** quotes: refuse client `status: invoiced` in `app/api/sales/quotes/[id]/route.ts` and in `lib/sales/createQuote.ts` (only `lib/sales/quoteInvoice.ts` sets it). QuoteForm saves `draft`/`sent`.
- **MA-7** journal entries (`app/api/finance/journal-entries/route.ts`, `[id]/route.ts`): ignore client `approvalDetails` and `ledgerUpdatedAt`; the server sets them on transitions. Quick-post stays.
- **MA-8** stock transfers (`app/api/inventory/operations/transfers/route.ts`, `[id]/route.ts`): drop `grnNumber`, `grnDate`, `financeNotified`, `inventoryChecked`, `backorderCreated` from the body (all server-set; the popup only displays them). The `qcStatus` dropdown and QC gate stay.
- Checked and safe: payroll PATCH, expenses (allow-list), stock moves (allow-list + locked fields), bank accounts (no balance fields), sales payments POST, delivery challans. Not reviewed: subscriptions, HR employees, CRM non-financial routes, projects.
- Tests: for each, a mocked route test that fails on today's code, plus the existing tests of the touched routes.

**Consolidated local regression (after all implementation; needs owner approval; don't run piecemeal):** one fresh disposable single-node replica set (`CLAUDE.md` "Replica-set test DB"), Azure-blocking variables. DB: `periodLockPostingPaths`, `procurementMatching`, `billPaymentAtomicity`, `quoteInvoiceTransaction`, `registerWorkspaceTakeover`, `billCreateVendor`, `deliveryChallanNumbering`, `tenantRoutes`, `qa/inventorySalesGst`, `ai01DocumentIngestion`, the P1-02 stock files, plus the new C-24, C-39, D-03 and MA tests. Mocked: `analyticsIntegrity`, `stockQuantity`, `matching`, `p105ProcurementQAAudit`, `slaCheckCronAuth`, `organizationCreation`, `orgInvite`, `roiTrendBusinessDate`, `restockAlertHonesty`, `payrollStages`, `customerPaymentPosting`, `payments`, `journal-validation`. AI Brain mocked: `brain.test.ts`, `destructiveRefusal`, `planEntitlements`. Then `tsc --noEmit` and one `next build`. A slow test timing out under parallel load is rerun alone before being treated as a failure (`CLAUDE.md`).

### 2026-11-10: Phase 1 / C-41 (detail)
1. **Investigation:** every `ownerUserId` writer was traced. `org/create` (session), `master-admin/tenants` and `lib/platform/organizations/create.ts` (platform capability) all refuse existing and reserved subdomains and create the organisation and its owner admin in one request, so no legitimate flow needed public signup to claim an existing organisation. Invitations (`org/invite`, `org/accept`: admin-only, 32-byte token, 7 days, session email must match, seat limit) are unchanged. The only other caller of the route is `/onboarding/signup` (always sends a subdomain); `components/auth/SignUpForm.tsx` (no subdomain) is mounted nowhere. Master-admin edits the owner's credentials and deletes by `ownerUserId`, so a takeover also redirected those actions.
2. **Reproduction before the fix (disposable DB, 8/8):** existing workspace joined as admin and owner with the flag unset, `true` and `FALSE`; 403 only with `false`; no subdomain or `default` joined `default-tenant` as admin; a user-less organisation was claimed.
3. **Fix (one route):** subdomain from body or header, trimmed and lower-cased; 400 if missing, reserved (`isReservedSubdomain`) or not a DNS slug; 409 if `Organization.exists` or `User.exists` for that tenant id; organisation created first (E11000 gives 409, so a concurrent loser writes nothing); then the admin user and owner assignment; on any failure there the user (if created) and the new organisation are deleted; the subscription `created` event is appended only after success (it used to precede user creation). COA seeding, the response shape and the `tempToken` (C-24) are unchanged. The per-tenant duplicate-email check is gone because the tenant is always new.
4. **Concurrency:** 6 simultaneous signups for one new subdomain give one 201 and five 409; one organisation, one admin, owner = that admin, one billing event, no orphaned users. The unique index on `Organization.subdomain` is preserved.
5. **Tests:** `tests/auth/registerWorkspaceTakeover.testdb.test.ts` 21/21: new workspace (COA and event included); existing workspace refused with the flag unset, `true`, `false` and `FALSE`, with owner, users, accounts and events unchanged; new workspace under each flag; the same email can create another workspace; 8 bad subdomains with no writes; users without an organisation; a user-less organisation; the race; a forced admin-creation failure removes the organisation and the name stays usable. Against the original route 13/21 fail. `organizationCreation` + `orgInvite` 61/61 (mocked; covers master-admin and platform creation and invitations). Disposable `mongod` on 127.0.0.1:27183 (bindIp checked in the log, fresh dir), stopped and deleted afterwards.
6. **Not verified / remaining:** Preview; `ALLOW_PUBLIC_REGISTRATION` on Vercel (now has no effect; left untouched); the client's database (never accessed): anyone who joined another workspace this way before the fix keeps that access and may be the recorded owner, which needs a separate check by the owner. The signup screen still has no availability check before submit (UX, unchanged); the invitee-without-account gap (D-15). SUPERSEDED (2026-11-10): the `q.notes` type error in `tests/sales/quoteInvoiceTransaction.testdb.test.ts:88` was fixed (`customerNotes`, a declared field); `tsc` 0 errors; that file 5/5 on a disposable replica set.
7. **Boundary check (2026-11-11, read-only):** a concurrent loser writes nothing (E11000 before any user); compensation deletes only this request's user and organisation by `_id`; a chart-of-accounts failure after admin creation is caught and logged, and the workspace keeps its owner (pre-existing best-effort behaviour, unchanged). **One minor defect, not fixed (awaiting owner):** if `appendSubscriptionEvent` throws after the admin is created, the route returns 500 although the workspace exists (no billing event; a retry then gets 409; the owner can still sign in with the password). Proposed: make the event best-effort (log the error), like the chart seeding. A crash between organisation and admin creation (function timeout) can still leave a user-less organisation, which master-admin must delete (accepted in D-15).

### 2026-11-10: Phase 1 / C-40 (detail)
1. **Callers:** `POST /api/sales/quotes/[id]/convert-to-invoice` and `createInvoiceForOrder` (pipeline "Invoice Posted", `lib/sales/pipelineDeals.ts`). Both reuse the returned `invoice`/`quote` documents.
2. **Root cause 1, reproduced:** `convertQuoteToInvoice` started a transaction only on a replica set or sharded cluster, then ran `Organization.findOne` and `Customer.findOne` in parallel (`Promise.all`) on the same transaction session. The server then saw an out-of-order transaction number and failed the conversion. It was random: 2-3 of 15 `inventorySalesGst` tests failed per run on a disposable replica set, and 15/15 passed once only the reads ran one after the other. Standalone `mongod` never starts the transaction, so earlier runs didn't see it. Atlas production does.
3. **Root cause 2, reproduced:** `postSalesInvoiceJournal` wrote the sales journal without the session. When a later step failed and the transaction aborted, the invoice rolled back but the revenue journal stayed (`invoices 0, journals 1` with only the query fix). A retry reused it through the `Q2C/<quote>` idempotency key; without a retry it stayed orphaned.
4. **Fix (2 files, no API, schema or calculation change):** reads run one after the other; `postSalesInvoiceJournal` takes an optional `tx` (idempotency lookup and journal insert in the session; its other callers pass nothing, so they're unchanged); `journal.posted` is queued and runs after `commitTransaction`; `finally` detaches the ended session from `invoice` and `quote` and awaits `endSession()`. Invoice numbering (`getNextSequence`) stays outside the transaction, as before (an aborted conversion can still skip a number).
5. **Why not `runFinancialTransaction`:** it would add a retry loop (each retry takes a new invoice number), drop the standalone compensation path and refuse production without a replica set (503). Those are behaviour changes beyond this fix. The manual start/commit/abort and the quote lock stay; transient errors still surface to the user, who can retry safely.
6. **Tests:** new `tests/sales/quoteInvoiceTransaction.testdb.test.ts` (requires a replica set) **5/5**: conversion in a transaction (one invoice, one journal, IGST unchanged, event after commit, documents saveable afterwards), rollback (no invoice, no journal, quote released, no event), retry after failure (1 + 1), route caller 201, pipeline caller under concurrency (1 + 1). Against the original code 4/5 fail; with only the query fix the rollback test fails (orphan journal).
7. **Regression:** 18 caller/posting files on the replica set: 239/240. The 1 failure was the period-lock sales-posting test timing out (21 s) under parallel load; rerun alone, 27/27. 8 quote/sales files on a fresh standalone `mongod`: 50/50 (compensation path unchanged). Both disposable databases (fresh dirs, 127.0.0.1:27183) were stopped and deleted.
8. **Remaining:** Preview on Atlas not done. Invoice number gaps on aborted conversions are unchanged.

### 2026-11-10: Phase 1 / C-21 implementation (D-14, detail)
1. **Owner approval:** D-14 transaction approach approved 2026-11-10. Explicitly out of scope: D-13 (C-39), F2 idempotency key or duplicate-reference rule.
2. **Pre-checks:** customer-invoice payments (`PATCH /api/finance/invoices/[id]`) had the same defect (receipt journal inserted, then `invoice.save()`), so they got the same protection. All payment/open-item account resolvers are read-only. Mongoose 8.24 / driver 6.21: `session.withTransaction` reruns the callback on `TransientTransactionError` and retries commit on `UnknownTransactionCommitResult`; a document loaded with `.session(s)` saves in that session.
3. **New `lib/accounting/financialTransaction.ts`:** `runFinancialTransaction(fn)`: with transaction support (replica set, sharded, load-balanced) runs `fn(tx)` in `withTransaction`, with a fresh `afterCommit` queue per attempt, and runs the queue once after commit. Without it: `NODE_ENV=production` throws 503 (never non-atomic); other environments run the old path (`fn(null)`). `reloadUnchanged` reloads the document in the transaction and returns 409 if its `updatedAt` differs from the validated copy.
4. **`lib/accounting/posting.ts`:** optional `tx` on `createJournalEntry`/`createPostedJournalEntry` (insert in the session; `journal.posted` queued for after commit) and optional `session` on `nextJournalEntryName`/`buildJournalEntryPayload`. **`lib/accounting/payments.ts`:** optional `tx` on `postInvoicePayment`. Callers that pass nothing behave exactly as before.
5. **Bills PATCH:** validation (auth, tenant, foreign refs, period locks, edit rules, PO gate, transitions) is unchanged and runs first. Only when the request posts or pays, the post branch, the payment branch and the final `findOneAndUpdate($set: body)` run in one transaction. Each attempt reloads the bill, re-applies the pending financial fields and works on a copy of the body. `runPOMatching` and the response reload stay after commit. Draft edits and other non-financial PATCHes are unchanged (no transaction).
6. **Invoices PATCH:** only when a payment is requested, the header fields, the receipt journal and `invoice.save()` run in one transaction on a reloaded invoice. `logActivity` runs after commit.
7. **Side effects outside the transaction (by design):** `ensureChartOfAccounts` (idempotent seeding), `journal.posted` (after commit), `runPOMatching` (after commit, errors swallowed, unchanged), `logActivity`.
8. **Behaviour changes:** a request that loses a race gets **409** ("changed by another request") instead of double-posting; production without transaction support gets **503**. No API shape, permission, accounting, journal-amount, period-lock or schema change.
9. **Tests (disposable single-node replica set `rs0`, 127.0.0.1:27183, `enableTestCommands=1`, fresh data dir checked: only admin/config/local; stopped and deleted afterwards):**
   - New `tests/finance/billPaymentAtomicity.testdb.test.ts`: **10/10 passed**. Concurrent full payments (1 journal, residual 0); concurrent partials (ledger paid = total - residual); save failure after the payment journal (nothing written); aborted post-and-pay on an approved bill (bill journal rolled back too); events only after commit; a `failCommand` transient error retried (callback ran twice, 1 journal, 1 event); invoice concurrent receipts and invoice save failure; production without transactions gives 503; draft edit needs no transaction.
   - **Proof the tests bite:** with the old non-atomic path forced, 7 of the 10 fail (double payment reproduced on a real DB). Restored afterwards.
   - Regression on the same replica set: `periodLockPostingPaths.testdb`, `procurementMatching.testdb` and the mocked `customerPaymentPosting`, `journal-validation`, `payments`, `adminDashboardPerformance.route`, `foreignReference`, `p105ProcurementQAAudit`, `salesBlockedCases`: all passed. `inventorySalesGst`: 13/15. The 2 failures are pre-existing and unrelated (same failures with the committed `posting.ts`/`payments.ts`): new **C-40**.
   - `tsc --noEmit` 0 errors; eslint clean on all changed files.
10. **Not verified:** Preview/Atlas behaviour (owner); the standalone fallback is the old code path and proves nothing about production atomicity.
11. **Remaining risks:** F2 (client retry after a committed payment posts again) is still open, by owner decision. Count-based journal names can still collide (500, nothing written). The legacy `/api/accounting/invoices/[id]` posting (D-03) is not covered. A Vercel environment with `NODE_ENV=production` on a non-replica-set DB would now refuse posting (Atlas is a replica set, so this shouldn't happen).

### 2026-11-10: Phase 1 / C-21 investigation (detail, static only)
1. **Scope:** `PATCH /api/finance/bills/[id]` (`ensureBillPostingJournal`, posting and payment branches), `lib/accounting/payments.ts::postInvoicePayment`, `lib/accounting/posting.ts::createJournalEntry`. `PATCH /api/finance/invoices/[id]` (customer invoices) uses the same payment helper. The legacy `/api/accounting/invoices/[id]` has its own posting (D-03 scope). No cron or background job posts bills or payments.
2. **Write sequence, post (`state: posted`, bill approved):** (a) `JournalEntry.findOne({header.ref: bill.name})`; (b) create the posted `JE/<bill>` journal (or update an unposted one); (c) `safeEmitEvent("journal.posted")` (AI runtime, outside any transaction); (d) `bill.save()` (state posted, journalId); (e) `Invoice.findOneAndUpdate($set: body)`; (f) `runPOMatching` (errors swallowed).
3. **Write sequence, pay (`paymentState: paid` or `paymentAmount`):** (a)-(c) if the bill is still approved (state set in memory only); `ensureChartOfAccounts` (seeding upserts); residual read from the in-memory bill; `nextJournalEntryName` (count + 1); create the posted payment journal; emit event; residual/paymentState changed in memory; `bill.save()`; then (e) and (f).
4. **Already safe:** period-lock checks run before any write (C-20). Bill-journal creation is idempotent on retry and safe under concurrency: its name `JE/<bill>` is unique per tenant (`header.name + tenantId` index), and a posted one is reused.
5. **Failure scenarios:**
   - **F1, concurrent payments (main risk):** two PATCHes read the same residual; each inserts a payment journal; both save the same residual. Full payment twice: ledger shows it paid twice, bill shows paid once. Two partial payments of 30 on 100: ledger 60 paid, bill residual 70. The count-based journal name only blocks this when both requests compute the same number.
   - **F2, retry after a lost response or failed save:** the payment journal is written, then `bill.save()` fails or the client times out and retries. No idempotency key, so the retry posts a second payment journal against the unchanged residual.
   - **F3, pay-on-approved fails part-way:** the bill journal is posted, then the payment step throws (no payment account, amount 0, journal-name collision). The bill stays `approved` in the DB while its purchase journal is posted. Heals on a successful retry; otherwise the ledger shows a payable for an unposted bill.
   - **F4, post then save fails:** journal posted, bill still approved. Heals like F3.
   - **F5, events on failure:** `journal.posted` is emitted for journals whose bill update later fails.
   - Side note, not C-21: `nextJournalEntryName` uses count + 1, so deleted journals can cause lasting name collisions (same class as C-12).
6. **Recommended minimal fix (D-14, not implemented):** in the bills PATCH, when the database supports transactions (reuse the topology check in `lib/sales/quoteInvoice.ts`, moved to a shared helper), run the post and payment branches in `session.withTransaction`: reload the bill with the session, pass the session to journal find/create and the bill save, and emit `journal.posted` after commit. Two concurrent payments both write the bill document, so one write-conflicts and `withTransaction` retries it against the new residual (fixes F1, F3, F4, F5). Without a replica set (local dev and tests) today's behaviour stays (documented limit). Optional guard that works on any topology: a `__v` compare-and-set on the bill before the payment journal, 409 on conflict (fixes F1 only).
7. **Implications:** an optional `session` parameter through `createPostedJournalEntry`, `createJournalEntry` and `nextJournalEntryName` (existing callers unchanged); `ensureChartOfAccounts` stays outside the transaction. Atlas supports transactions; the standalone test `mongod` does not. F2 (client retry after a committed payment) is **not** fixed by transactions: it needs an idempotency key or a duplicate-reference rule, which is an API/business change (owner decision, not proposed now). Customer-invoice payments share the helper and need the same wrapper to be covered.
8. **Tests planned:** DB tests on a disposable single-node replica set (`mongod --replSet rs0` + `rs.initiate()`): two concurrent full payments give exactly one payment journal and residual 0; two concurrent partial payments keep ledger paid = total - residual; a payment failure on an approved bill (no payment account) leaves no bill journal; a failing bill save (mocked) leaves no journal; `journal.posted` is emitted only after commit; one standalone-fallback test that today's behaviour is unchanged. Regression: `periodLockPostingPaths.testdb`, `procurementMatching.testdb`.
9. **Relation to D-13:** same route, same transaction helper, same replica-set test setup, but a different defect (C-39 is PO matching on approval; C-21 is bill posting and payment). Separate decision (D-14), best implemented as one change with D-13.

### 2026-11-10: Phase 1 / P1-05b (detail)
1. **Input:** Gemini's mocked QA file `tests/finance/p105ProcurementQAAudit.test.ts` (15/15) confirmed C-38, C-37 and the concurrent-match race (now C-39).
2. **C-38 fix:** in `PATCH /api/finance/bills/[id]`, `if (body.state === currentBill.state) delete body.state;` runs just before transition validation.
   - **Callers checked:** `isValidTransition` is also used by the legacy `/api/accounting/invoices/[id]` and the stock transfers route. Both are unchanged; the shared validator is untouched.
   - **Why it's safe:** a PATCH without `state` was always accepted, so this adds no capability. The posted-amount guard, the PO gate on real transitions and invalid transitions (for example `approved -> draft`, `pending_approval -> draft`) all behave as before.
   - **Effect:**
     - "Update Draft" (the screen sends the whole populated bill with `state: draft`) now saves.
     - "Mark Discrepancy" on a draft bill without a PO saves.
     - On a PO bill, the server match still overwrites the discrepancy marking (existing P1-05 behaviour).
3. **C-37 investigation (no change):** callers of `POST /api/finance/bills`:
   - `/finance/bills` create: `state` is `draft` (new form and AI prefill). "Post to GL" only PATCHes existing approved bills.
   - `/finance/payables` "Add bill": no `state` (it sends `status: 'pending'`, which isn't a bill field). Note: it sends no `partnerId`, only the vendor name and email, which the route resolves.
   - `scripts/hsn-gst-browser-acceptance.js`: no `state`.
   - Not through the route: Document Intelligence (`lib/docIntel/billCreate.ts`, model, `draft`) and migration (`lib/migration/importer.ts`, model, `posted` historical bills).
   - The AI Brain and AI Runtime have no bill-creation tool.
   - **Conclusion:** nothing legitimate in the repo creates approved or pending bills through this route. The minimal fix is a 400 for any non-draft `state` on POST, next to the existing `posted` refusal (D-12).
   - **Possible regression:** an external client outside this repo that creates approved bills. None is known.
4. **Concurrency investigation (C-39, no change):**
   - **Existing mechanisms:**
     - Transactions are used in only 2 places: `crm/leads/[id]/convert` and `lib/sales/quoteInvoice.ts`. The second runs one only when `supportsMongoTransactions()` sees a replica set or sharded cluster (Atlas yes; the standalone local test `mongod` no) and otherwise continues without.
     - Atomic conditional updates are used as claim locks (the AI executor's `params.executing`).
     - No model sets `optimisticConcurrency`.
   - **Where the race is:** `evaluatePOMatch` reads the other matched bills, and the bill is marked `matched` later (by `runPOMatching` after the PATCH). Two evaluations in that window each miss the other.
   - **Proposed minimal fix (D-13):**
     - Add an optional `session` to `evaluatePOMatch`, `billedOnPO` and `runPOMatching`.
     - In the bills PATCH, when a PO bill moves to `pending_approval`, `approved` or `posted`, run evaluate, the bill update (`state` plus `poMatchStatus`) and the PO `billedQty` write in one `session.withTransaction`, reusing the `quoteInvoice` detection.
     - Because both transactions write the same PO document, one gets a write conflict, and `withTransaction` retries it; the retry sees the first bill as matched and refuses.
     - Without a replica set it falls back to today's behaviour (documented limit).
     - No schema change.
   - **Alternative:** a PO lease field claimed with an atomic `findOneAndUpdate`. It works without transactions but is a schema change.
   - **Impact on workflows:**
     - Approval of a PO bill gets one extra transaction round trip.
     - A losing concurrent request gets the normal "PO matching is required…" 400.
     - Payment and posting order are unchanged.
     - It doesn't fix C-21 (journal and payment atomicity), but uses the same mechanism.
   - **Tests needed:** a DB test with two concurrent PATCHes. This needs a single-node replica set (`mongod --replSet` plus `rs.initiate()`) on the disposable database.
5. **Tests:**
   - Gemini's file after flipping A1/A2 (they asserted the bug): **15/15 passed** (mocked).
   - `tests/finance/procurementMatching.testdb.test.ts`, re-run because its route tests go through the changed PATCH path: **12/12 passed** (9 existing + 3 new C-38 tests: the real screen payload, Mark Discrepancy, and transitions and the PO gate still enforced). Disposable `mongod` on `127.0.0.1:27183` (bindIp checked in the log), stopped and deleted afterwards.
   - eslint clean on 3 files.
6. **Skipped:**
   - The other 7 files of the 129-test P1-05 set: their paths don't send a same-state `state`.
   - `tsc`: no types changed.
   - The full suite and `next build`.

### 2026-11-09: Phase 1 / P1-05 (detail)
1. **Handover reconciliation:** the 2026-11-09 handover asked to finish D-10 first. It was already done (P1-04b): the code has the checks in `postStockMoveAccounting`, payroll approve/disburse and `assets/compute`. The AI Runtime `post_journal` was already accountant-locked, and `postStockMoveAccounting` has one caller. Nothing was redone or re-run. The handover's procurement IDs differ from this register (its C-12 = our C-13, C-13 = C-14, C-14 = C-15, C-15 = C-22, C-22 = C-12); same scope, and this register's IDs are used.
2. **Root causes:**
   - `runPOMatching` added the bill's quantity to `billedQty` on every run, and it runs after every bill PATCH (C-13).
   - It compared each bill line on its own against PO and received quantities (C-14).
   - The approval gate read `body.poMatchStatus` (C-15).
   - It reset bills without a PO to `pending`, after the UI had marked them matched (C-16).
   - The PO PATCH applied `$set: body` to lines (C-22).
   - PO numbers came from `count + 1` (C-12).
3. **Fix:**
   - `lib/accounting/matching.ts`:
     - new `evaluatePOMatch` (no writes; cumulative over other matched, non-cancelled bills, per product);
     - `runPOMatching` uses it and recomputes `billedQty` for every PO line;
     - no status reset without a PO;
     - new `recomputePOBilledQty` (called after a bill delete).
   - Bills `[id]` PATCH: for bills with a PO reference, the request's `poMatchStatus` is dropped, the gate uses `evaluatePOMatch` on the edited lines and match type, and a refusal names the discrepancy. Bills without a PO keep the existing client-marking blocks.
   - Bills POST: a PO bill starts `pending` until the server match runs.
   - PO PATCH and POST: received and billed quantities can't come from the client.
   - PO POST: skips numbers already taken.
4. **Not changed:**
   - C-11 (flat 18%).
   - Receipt matching (`matchStockMoveToPO`/`matchStockTransferToPO`): an executed move or posted transfer can't be re-executed (`isValidStockMoveTransition`, `DOCUMENT_STATUS_TRANSITIONS`), so `receivedQty` isn't double-counted (static).
   - The other 11 count-based numbering routes.
   - Schemas, permissions, API shapes, and the default 2-way match type.
5. **Tests:**
   - Mocked `tests/accounting/matching.test.ts`: 7/7 (3 existing, 4 new).
   - DB run, `QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1 MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_unit`, Azure blocked:
     - new `procurementMatching.testdb` (9);
     - `matching`;
     - `ai06PayablesOperations` (imports matching);
     - `periodLockPostingPaths.testdb`, `tenantRoutes.testdb`, `foreignReference`, `foreignRefs.testdb` and `qa/inventorySalesGst` (all call the bill or PO routes).
     - **Result: 8 files, 129 passed, 0 failed, 0 skipped.**
   - `tsc --noEmit` 0 errors; eslint clean on 7 files.
   - Isolation: `mongod` 8.2.6 on `127.0.0.1:27183` (bindIp checked in its log). It was stopped and its data folder deleted. The owner's Atlas database was not touched.
6. **Not run:** full suite and `next build` (no new routes or exports; the change is limited to procurement).
7. **Behaviour change (intended):**
   - Over-billed PO bills can't reach approval, even if the client says "matched".
   - A second bill for an already fully billed quantity is a mismatch.
   - Stored `billedQty` values that were inflated are corrected the next time a bill on that PO is matched; no data migration.
8. **Remaining risks:**
   - Two bills on the same PO approved at the same instant could both match (no transaction; C-21 class).
   - Bills matched by the old, client-trusted path still count towards the cumulative check.
   - New C-37 and C-38.

### 2026-11-09: QA Automation Audit of P1-05 Procurement Fixes (detail)
1. **Objective:** Rigorous automated regression testing of P1-05 procurement fixes and associated findings (Tasks A through H) via mock/route tests without modifying application source code or touching Atlas/production DBs.
2. **Results Summary:**
   - **Task A (C-38): Confirmed Bug.** Bills `PATCH /api/finance/bills/[id]` rejects same-state transitions (`draft -> draft`) with HTTP 400 `"Invalid state transition from draft to draft"`. Tested in A1 (ordinary save on draft bill), A2 (mark discrepancy on draft non-PO bill), and A3 (mark discrepancy on pending_approval non-PO bill). Root cause: lines 274-279 validate transitions against `DOCUMENT_STATUS_TRANSITIONS['draft'] = ['pending_approval', 'cancelled']`, which omits `'draft'`.
   - **Task B (C-15): Confirmed Working.** Server recalculates PO matching independently via `evaluatePOMatch`. Manipulated client payloads (`poMatchStatus: "matched"`) are discarded for bills referencing a PO and mismatches return HTTP 400 (B1). Clean matches transition smoothly to `pending_approval` (B2).
   - **Task C (C-14): Confirmed Working.** Multi-bill and multi-line cumulative checks verified. Over-billing is rejected when prior bills already consumed PO quantities (C1), or when multiple bill lines on the same bill sum to exceed PO quantity (C2).
   - **Task D (C-22): Confirmed Working.** Line quantity tampering prevented. D1 verified that PATCH strips `receivedQty` and `billedQty` from line updates and dotted paths, preserving database values. D2 verified that POST enforces `receivedQty: 0, billedQty: 0` on new POs.
   - **Task E (C-13): Confirmed Working.** Idempotent `billedQty` calculation verified. Repeated bill matching does not double count (E1). Cancelled bills are excluded from `recomputePOBilledQty` (E2).
   - **Task F (C-12): Verified Sequencing Behavior.** Intermediate deleted PO gaps are not reused; sequence advances past existing records (F1). Tail deleted PO sequence reuses the deleted sequence number when count decreases and `exists` returns false (F2).
   - **Task G (C-37): Confirmed Vulnerability.** `POST /api/finance/bills` allows direct creation of bills in `approved` status (G1 returns HTTP 200 with `state: "approved"`). Route checks `body.state === 'posted'` but does not reject `body.state === 'approved'`, bypassing approval gates.
   - **Task H: Confirmed Concurrency Race Condition.** In the absence of transactional locking, two simultaneous approval requests against the same PO both evaluate against the current state and both pass, resulting in cumulative over-billing exceeding PO quantities (H1).
3. **Test Suite:** `tests/finance/p105ProcurementQAAudit.test.ts` (15 tests, 15 passed, 0 failed). No application code modified.

### 2026-11-09: Phase 1 / P1-04 (detail)
1. **Objective:** apply the existing period lock to posting paths that skipped it, using existing categories only. No new rules.
2. **Mapping:** see `docs/accounting/PERIOD_LOCK_ENFORCEMENT.md`.
   - **sales:** sales invoices, customer payments, mark-fully-paid.
   - **sales or purchases, by document:** invoice and bill payments, on the payment date.
   - **purchases:** expenses (expense date and posting date).
   - **accountant:** reversals (reversal date).
3. **Files:**
   - `lib/accounting/transactionLock.ts` (+`lockModuleForMoveType`)
   - `lib/accounting/salesInvoicePosting.ts` (+ optional `previousInvoiceDate`)
   - `lib/accounting/payments.ts` (both posting functions)
   - `lib/sales/paymentAllocation.ts`
   - `app/api/sales/invoices/[id]/route.ts`
   - `app/api/sales/payments/[id]/route.ts`
   - `app/api/finance/invoices/[id]/route.ts`
   - `app/api/finance/bills/[id]/route.ts`
   - `app/api/finance/expenses/[id]/route.ts`
   - `app/api/finance/journal-entries/[id]/reverse/route.ts` (the reversal date is computed once; same value as before)
4. **Partial-write analysis:** two routes write before posting.
   - `PATCH /api/sales/payments/[id]` reverses invoice allocations before posting.
   - `PATCH /api/finance/bills/[id]` may post the bill journal before the payment.

   Both now check up front. Mark-fully-paid checks before creating a payment. All other callers already roll back on a posting error.
5. **Tests:**
   - New `tests/accounting/periodLockPostingPaths.testdb.test.ts`: **16/16 passed.**
   - Regression checkpoint (shared posting functions changed): 6 accounting and lock suites, 11 sales suites, `qa/inventorySalesGst`, `ai/foreignReference`, `ai/tenantRoutes.testdb`. **20 files, 208 passed, 0 failed, 0 skipped.**
   - Type check 0 errors; eslint clean on 11 files.
   - Ran on the disposable local `mongod` (`127.0.0.1:27183`, verified from its log), stopped and deleted afterwards.
6. **Not run:** the full suite (changes are limited to accounting and sales posting); `next build` (no new exports or routes).
7. **Not done:** stock accounting, payroll and depreciation (D-10); the legacy `/api/accounting/invoices/[id]` posting, which belongs to D-03 (recommended for retirement).
8. **Behaviour change (intended):** in a locked period, these postings are now refused:
   - sales invoices, edits and cancellations;
   - customer payments and voids;
   - invoice and bill payments;
   - expense posting;
   - reversals.

   Open periods behave as before.
9. **Not verified:** owner Preview, and real lock settings per tenant.

### 2026-11-09: Phase 1 / P1-02 (detail)
1. **Objective:** one correct on-hand figure everywhere, whichever sign convention a writer used. Stabilization only; no new behaviour.
2. **Root cause:** 5 writers and 6 readers of `Stock`.
   - Writers: stock moves store `out` negative; transfers and manufacturing store `out` positive; manual counts store signed adjustments; migration stores positive `in`.
   - Readers disagreed: a raw sum (which also counted reservations as stock), a type-aware sum, and a transfer check that ignored adjustments and matched string ids against ObjectIds.
3. **Fix:** new `lib/inventory/stockQuantity.ts` (`effectiveQuantity`, `EFFECTIVE_QUANTITY`, `NOT_RESERVED`, `productObjectIds`), used by:
   - `lib/inventory/stockGuard.ts` (both guards and `getOnHandQuantity`; this also feeds the AI `stock_level`, BOM shortages and the stock adjustment checks);
   - `lib/inventory/summaryMetrics.ts` (dashboard and AI `inventory_summary`);
   - `app/api/inventory/stock/route.ts` GET;
   - `app/api/inventory/stock/levels/route.ts` (now also tenant-scoped, C-34);
   - `app/api/inventory/operations/transfers/[id]/route.ts` availability (C-08);
   - `lib/aiRuntime/inventory/detect.ts` (negative-stock and count-variance detectors).
   - Plus a comment correction in `models/inventory/Stock.ts`.
4. **Not changed:**
   - Writers, schemas, API response shapes, costing, the stock guard rules, and data. Historical rows of either convention are now read correctly, so no migration is needed.
   - MO issue still has no stock guard or journal (C-10, separate).
   - SO shipping still uses `InventoryItem` (C-09, separate).
5. **Tests:**
   - New `tests/inventory/stockQuantity.test.ts` (14, mocked).
   - New `tests/inventory/stockOnHand.testdb.test.ts` (5, real DB): mixed-convention ledger nets to 0 (the old sum gave 19); the guards block; metrics agree; the stock GET is correct; levels doesn't leak another tenant's 77 units.
   - Re-run because they exercise the changed readers: `ai11InventoryCogs`, `brainSummaries.testdb`, `brain.test.ts`, `inventoryMemoryQueryRbac`, `brainLookupEntities`, plus `dbHarnessSafety`.
   - **Result: 8 files, 343 tests, 342 passed, 1 failed, 0 skipped.** The failure is C-35, a Windows `cmd.exe` quoting problem in a source-grep test, unrelated to the change.
   - Command: `QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1 MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_unit`, Azure blocked.
6. **Database isolation (verified before running):**
   - A cached `mongod` 8.2.6 was started with `--bind_ip 127.0.0.1 --port 27183` and a data folder in the session scratchpad.
   - `disposableMongo.ts` rewrites every connection to `127.0.0.1:27183/aupulens_test_*` and refuses anything else, and nothing loads `.env`.
   - The database was stopped and its data deleted afterwards. The owner's Atlas database was never touched.
7. **Not run, and why:**
   - Full suite: not justified for a change limited to inventory readers.
   - `next build`: no new exports, routes or bundles; `tsc` covers it.
   - P1-01B chart tests: their code is unchanged.
8. **Not verified:**
   - Transfer availability on a real database (the route's helper isn't exported; covered by a unit test and a source scan).
   - Real tenant data on Preview.
9. **Regression risk: medium for displayed figures.** On-hand drops wherever transfers, MO issues or reservations had inflated it. This is intended, but users will see different numbers (D-09). The negative-stock guard may now refuse movements it used to allow, because it now sees the true lower quantity. That is also intended.
10. **Backward compatibility:** API shapes are unchanged; `stock/levels` returns 0 for ids it can't read, as before.

### 2026-11-09: Phase 1 / P1-01B (detail)
1. **Objective:** production charts show only real records; honest empty states; Campaign ROI on `roi-trend` (D-02); demo label (D-08).
2. **Inspected:** every `TradingLineChart`, `DailyBrickBarChart` and `DraggableVisualization` consumer (9 + 7 + 7 call sites); the `roi`, `roi-trend` and `campaigns` routes and the 3 `roi` consumers; `lib/crm/campaignROITrend.ts`; the chart draw routine (empty, single-point and negative-value handling).
3. **Files changed:**
   - `components/charts/TradingLineChart.tsx`:
     - `exactData` defaults to `true`; new `emptyMessage` prop with an overlay; the canvas is cleared when empty.
     - The y-axis goes below 0 only for real negative values; non-negative data is unchanged.
     - Extracted pure helpers `toChartPoints` and `periodStatsOf`, behaviour unchanged.
   - `components/crm/CampaignROIChart.tsx`:
     - The generator and fake initial state are removed; it fetches `ROI_TREND_ENDPOINT` = `/api/crm/reports/roi-trend`.
     - The `RoiTrendPoint` type is imported from the API module (type only).
     - Loading, error and empty states; `roiPointsWithBudget` starts the series at the first budgeted day; current ROI shows "—" with no budget.
   - `components/crm/PipelineTrendChart.tsx`: the 730-day synthesis and the unused generator import are removed; "By stage" mode has an empty state.
   - `components/finance/DraggableVisualization.tsx`: no `seedDemonstration`; "No data to display yet." for empty data (covers the 4 manufacturing pages and the finance panels).
   - `app/admin/analytics/page.tsx`: no 30 zero days; an empty array plus an empty state in bar mode; unused import removed.
   - `app/charts-demo/page.tsx`: sticky "Demo Data" banner; the demo line chart opts in with `exactData={false}`.
   - New `tests/charts/analyticsIntegrity.test.ts`.
4. **Not changed:**
   - No API, route, schema or permission change. `roi` and its consumers are untouched. D-07 is still pending.
   - C-31, C-32 and C-33 are kept separate and not fixed.
5. **Tests:**
   - `npx vitest run tests/charts/analyticsIntegrity.test.ts`, with `MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_unit` (never connected) and Azure blocked: **1 file, 15 passed, 0 failed, 0 skipped.**
   - Before the fix, every forbidden pattern the scan checks was present at `HEAD`; checked read-only with `git show HEAD:<file>`.
   - No existing tests cover these components. The only search hit, `tests/platform/platformPhase4Routes.test.ts`, is an unrelated billing API, so no broader suite was relevant.
6. **Type check, lint and build:**
   - `npx tsc --noEmit -p tsconfig.json`: exit 0, no errors.
   - `npx eslint` on the 7 changed files: exit 0.
   - `next build` into a temporary `.next/p101b-build`, with `MONGODB_URI` pointed at the dead local port `127.0.0.1:9`, Azure blocked and telemetry off: compiled successfully, **exit 0**. All affected routes built, and the log shows no database connection attempts. The temporary build folder was then deleted; the existing `.next` build is untouched.
7. **Database:** none used. The owner's Atlas database and `default-tenant` were never touched.
8. **Not verified:** visual and interactive behaviour in a browser (no browser here). Real-data appearance on Preview. Whether "1Y" and "ALL" presets now cover less history (expected, since only real history is shown).
9. **Regression risk: low.** Frontend only. Every `TradingLineChart` consumer now gets exact data; `/finance/analytics` already did. Charts may look shorter or emptier where data is sparse, which is intended.
10. **Backward compatibility:**
    - Props are unchanged apart from the new optional `emptyMessage` and the `exactData` default.
    - API contracts are unchanged.
    - The exported generator functions are kept.
11. **Build side effect, undone:** `next build` appended `.next/p101b-build/types/**/*.ts` to `tsconfig.json` `include`. I removed it by editing the file. `tsconfig.json` is now byte-identical to `HEAD`. Git may still list it as `M` only because the committed file has CRLF line endings under `core.autocrlf=true`; `git diff` shows no content change. Lesson for future builds: pass a `distDir` under `.next/` and revert the `tsconfig.json` include afterwards, or avoid `next build` when type check and lint are enough.

### 2026-11-09: Phase 0 / P0-BASELINE (detail)
1. **Objective:** verify the current state before any fix.
2. **Inspected:** git state; the P0/P1 code locations behind C-01..C-24; `.env` (host and database name only, credentials redacted) and `.env.qa-credentials.local` (key names only); `.gitignore`; `tests/setup/mongoSafety.ts`, `disposableMongo.ts`; all test files (DB connection and cleanup scan); `app/api/cron/**`, `app/api/platform/**` scheduler routes, `vercel.json`, `docs/admin/CRON_INCIDENT.md`; `electron/main.js`, `next.config`, `package.json` scripts; `docs/ai/` (presence).
3. **Findings:**
   - Every C-01..C-24 marker is still present (Static-code finding, re-checked).
   - New: C-28, C-29, C-30.
   - The testing environment conflicts with your rules (D-01).
4. **Classification:** as in the issue register.
5. **Files changed:** `CLAUDE.md` and `docs/PROJECT_STATUS.md`. Documentation only.
6. **Implementation:** none; no application code changed.
7. **Tests run:** none.
8. **Not run, and why:** DB-backed suites are blocked by D-01; mocked suites weren't needed because no code changed.
9. **Regression risk:** none (documentation only).
10. **Backward compatibility:** unaffected.
11. **Outstanding:** D-01..D-06.
12. **Next:** P1-01 once approved.

## 9. P1-01A: analytics investigation (2026-11-09, read-only)

**Classification:** every item is a Static-code finding, re-checked at `109c7aee` with consumers traced. Nothing was run.

### Findings by severity
| Sev | ID | Where | Current behaviour | Expected |
|---|---|---|---|---|
| P0 | C-01 | `components/crm/CampaignROIChart.tsx`: `generate730RoiData` (l.16-39), initial state (l.46), fetch `/api/crm/reports/campaign-roi` (l.49) | The route doesn't exist (404), so the chart **always** shows 730 invented days of ROI | Real ROI trend from `roi-trend`; honest empty state |
| P0 | C-02 | `components/crm/PipelineTrendChart.tsx` `fullDailyDataset` (l.110-155) | Under 30 real days → a fully invented 2-year pipeline (₹18.5L/day base); "By stage" mode uses the same data | Real days only; empty state |
| P0 | C-03 | `components/finance/DraggableVisualization.tsx` l.198 → `DailyBrickBarChart` `generate365DailyData` (l.225-227) | An empty data array → 365 invented days of ₹ values | Empty state |
| P0 | C-04 | `components/charts/TradingLineChart.tsx` `expandSparseToDailyTimeline` l.164-193; the 50,000 fallback at l.171 | Any series of 28+ points gets invented history prepended up to 730 days; a first value of 0 becomes a 50,000 baseline | Draw only real points |
| P0 | C-05 | same, l.197-276 | 2–27 points are interpolated with noise, and the **real dates are replaced** by dates counted back from today; 1 point becomes a fully invented series | Real points at their real dates |
| P1 | C-06 | same, `periodStats` l.372-379 | Avg/Peak include invented points | Computed over real points only (follows from C-04/05) |

### D-02 evidence: Campaign ROI endpoint
- `GET /api/crm/reports/roi` (`lib/crm/roiEngine.ts`): a snapshot per campaign (`?campaign_id`) or for all campaigns, not a time series. It has **3 existing callers** (`app/crm/campaigns/dashboard/page.tsx`, `app/crm/campaigns/page.tsx` POST recompute, `app/crm/campaigns/[id]/page.tsx`). Not suitable for the chart, and those callers must not change.
- `GET /api/crm/reports/roi-trend` (`lib/crm/campaignROITrend.ts` `computeROITrend`) returns `{ points: [{ date, cumulativeBudget, cumulativeRevenue, roiPercentage }], latestRoiPercentage }`, one point per day for `days` (30–730, default 365). That is **exactly** the `RoiTrendPoint` shape `CampaignROIChart` declares and reads (`d.data.points`). There are **no other callers and no tests.** Its file comment says it was written "so the CRM Reports chart can plot a real trend line".
- **Recommendation:** `roi-trend`. Notes:
  - It lacks the `campaign.analytics` permission check that the sibling routes have (D-07).
  - It uses server-local dates (C-31).
  - It returns 0% when the cumulative budget is 0, which the chart must show as "no campaign budget yet", not as 0% ROI.

### Affected components and classification
| Component / screen | Class | Problem today |
|---|---|---|
| `/crm/reports` → Campaign (`CampaignROIChart`) | Production | C-01 always; plus C-04 once it is wired, because the line chart pads 365 real points |
| `/crm/reports` → Pipeline (`PipelineTrendChart`) | Production | C-02 under 30 days; C-04 padding otherwise |
| `/crm/reports` → Revenue (`RevenueTrendChart`) | Production | C-04: about 365 cumulative points, first value usually 0 → 50,000 baseline |
| `/inventory/analytics` (`TradingLineChart`, `orderTrendsData`, 90 points) | Production | C-04 |
| `/admin/analytics` (`TradingLineChart` + `DailyBrickBarChart`, `dailySeedData`) | Production | C-04/C-05. When empty it feeds 30 zero days, which hits the 28+ path → invented history |
| `/manufacturing/air-freight`, `/customs-clearance`, `/freight-providers`, `/reports` (`ManufacturingVisualization` → `DraggableVisualization`) | Production | C-03 when the page has no records (reports even shows "No data yet" and then draws invented bars). Reports "shipments" uses the line chart with non-date `name` keys → C-05 |
| `/finance/receivables`, `/finance/payables` (`DraggableVisualization`) | Production, **latent** | Always 3 categories, so C-03 can't trigger today |
| `/inventory/orders`, `/inventory/batch` (`DraggableVisualization`) | **Unreachable** | Never opened, data never set (C-33) |
| `/finance/analytics` | Production, **correct** | Already passes `exactData`; `DailyBrickBarChart` without seeding |
| `/hr/reports`, `/inventory/dashboard`, `/projects/dashboard`, `/inventory/analytics` bar charts (`DailyBrickBarChart`) | Production, no fabrication | When empty, they draw zero-value days (`generateZeroDailyData`): misleading "0", not invented values. P2, Phase 3 empty states |
| `/charts-demo` | Demo-only but **reachable by any logged-in user and unlabelled** | Intended generated data (D-08) |
| `components/admin/Analytics.tsx`, `ModuleRegistrationsChart`, `IntegrationPipelinesChart`, `DataFlowTopologyChart` | Unused (no importers) | none at runtime |
| `FinanceVisualization` | Demo-only (only `/charts-demo`) | — |

**Generators:**
- `generate730HistoricalData`, `expandSparseToDailyTimeline`, `generateZeroHistoricalData` (`TradingLineChart.tsx`)
- `generate365DailyData`, `generateZeroDailyData` (`DailyBrickBarChart.tsx`)
- `generate730RoiData` (`CampaignROIChart.tsx`)
- the inline synthesis in `PipelineTrendChart.tsx`

The other `Math.random` uses are not chart data (IDs, animation particles; C-32 numbering is logged separately).

### Downstream consumers and contracts
- `TradingLineChart` (aliased `ERPLineChart`): 9 mounted call sites. Default `exactData = false`. Flipping the default changes every caller, so `/charts-demo` must then opt in explicitly.
- `DailyBrickBarChart`: `seedDemonstration` is passed only by `DraggableVisualization` (and the demo and unused files).
- No API, schema or permission is touched by the plan. The `roi-trend` contract is consumed as-is.
- No existing tests cover any of these components.

### Smallest safe implementation (P1-01B, proposed)
1. **`TradingLineChart`:** default `exactData = true`. Show a "No data for this period" state when there are no real points (today it draws a blank canvas). Keep the generator functions exported for the demo. `/charts-demo` passes `exactData={false}` explicitly and gets a visible "Demo data" label (D-08 option A).
2. **`CampaignROIChart`:**
   - Remove the generated initial state.
   - Fetch `/api/crm/reports/roi-trend`.
   - Show loading and error states.
   - Show an empty state when every point has `cumulativeBudget === 0`.
3. **`PipelineTrendChart`:** remove the synthesis. Use the real `dailyPoints`; show an empty state when there are none. The stage-name fallback (`DEMO_STAGES`) stays as labels only.
4. **`DraggableVisualization`:** stop passing `seedDemonstration`; show an empty state when `data` is empty.
5. **`/admin/analytics`:** pass `[]` instead of 30 zero days when there is no data, and rely on the new empty state.
6. **No change** to `RevenueTrendChart`, `/inventory/analytics` or manufacturing pages beyond what the default flip fixes.

### Mocked regression tests (proposed)
- **(a) Unit tests:** `exactPoint` and the exact path keep dates and values unchanged for sparse, zero-first and single-point series. Stats are computed over real points only.
- **(b) Source-scan test:** no file outside `app/charts-demo`, `components/charts` and the unused list calls `generate730HistoricalData`, `generate365DailyData`, `generate730RoiData` or `expandSparseToDailyTimeline`, passes `seedDemonstration`, or passes `exactData={false}`. This follows the repo's existing source-scan tests, such as `tenantScopeScan`.
- **(c) Source-scan test:** `CampaignROIChart` calls an existing route under `app/api`.
- Plus type check and lint on the changed files.

### Regression risks
- **Charts get shorter.** They now show real history only, so "ALL" or "1Y" may cover less than before. That is intended, but users will see it; disabling presets longer than the data is Phase 3.
- **`/charts-demo`** changes appearance unless it opts in (handled).
- **Pipeline "By stage"** mode must handle an empty dataset.
- **Campaign ROI:**
  - Lightly used tenants will now see an empty state instead of a populated chart.
  - Any CRM-role user can read `roi-trend` until D-07 is decided. That is no wider than today's 404, but narrower than the sibling routes.
- **Stats on cumulative series** ("Avg" of cumulative revenue or ROI%) remain semantically odd. That is P3, Phase 3.

### Approval requirements
- **Needed:** D-02 (confirm `roi-trend`). D-07 (permission on `roi-trend`) is optional, since P1-01B doesn't need it. D-08 (whether label-only is enough for `/charts-demo`).
- **Not needed:** the rest of the plan is within the owner's autonomy grant (frontend correctness, removing fabricated data).

### Recommended sequence
P1-01B steps 1 → 4 → 2 → 3 → 5, then the tests, then type check and lint, then the owner's Preview check of `/crm/reports` (all three), `/inventory/analytics`, `/admin/analytics` and `/manufacturing/reports`.
