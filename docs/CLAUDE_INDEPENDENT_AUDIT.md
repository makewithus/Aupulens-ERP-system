# Aupulens ERP — Independent Technical Audit (Claude)

**Date:** 2026-11-09 · **Branch:** `akshit-dev` @ `109c7aee` · **Type:** static, read-only audit
**Scope inputs:** the repository (primary source of truth); Gemini's reports in `docs/audit_reports/` (System Discovery, Accuracy Review, Second-Level Verification, Executive HTML/PDF).

> Every finding below cites the file and, where I read it, the line range. Line numbers come from the working tree at `109c7aee`. **No tests were executed, nothing was changed in the application, and no database or AI provider was contacted.** Where a conclusion depends on runtime behaviour, it says so.

---

## 1. Executive Summary

Aupulens has a real double-entry core, a carefully built AI Brain with server-side permission checks and human confirmation, and a global guard that stops a record from moving to another tenant. Those are genuine strengths. The audit also found problems that matter more than the gaps Gemini prioritised:

1. **Graphs show generated numbers as if they were business history (P0).** This is worse than Gemini reported. The CRM **Campaign ROI chart always shows invented data**, because it calls `/api/crm/reports/campaign-roi`, which does not exist. The CRM **Pipeline chart invents a full two-year series** whenever the tenant has fewer than 30 days of data. The **finance and inventory bar charts invent a year of values** when a list is empty. The "Total/Avg/Peak" figures are calculated over the invented points. Gemini's proposed fix (make `exactData` default to `true`) would not fix the first two.
2. **Stock quantities can be wrong (P0).** Three code paths record stock movements with opposite sign conventions. Manufacturing material issue and outgoing transfers write *positive* quantities tagged `out`, and the on-hand calculation simply sums quantities, so these operations *increase* reported stock. A second stock store (`InventoryItem`) is decremented by name when a sales order is marked shipped, with no stock ledger row and no COGS entry.
3. **Accounting controls are narrower than claimed (P0/P1).**
   - The period lock is enforced only on manual journals, finance bills and invoices, and bank reconciliation. It is **not** enforced on sales-invoice posting, payments, stock accounting, payroll, expenses, depreciation or reversals.
   - A legacy route, `/api/accounting/invoices/[id]`, lets **any authenticated role** post an invoice or bill to the ledger. The client can skip approval with `approvalRequired: false`, and the route folds GST into revenue/expense lines.
   - Purchase orders always apply a **flat 18% tax**.
4. **The 3-way match exists, but it is weak (P1).** Gemini said bill posting and payment are not gated. That is wrong: approval and posting require `poMatchStatus === "matched"`. The gate is weak for four reasons:
   - It trusts a `poMatchStatus` value the client sends.
   - It defaults to 2-way matching.
   - It checks each bill on its own, ignoring what was already billed.
   - It **adds to `billedQty` every time a matched bill is saved**.
5. **The AI Brain has 50 tools (27 read, 23 write), not 40.** Gemini missed the 10 factory-built `*_lookup` read tools. Multi-step plans do work. The "autonomous low-stock procurement" scenario does need data the system doesn't have, as Gemini said. A second, larger AI system, `lib/aiRuntime/` (128 files, 33 workflow directories, off unless a tenant enables it), is **not mentioned anywhere in Gemini's reports**. It was not audited here.
6. **Offline/PWA support does not exist.** No service worker, web manifest or IndexedDB layer was found.

**Overall:** the gaps Gemini prioritised (credit limits, landed cost, vendor consolidation, procurement agent) are real, but they are product gaps. The items above are **correctness and integrity defects in features that already exist**, and they should be fixed first.

---

## 2. Audit Methodology

- Git state inspected read-only (`git status`, `git log`). The working tree held 7 untracked items, all Gemini documents under `docs/`; there were no modified tracked files. Nothing was staged, committed or reset.
- Every Gemini claim was traced to code: model → route → library → caller. Files Gemini cited were checked for existence (4 do not exist, §15).
- Counts (tools, tests, chart usages, HSN rows) were recomputed with scripts over the source rather than taken from the reports.
- **Not done:** I ran no tests (DB-backed suites need a disposable local Mongo, and the owner's rule is to ask before long runs). I made no runtime or browser checks and no AI calls. I did no web research on Zoho or Odoo, so every competitor statement in this repo's reports is unverified (§17).

Classification labels follow the brief: CONFIRMED BUG · CONFIRMED ARCHITECTURAL GAP · CONFIRMED SECURITY ISSUE · PARTIALLY VERIFIED · POTENTIAL RISK · INCORRECT FINDING · NOT VERIFIED · REQUIRES RUNTIME VERIFICATION.

**"CONFIRMED" here means confirmed by static tracing of the code path.** Items whose outcome depends on data shape or driver behaviour are also marked REQUIRES RUNTIME VERIFICATION.

---

## 3. Repository and Technology Stack

Verified in `package.json`: Next.js `^15.5.18` (App Router), React `^18.3.1`, Mongoose `^8.24.0`, Electron `^39.0.0` (`electron/main.js`, `preload.js`), Vitest `^4.1.8`, Recharts `^3.3.0`.

- Authentication uses NextAuth (`auth.ts`).
- Every request passes through `middleware.ts` (544 lines), which handles session and tenant checks, role gating by path prefix, and entitlement gating via `lib/middleware/moduleGate.ts`.
- The database is MongoDB, reached through `lib/db.ts`, which installs `lib/db/tenantOwnershipGuard.ts`.

---

## 4. Authoritative Module Inventory

### A. Commercial / licensed modules (8) — CONFIRMED

`lib/platform/organizations/types.ts` (`ALL_TENANT_MODULES`), `lib/platform/entitlements/planCatalog.ts`, `resolve.ts:100`:
`admin, finance, sales, inventory, manufacturing, hr, crm, project`. Plans enable subsets of these.

### B. Engineering / functional domains

| Domain | Route roots | Gated by | Notes |
|---|---|---|---|
| Admin & governance | `app/admin`, `app/api/admin`, `app/api/users` | role (admin) + module | Vendors (`models/admin/Vendor.ts`) live here |
| Finance & GL | `app/finance`, `app/api/finance` | role (finance/admin) + module | Includes AP bills, POs, banking, GST, period lock, assets, expenses |
| Legacy accounting API | `app/api/accounting/*` (4 routes) | **session + tenant only** | Not in the middleware role map or `MODULE_PATH_MAP` (§8) |
| Sales | `app/sales`, `app/api/sales` | role (sales/admin) + module | Quotes, orders, invoices, payments, subscriptions, delivery challans, e-invoice |
| CRM | `app/crm`, `app/api/crm` | role (sales/crm/admin) + module | |
| Inventory | `app/inventory`, `app/api/inventory` | role (inventory/finance/admin) + module | Also hosts **manufacturing orders** (`app/api/inventory/operations/manufacturing`) |
| Manufacturing | `app/manufacturing`, `app/api/manufacturing` | role + module | BOMs, items, air freight, customs, shipments (logistics tracking, no costs) |
| HR & payroll | `app/hr`, `app/api/hr` | role + module | |
| Projects | `app/projects`, `app/api/projects` | role + module (`project`) | |
| Cross-role tools | `calendar`, `marketplace`, `migration`, `integrations`, `document-intelligence`, `studio` | **login only, not module-gated** | |
| AI Brain | `lib/ai/brain/*`, `app/api/ai/command*` | env `AI_BRAIN_ENABLED` + plan flag `ai_brain` + per-tool role/module | §13 |
| AI Runtime (finance automation) | `lib/aiRuntime/*`, `app/api/finance/ai-operations/*`, `app/api/cron/ai/*` | per-tenant workflow policy (default off) | **Not covered by Gemini; not audited here** |
| Platform / SaaS | `app/platform`, `app/api/platform`, `app/master-admin` | separate platform auth / master-admin | |
| Desktop | `electron/` | — | Packaging not verified |

**Why A and B differ:** the 8 licensed modules are the units that gating and pricing switch on and off. Domains such as procurement, invoicing, Document Intelligence and Studio are features inside or across those modules, and some (Studio, Document Intelligence, calendar) are not module-gated at all. Gemini's "8 licensed vs 9 domains/35+ submodules" framing is broadly right. Its submodule list omits the legacy `/api/accounting` surface and `lib/aiRuntime`.

---

## 5. Architecture and Execution Flow

```
Browser / Electron
  └─ middleware.ts ── session ── tenant match (master-admin exempt, :199)
        ├─ role gate by path prefix (/api/finance, /api/sales, /api/crm, /api/inventory,
        │     /api/manufacturing, /api/hr, /api/projects, /api/admin)   ← /api/accounting NOT listed
        └─ module/subscription gate (moduleGate.ts MODULE_PATH_MAP)       ← /api/accounting NOT listed
  └─ app/api/**/route.ts  (each re-checks session + requireTenantId; most filter by tenantId)
        ├─ lib/accounting/*  (posting.ts, salesInvoicePosting.ts, payments.ts, inventory.ts, matching.ts, transactionLock.ts)
        ├─ lib/inventory/stockGuard.ts
        └─ models/** via lib/db.ts  ── tenantOwnershipGuard (blocks tenantId changes on update/save)
  └─ AI: /api/ai/command → erpIntent / brain planner (lib/ai/brain/planner.ts)
        → read tools (run now) / write tools (stored as AiCommandProposal)
        → /api/ai/command "confirm plan" → executor.confirmPlan → COMMAND_ACTIONS[action].execute → existing routes/libs
  └─ AI Runtime: event emits from ~20 routes + /api/cron/ai/runtime-sweep → lib/aiRuntime workflows (policy-gated)
```

**Incomplete connections found:**
- `CampaignROIChart` calls a route that does not exist (§12).
- Three chart components are never imported anywhere: `components/admin/Analytics.tsx`, `components/crm/ModuleRegistrationsChart.tsx` and `IntegrationPipelinesChart.tsx`.
- No UI caller was found for the legacy invoice-posting PATCH.
- AI goods receipts stop at "QC pending" by design.

Only two code paths use MongoDB transactions: `app/api/crm/leads/[id]/convert/route.ts` and `lib/sales/quoteInvoice.ts`. Every other multi-document financial operation (posting a bill → journal → payment) is non-atomic.

---

## 6. Gemini Findings — Independent Verification

Summary only. The full reconciliation table is in `docs/GEMINI_VS_CLAUDE_FINDINGS.md`.

| # | Gemini claim | Verdict |
|---|---|---|
| 3.1 | 8 licensed modules; 9 domains | **Confirmed** (8). Domain list incomplete (legacy accounting API, aiRuntime) |
| 3.2 | 343 files / 755 suites / 3,335 tests | **Confirmed statically** (343 / 755 / ~3,334; the last differs by regex). No pass/fail evidence exists |
| 3.3 | `exactData` defaults false; 11 production files affected; fix = flip default | Mechanism **confirmed**. Usage list **partly wrong**: `components/admin/Analytics.tsx`, `ModuleRegistrationsChart` and `IntegrationPipelinesChart` are unused, and `FinanceVisualization` is only on `/charts-demo`. **Remedy insufficient**: Pipeline and Campaign charts fabricate data before the chart sees it, and a second generator lives in `DailyBrickBarChart` |
| 3.4 | 40 tools (17 read / 23 write) | **Incorrect count**: 50 (27 read / 23 write). Write-tool count and confirmation flow confirmed |
| 3.4 | Multi-step, max 6 steps, `{{step:N}}`, sequential, verified | **Confirmed**. Caveats in §13 (no rollback; dependent steps not previewed) |
| 3.4 | Procurement agent blocked by missing preferred supplier and price agreements | **Confirmed** |
| 3.5 | PO references Customer; Customer has `isSupplier`; Vendor used by Admin and Document Intelligence | PO→Customer **confirmed**. **`isSupplier` does not exist.** Document Intelligence (`lib/docIntel/billCreate.ts`) uses **Customer**; Vendor is used by Admin, the brain `admin_lookup`, aiRuntime ingestion/master-data, and migration |
| 3.5 | Recommend consolidating Vendor into Customer | **Not accepted as stated** (§10) |
| 3.6 | No credit limit field or check | **Confirmed**. The cited test is a source-grep test asserting the AI cannot change credit limits, not a "mock fixture" |
| 3.7 | Bill quantity check, payment blocking and GL posting prevention not implemented | **Incorrect.** `lib/accounting/matching.ts` (not cited by Gemini) implements 2-way/3-way checks, and `app/api/finance/bills/[id]/route.ts` blocks approval, posting and payment unless matched. Those controls are bypassable and buggy (§9.3) |
| 3.8 | Balancing, lock dates, accrual posting verified | Balancing **confirmed** for the paths read. Lock dates are **only partially enforced** (§9.1) |
| (Accuracy review) | HSN dataset is 12,136, not 14,000+ | **Incorrect correction.** `hsn/india-hsn-2026.csv` holds 14,416 distinct 8-digit codes; the README's "12,136" is stale. What is loaded in a tenant DB is a runtime question |
| (Accuracy review) | Cited tests `tests/hr/payrollStructure.test.ts`, `tests/docIntel/duplicateDetection.test.ts`; files `lib/docIntel/extractInvoice.ts`, `components/ai/AIBrainDrawer.tsx` | **These files do not exist** |

---

## 7. Additional Bugs Discovered (not in Gemini's reports)

| ID | Classification | Finding | Evidence |
|---|---|---|---|
| C-01 | CONFIRMED BUG | Campaign ROI chart always shows generated data | `components/crm/CampaignROIChart.tsx:16-39` (`generate730RoiData`), `:46` (initial state), `:49` fetches `/api/crm/reports/campaign-roi`. No such route: `app/api/crm/reports/` contains only `campaigns, pipeline-trend, revenue-trend, roi, roi-trend`. On 404 the generated state remains |
| C-02 | CONFIRMED BUG | Pipeline trend invents 730 days (₹18.5L/day base) when fewer than 30 daily points come back | `components/crm/PipelineTrendChart.tsx:110-155` |
| C-03 | CONFIRMED BUG | Finance and inventory bar charts invent 365 days when the list is empty | `components/finance/DraggableVisualization.tsx:198` (`seedDemonstration={!data \|\| data.length===0}`) → `components/charts/DailyBrickBarChart.tsx:225-227` (`generate365DailyData`). Used by `app/finance/payables`, `app/finance/receivables`, `app/inventory/batch`, `app/inventory/orders` (all `chartType="bar"`) |
| C-04 | CONFIRMED BUG | A daily series that starts with a zero day gets ~700 prepended days around 20k–50k, because `formatted[0].value \|\| 50000` treats 0 as missing | `components/charts/TradingLineChart.tsx:171`. Hits `app/inventory/analytics/page.tsx:256-281` (90-day series), `RevenueTrendChart` (its cumulative series from `lib/crm/pipelineEngine.ts:156-205` starts at 0 unless a deal closed on the first day of the window) and `app/admin/analytics/page.tsx:263-273` (30 zero points when empty → ≥28 path) |
| C-05 | CONFIRMED BUG | The sparse path discards the real dates; points are re-dated from `now − 730 days` | `TradingLineChart.tsx:206-219, 249-251` |
| C-06 | CONFIRMED BUG | "Period Avg / Peak / Total" are computed over generated points | `TradingLineChart.tsx:372-379` |
| C-07 | CONFIRMED BUG | Stock ledger sign conventions conflict, so on-hand is overstated after MO material issue and outgoing transfers | `app/api/inventory/stock-moves/[id]/route.ts:163-171` writes `quantity: -qty, type:"out"`. `app/api/inventory/operations/manufacturing/[id]/route.ts:121-145, 216-231` and `app/api/inventory/operations/transfers/[id]/route.ts:466-475` write **positive** `out`. `lib/inventory/stockGuard.ts:11-17` and `app/api/inventory/stock/route.ts:24-31` sum `quantity` regardless of type. `getOnHandQuantity` also feeds the AI `stock_level` tool |
| C-08 | REQUIRES RUNTIME VERIFICATION | The transfer availability check probably always returns 0, and it double-adds negative `out` rows | `transfers/[id]/route.ts:33-57`: `$match: { product: { $in: productIds } }` with **string** ids (`:365`). Aggregate pipelines are not cast by Mongoose, and `product` is an ObjectId. A shortage only flags a back-order, so delivery is not blocked |
| C-09 | CONFIRMED ARCHITECTURAL GAP | Two stock stores. Marking a sales order "shipped" decrements `InventoryItem.quantity` matched by **name/itemCode**, clamps at 0, and writes no `Stock` row and no COGS journal | `app/api/sales/sales-orders/[id]/route.ts:~89-113` |
| C-10 | CONFIRMED ARCHITECTURAL GAP | Manufacturing material issue and finish write `Stock` rows only: no stock guard, no WIP/COGS/finished-goods journal | `operations/manufacturing/[id]/route.ts:121-189` |
| C-11 | CONFIRMED BUG | PO tax is a flat 18% regardless of product GST rate | `app/api/finance/purchase-orders/route.ts:143`, `[id]/route.ts:91`; the AI preview states it (`lib/ai/commandActions.ts:660`) |
| C-12 | CONFIRMED BUG | PO numbers come from `countDocuments + 1` per year, POs are hard-deleted, and the name is unique per tenant. After deleting any non-latest draft or cancelled PO, the next number already exists, so creation fails with a duplicate-key error until something shifts the count | `purchase-orders/route.ts:~119-131`, `[id]/route.ts:142`, `models/finance/PurchaseOrder.ts:89`. The same count-based pattern appears in 11 more routes (§16) |
| C-13 | CONFIRMED BUG | `runPOMatching` adds the bill quantity to `billedQty` **every time it runs**, and it runs after every bill PATCH | `lib/accounting/matching.ts:155-161`; called unconditionally at `app/api/finance/bills/[id]/route.ts:~392-398` |
| C-14 | CONFIRMED BUG | The 3-way check ignores quantities already billed: two bills for the full received quantity both match | `matching.ts:144` compares `invLine.quantity > poLine.receivedQty`, not cumulative billed |
| C-15 | CONFIRMED SECURITY ISSUE (control bypass) | The bill approval gate trusts a client-supplied `poMatchStatus` | `bills/[id]/route.ts:~282-330` uses `body.poMatchStatus ?? currentBill.poMatchStatus`. The UI button "Match PO & Send Approval" just sends `poMatchStatus:"matched"` (`components/finance/bills/BillsModals.tsx:84-88`) |
| C-16 | REQUIRES RUNTIME VERIFICATION | Bills without a PO reference may get stuck in "pending approval". After "Match PO & Send Approval", `runPOMatching` resets status to `pending` (`matching.ts:86-91`), and the later "Approve" PATCH (`BillsModals.tsx`, `{state: approved}`) is then refused by the gate | static trace only |
| C-17 | CONFIRMED SECURITY ISSUE | `/api/accounting/*` has no role or module gate. Any logged-in role can create accounts and create, edit, approve or post invoices and bills | `middleware.ts` role branches (~370-460) and `lib/middleware/moduleGate.ts:26-43` omit `/api/accounting`. The routes check only session and tenant |
| C-18 | CONFIRMED SECURITY ISSUE | The legacy PATCH lets the client skip approval (`approvalRequired:false` takes draft → posted) and mass-assigns the body (`Object.assign(invoice, body)`), including amounts and lines after posting | `app/api/accounting/invoices/[id]/route.ts` PATCH (from line 271). The tenant guard does stop `tenantId` changes |
| C-19 | CONFIRMED BUG | The legacy posting folds GST into the revenue/expense lines (total spread pro rata, no tax line), dates the journal `new Date()` instead of the invoice date, and checks no period lock | `accounting/invoices/[id]/route.ts:98-127, 152-188` |
| C-20 | CONFIRMED BUG | Period lock is missing on most posting paths | §9.1 |
| C-21 | POTENTIAL RISK | Bill posting, journal creation and payment are separate writes with no transaction, so a failure mid-way can leave an orphan journal or a mismatched sub-ledger | `bills/[id]/route.ts` posting and payment section; only 2 transactional paths exist repo-wide |
| C-22 | POTENTIAL RISK | PO PATCH applies `$set: body`, so `orderLines[].receivedQty/billedQty` can be edited directly on unposted POs, undermining matching inputs | `purchase-orders/[id]/route.ts:~98` |
| C-23 | POTENTIAL RISK | Document Intelligence auto-creates a **Customer** named "Unknown Vendor" (or the extracted name, matched exactly) when a supplier isn't found, polluting the customer master | `lib/docIntel/billCreate.ts:33-48` |
| C-24 | POTENTIAL RISK | Signup auto-login token comes from `Math.random`, travels in the URL query, and is stored in plain text (5-minute expiry, single use) | `app/api/auth/register/route.ts:143`, `app/onboarding/signup/page.tsx:142`, `auth.ts:160-168` |
| C-25 | POTENTIAL RISK | Legacy invoice POST defaults `name:"Draft"` under a unique `{tenantId,name}` index, so a second unnamed draft fails | `app/api/accounting/invoices/route.ts` POST, `models/finance/Invoice.ts:202`. REQUIRES RUNTIME VERIFICATION (depends on what the form sends) |
| C-26 | CONFIRMED (doc drift) | The `Stock` model comment says on-hand lookups filter `type/isReserved`, but `getOnHandQuantity` does not. The catalogue comment says "journals… are absent", but `create_journal_entry` is registered | `models/inventory/Stock.ts:39-42`, `lib/ai/brain/catalogue.ts:21-25` |
| C-27 | CONFIRMED | No PWA or offline layer | No service worker, manifest or IndexedDB library in `public/`, `app/`, `components/`, `lib/` or `package.json` |

---

## 8. Security and Multi-Tenancy

**Strengths (verified):**
- `lib/db/tenantOwnershipGuard.ts` patches `Query.exec`, `Document.updateOne`, `Model.bulkWrite` and `Model.save` so that no update or save can change `tenantId`. This neutralises the cross-tenant effect of the many `Object.assign(doc, body)` / `$set: body` routes. As its own comment says, it does not cover `create()`/`insertMany()` or native collection writes. I found no `create({ tenantId, ...body })` pattern where the body could override the tenant.
- Route handlers consistently filter by the session `tenantId`. Cross-tenant references are rejected with `rejectForeignCustomer` / `rejectForeignRecords` in finance routes.
- Webhooks: Razorpay and integration webhooks verify signatures in constant time (`lib/platform/billing/webhookVerify.ts`, `lib/integrations/webhookVerify.ts`), and the integration webhook also requires a per-connection path token.
- Document Intelligence upload validates type and size (`lib/docIntel/textExtract.ts: validateDocument`).
- AI Brain: tools are offered only for modules the role and plan allow, re-checked at plan time and at execution, and arguments are allow-listed against each tool's schema (`catalogue.ts:51-79, 124-137`).

**Issues:** C-15, C-17, C-18 (realistic: any authenticated user, including roles such as `hr` or `project`, can call `/api/accounting/invoices/{id}` directly), and C-24. Also by design, but worth recording: `master-admin` skips the tenant-match check in middleware (`middleware.ts:199`), and the cross-role tools (Studio, Document Intelligence, migration, integrations) are not module-gated.

**Mass assignment:** about 60 route files apply the request body directly. Apart from tenant ownership (guarded), they can overwrite server-owned fields such as status, totals and audit fields. Most strip some keys (for example bills strip `_id, tenantId, createdBy, journalId, createdAt`), but there is no common allow-list. **NOT VERIFIED** route by route; this needs a focused review.

**Not verified:** session and JWT configuration, password reset flow, rate limiting, CSRF on state-changing routes, file storage access control, and the full IDOR surface beyond the routes read.

---

## 9. Accounting and Financial Integrity

### 9.1 Period lock coverage — CONFIRMED BUG (C-20)

`assertTransactionNotLocked` (`lib/accounting/transactionLock.ts`) is called only in:
- `app/api/finance/journal-entries/route.ts` and `[id]/route.ts`
- `app/api/finance/bills/route.ts` and `[id]/route.ts`
- `app/api/finance/invoices/route.ts` and `[id]/route.ts`
- `app/api/finance/bank/reconcile/route.ts`
- the `aiRuntime` write tools

There is **no** lock check in these posting paths:
- `lib/accounting/salesInvoicePosting.ts` (from `app/api/sales/invoices/**`, which has no lock reference)
- `lib/accounting/payments.ts`
- `lib/accounting/inventory.ts` (stock-move accounting)
- `app/api/hr/payroll/[id]`
- `app/api/finance/expenses/[id]`
- `app/api/finance/assets/compute`
- `app/api/finance/journal-entries/[id]/reverse`
- `app/api/accounting/invoices/[id]`

`tests/accounting/transaction-lock-enforcement.test.ts` tests the helper only, not whether routes call it.

### 9.2 What holds

`lib/accounting/journal-validation.ts` balancing and the AR/revenue/GST split in `salesInvoicePosting.ts` were not contradicted by anything I read. The finance bills route refuses edits to posted amounts and GST (`bills/[id]/route.ts`, the "Posted bill amounts and GST cannot be edited" guard). AI-created journals are drafts only (`commandActions.ts:740-787`).

### 9.3 3-way matching — PARTIALLY IMPLEMENTED, with defects

**Exists:**
- PO line `productQty/receivedQty/billedQty`.
- `receivedQty` is updated from stock moves and transfers (`matching.ts:182-251`).
- Price, 2-way and 3-way checks (`matching.ts:75-180`).
- Approval, posting and payment are gated on `matched` (`bills/[id]/route.ts`).

**Defects:** C-13, C-14, C-15, C-16, C-22. In addition:
- The default `poMatchType` is `"2_way"` (`models/finance/Invoice.ts:177-181`), so the receipt check is opt-in.
- Matching links the bill to the PO by the PO **name** string (`poReference`).
- `matchStockMoveToPO` / `matchStockTransferToPO` also use `+=`. Whether they can run twice for one receipt is **NOT VERIFIED**.

### 9.4 Other

- **Inventory valuation:** stock-move value = `qty × line.unitCost`, where the unit cost comes from the request lines (`stock-moves/route.ts:119`, `lib/accounting/inventory.ts:55-63`). There is no FIFO or weighted-average engine. **Landed cost:** none anywhere. `AirFreight` has no cost fields (confirmed).
- **Customer credit limits:** absent (confirmed). Whether to block, warn or require approval is a **client policy decision**.

---

## 10. Supplier and Procurement Architecture

**Facts:**
- `PurchaseOrder.partnerId → Customer` (required; the comment forbids switching it, `PurchaseOrder.ts:45-48`).
- `Invoice.partnerId → Customer` (required) plus an optional `vendorId → Vendor` (`Invoice.ts:103-104`). The bills list populates both (`bills/route.ts:133`).
- `Customer` has **no supplier flag**, so suppliers cannot be distinguished from customers except by having POs or bills. The AI `supplier_lookup` works around this by listing PO partners (`lib/ai/brain/modules/finance.ts:150-175`).
- Vendor (`models/admin/Vendor.ts`) holds supplier evaluation data and is used by:
  - Admin vendor routes, including AI evaluation
  - the brain `admin_lookup` (entity `vendor`)
  - `lib/aiRuntime` (finance read tools, ai-01 document ingestion, ai-19 master data)
  - `lib/migration` importer and resolver
- Document Intelligence (`lib/docIntel`) uses **Customer**.

**Options:**
- **A. Fold Vendor into Customer.** This matches every financial reference. Risks:
  - migrating Vendor documents and their `aiAnalysis`/rating fields
  - rewriting Admin vendor screens, aiRuntime ingestion and the migration importer
  - existing `Invoice.vendorId` values pointing at removed records
  - name and GSTIN collisions with existing Customer documents

  Medium effort; needs a migration with a dry run.
- **B. Point PO at Vendor.** Breaks every `populate("partnerId")` and all PO/bill/AI code, and contradicts how Document Intelligence works. Not recommended.
- **C. Keep both, add an explicit link (recommended first step):**
  1. add a non-breaking supplier marker on Customer (for example a `partnerRoles` array);
  2. add an optional `Vendor.partnerId → Customer`;
  3. backfill by GSTIN/name with a review report;
  4. make Admin vendor screens and aiRuntime resolve through the link.

  This preserves history and APIs and makes A possible later if the client wants one master. **Requires client decision.**

**Procurement agent feasibility:**
- Low-stock detection exists (`inventory_lookup` with status `reorder`, `inventory_summary`).
- There is no product→supplier relation. `InventoryItem.supplier` is free text, per Gemini; I did not re-verify it.
- There is no price list or contract. PO price defaults to product cost, and PO tax is flat 18% (C-11).

The flow can only run as "user names the supplier, assistant drafts the PO", which is a plan of up to 6 confirmed steps.

---

## 11. Inventory and Manufacturing

C-07, C-08, C-09 and C-10 are the main problems.
- `Product.allowNegativeStock` and `stockGuard` protect new movements only where the guard is called: `app/api/inventory/stock` and `stock-moves`. Manufacturing issue and SO shipping do not call it.
- There are no test files for manufacturing (no `tests/manufacturing/`). Inventory has two tests (`orderNumbering`, `orders.route`). There are no tests for transfers, MO stock effects or stock sign handling.

---

## 12. Graph Data Integrity and Visualization

**Mechanism (confirmed):** `TradingLineChart` defaults `exactData = false` (`:291`). Without it, `expandSparseToDailyTimeline` (`:134-277`) does the following:
- empty data → 90 zero days;
- 28 or more points → prepend synthetic days up to 730, seeded noise, with a 50,000 default when the first value is 0 (C-04);
- 1 point → `generate730HistoricalData`;
- 2 to 27 points → synthetic prior history plus interpolation with daily noise, and the real dates are discarded (C-05).

`ERPLineChart` is already exported as an alias (`:1262`). The executive report's "build ERPLineChart" is a refactor of something that already exists under that name.

**Production usage (traced):**

| Screen | Component | Data | Generated data shown? |
|---|---|---|---|
| `/finance/analytics` | TradingLineChart `exactData` | `/api/finance/summary` | No |
| `/crm/reports` → revenue | RevenueTrendChart | real daily cumulative (~365 pts) | **Yes**: ~365 prepended days (C-04) |
| `/crm/reports` → pipeline | PipelineTrendChart | real if ≥30 days, else **fully generated** | **Yes** (C-02) |
| `/crm/reports` → campaign | CampaignROIChart | **always generated** | **Yes** (C-01) |
| `/inventory/analytics` | TradingLineChart | real 90-day series | **Yes**: ~640 prepended days |
| `/admin/analytics` | TradingLineChart | real points or 30 zeros | **Yes** when length ≥28 or sparse |
| `/finance/payables`, `/finance/receivables`, `/inventory/batch`, `/inventory/orders` | DraggableVisualization → DailyBrickBarChart | real categories, or **365 generated days when empty** | **Yes** when empty (C-03) |
| manufacturing air-freight, customs-clearance, freight-providers, reports | ManufacturingVisualization → DraggableVisualization | not traced | NOT VERIFIED |
| `/charts-demo` | all | demo | intended. The route is behind login only, so a demo page is reachable in production |
| — | `components/admin/Analytics.tsx`, `ModuleRegistrationsChart`, `IntegrationPipelinesChart` | — | **dead code** (no importers) |

**Safest remediation (proposal, not done):**
1. Remove generated-data paths from production components: `CampaignROIChart` initial state; `PipelineTrendChart` synthesis; `DraggableVisualization`'s `seedDemonstration`.
2. Pass `exactData` at every production call site, or flip the default and add `allowGenerated` only on `/charts-demo`.
3. Show an explicit empty or "not enough history" state.
4. Fix or remove the Campaign ROI endpoint mismatch (decide which existing `roi`/`roi-trend` route it should use).
5. Add a unit test asserting that `expandSparseToDailyTimeline` is never reached from production components (a source-scan test like the repo's existing ones).

**Interaction quality:** the canvas chart supports wheel zoom (1–10×), drag-pan, presets (7D–ALL), crosshair snapping and Indian number formatting, as Gemini described. **"60 FPS" has never been measured**; there is no benchmark in the repo. Other charting: 4 files use Recharts and 4 use other libraries; I did not review them individually.

---

## 13. AI Brain — Technical Assessment

**Inventory (computed from `lib/ai/brain/modules/*.ts`):** 27 read tools and 23 write tools across 9 modules.
- **Read:** `search`; sales `erp_query, get_customer, sales_lookup`; crm `pipeline_summary, crm_lookup`; inventory `inventory_summary, stock_level, inventory_lookup`; finance `supplier_lookup, account_lookup, finance_position, purchase_order_summary, financial_summary, bill_expense_asset_lookup, purchase_lookup, journal_lookup`; hr `employee_lookup, hr_summary, hr_lookup`; manufacturing `manufacturing_summary, production_order_details, bom_details, manufacturing_lookup`; projects `project_summary, project_lookup`; admin `admin_lookup`.
- **Write:** as Gemini listed (23).

**Verified controls:**
- The brain is enabled only when env `AI_BRAIN_ENABLED=true` **and** the plan flag `ai_brain` is set (`catalogue.ts:111-118`).
- Tools are offered per role and module (`toolSpecsFor`), and `requireToolAccess` runs at read time, at plan time and again at execution (`executor.ts:68`). CRM writes are also checked against CRM permissions.
- Arguments are allow-listed against the tool schema (`:124-137`).
- Finance, HR and admin reads are audited in `CrmAuditLog`, without values (`:81-108`).
- Writes are stored as an `AiCommandProposal` with a 30-minute TTL and one open plan per conversation. They run only on confirmation, under an atomic `params.executing` lock (`executor.ts:51-56`). Prechecks run again before execution, the result is verified after each step, and `recordAiAction` writes an audit entry.
- Grounding (`grounding.ts`): numbers in a reply must appear in tool output or the conversation, or the model is forced to call a tool once and otherwise refuses. A lookup answer containing record numbers or figures the results don't support gets one rewrite.

**Limitations and risks (verified in code):**
- **No rollback.** A failed step leaves the earlier steps committed; this is stated in the code (`executor.ts:39-41`).
- **Dependent steps are not previewed.** When a step uses `{{step:N}}`, `resolveActionParams` and `buildPreview` are skipped (`planner.ts:197-208`). The user confirms a generic summary without amounts or lines. A later step that fails preview for another reason is accepted with "checked when it runs" (`:216-218`) and can fail after earlier steps have committed.
- References work only in top-level id fields, so nested line items cannot reference an earlier step (`executor.ts:25-36`). Plan-time existence checks cover only `customerId, leadId, accountId, supplierId` (`planner.ts:24`).
- **Verification strength varies.** Some tools only check that the record exists (`create_customer`, `update_customer` relies on its own compare-and-set, `create_task`). Others check status or applied fields (lead updates, invoices, orders).
- An idempotency key is honoured only by `create_production_order` (`commandActions.ts:928-942`). The plan lock prevents re-running a plan, so this is a low risk.
- If the process dies after locking, the plan stays `proposed` with `executing:true`. It cannot be cancelled and never expires (`executor.ts:21, 47`). It is harmless but stale.
- The system prompt says the assistant cannot do "inventory, HR…", but `create_goods_receipt` and `create_leave_request` exist (`planner.ts:55`). This is minor prompt drift that may cause wrong refusals.
- Reads inherit the data defects above: `stock_level` uses `getOnHandQuantity` (C-07), and PO figures carry the flat 18% (C-11).
- `lib/aiRuntime` (128 files) shares no code path with the Brain's confirmation model. When a tenant enables a workflow, some tools run at EXECUTE level (for example `reconcile_transaction`, `set_draft_account` in `lib/aiRuntime/tools/financeWriteTools.ts`). **NOT AUDITED.**

**Tests:** `tests/ai/` holds 154 files. Per the project handoff, `brain.test.ts`, `destructiveRefusal` and `planEntitlements` have not been re-run since `109c7aee`. I ran none.

**Is the existing planner a suitable base for multi-step work?** Yes. Before using it for procurement-type chains it needs:
1. dependent-step previews;
2. a compensation or rollback policy;
3. stronger verification for update tools;
4. supplier and price data (§10).

No new agent framework is needed.

---

## 14. PWA and Offline Reliability

Not implemented (C-27). There is no offline write queue, no sync and no conflict handling. Desktop is Electron (a web shell); its offline behaviour is NOT VERIFIED. Any "offline-ready" claim should be removed from client material.

---

## 15. Automated Testing and Coverage

**Static counts** (my script, `tests/**`):
- 343 files (342 `.test.ts` + 1 `.test.tsx`)
- 755 `describe` calls
- about 3,334 `it`/`test` calls; Gemini's 3,335 differs by regex
- 13 `.skip`/`skipIf` occurrences
- 11 `*.testdb.test.ts` files

Distribution: ai 154, platform 54, accounting 40, sales 24, crm 13, saas 10, tax 6, auth 5; inventory 2, hr 2, finance 2, manufacturing 0.

**Executed:** none by me. Gemini reports one run of `journal-validation.test.ts` (3 passed); I did not repeat it. **No current pass rate exists.**

**Files cited by Gemini that do not exist:** `tests/hr/payrollStructure.test.ts` (actual: `payrollStages`, `hrReportsExport`), `tests/docIntel/duplicateDetection.test.ts` (actual: `extraction.test.ts`), `lib/docIntel/extractInvoice.ts` (actual: `extractor.ts`), `components/ai/AIBrainDrawer.tsx`.

**High-value missing tests:**
1. no generated data reaches production charts;
2. Stock sign conventions and on-hand after MO issue, transfer and SO ship;
3. repeated `runPOMatching` idempotency and cumulative billing;
4. bill without PO through approve and post;
5. role gating of `/api/accounting/*`;
6. period-lock wiring per posting route;
7. PO number after deletion;
8. dependent-step plan preview.

---

## 16. Performance Risks (static observations only; nothing measured)

- 12 routes generate numbers with `countDocuments` (race-prone and slower as data grows): accounting invoices, crm contracts, crm quotes, finance assets compute, finance bills, finance POs, inventory MOs, returns, transfers (2), stock-moves, item-bom.
- `supplier_lookup` runs 2 count queries per supplier (N+1, bounded at 10).
- `TradingLineChart` always builds 730 points, mostly generated, which is wasted work.
- `GET /api/inventory/stock` aggregates the whole tenant's ledger on every call.
- Indexes on `Stock` cover `{tenantId, product, type, isReserved}`.

No other measurements exist. FPS and throughput claims in client material are unsupported.

---

## 17. Prioritised Recommendations

Each row gives: existing implementation → problem → improvement → necessity → complexity → dependencies → regression risk → client decision → priority. All are proposals; **nothing is implemented.**

| ID | Existing → problem | Targeted improvement | Why / benefit | Cx | Deps | Reg. risk | Client decision | P |
|---|---|---|---|---|---|---|---|---|
| R-01 (C-01..06) | Charts generate history | Remove generator paths from production; pass `exactData`; empty states; fix Campaign ROI endpoint; source-scan test | Executives currently see invented numbers | Low | none | Low (visual only) | Which ROI endpoint is correct | **P0** |
| R-02 (C-07, C-08) | Stock sign conflict; string ids in aggregate | One convention (signed quantity), aggregator by type; cast ids; tests; data repair script for existing positive `out` rows | Stock and AI stock answers are wrong | Med | inventory owners | **Med–High** (touches stock history) | Approve data repair | **P0** |
| R-03 (C-17, C-18, C-19) | Legacy `/api/accounting` writes open to all roles | Add role gate (read stays open for account lists); remove `approvalRequired` client bypass; allow-list PATCH fields; route posting through the finance bill/invoice path or retire PATCH | GL integrity and segregation of duties | Low–Med | check UI callers | Low–Med | Confirm the legacy route can be retired | **P0** |
| R-04 (C-20) | Lock missing on most posting paths | Call `assertTransactionNotLocked` in sales invoice posting, payments, stock accounting, payroll, expenses, assets, reversal; route tests | Closed periods can still change | Low per route | — | Low | — | **P0** |
| R-05 (C-13..16, C-22) | 3-way match buggy and bypassable | Server computes match (ignore client `poMatchStatus`); idempotent `billedQty` (recompute from linked bills); cumulative check; non-PO bills skip PO gate; restrict PO line qty edits | AP over-payment control | Med | — | Med | Default 2-way vs 3-way; tolerance | **P1** |
| R-06 (C-11) | Flat 18% PO tax | Use product/line GST rate as bills already do (`comparePurchaseLineTax`) | Wrong PO totals and commitments | Low–Med | — | Low | — | **P1** |
| R-07 (C-12) | PO numbering breaks after delete | Sequence counter (atomic `$inc`) or max+1 with retry; apply to the 12 count-based routes | Creation failures, duplicate numbers | Low | — | Low | — | **P1** |
| R-08 (C-09, C-10) | Two stock stores; MO/SO no accounting | Decide the authoritative store; SO ship → stock move + COGS; MO → guard + journals | Inventory value ≠ GL | High | R-02 | High | **Yes**: costing method, MO accounting | **P1** |
| R-09 | AI dependent steps unpreviewed; no rollback | Preview dependent steps at execution-time re-confirm or block amounts until resolved; document partial-commit policy | Safe multi-step | Med | — | Low | Rollback vs keep policy | **P1** |
| R-10 (C-23, §10) | Supplier split | Option C link + supplier marker; stop auto-creating "Unknown Vendor" customers | Clean master data; enables procurement AI | Med | migration dry run | Med | **Yes** | **P2** |
| R-11 | No credit control | Add `creditLimit` + exposure check as warning or approval | Bad-debt exposure | Med | AR calc | Low | **Yes**: block vs warn | **P2** |
| R-12 | aiRuntime unaudited | Separate audit before any tenant enables EXECUTE workflows | Unknown autonomous writes | Med | — | — | Enablement policy | **P1** (audit) |
| R-13 (C-24) | Autologin token | `crypto.randomBytes`, hash at rest, POST instead of query | Token hygiene | Low | — | Low | — | **P2** |
| R-14 | Procurement agent | After R-05/R-06/R-10: supplier-product + price data, then a reorder → draft-PO plan | Client vision | High | R-05, R-06, R-10 | Med | **Yes** | **P3** |
| R-15 | Landed cost, bank feeds, carriers, PWA | Product roadmap items, not defects | — | High | — | — | **Yes** | **P3** |

---

## 18. Manual and Runtime Verification Required

1. C-08: does the transfer availability aggregate match any rows (string vs ObjectId)?
2. C-16: bill without PO reference → Match & Send → Approve, in the UI.
3. C-25: second legacy draft invoice creation.
4. C-07: create an MO, issue material, then compare `/api/inventory/stock` before and after on a disposable DB.
5. C-12: delete a middle draft PO, then create a PO.
6. Whether `matchStockMoveToPO` / `matchStockTransferToPO` can run twice per receipt.
7. Full test-suite pass rate on a disposable Mongo (needs owner approval).
8. Re-run `brain.test.ts`, `destructiveRefusal`, `planEntitlements` after `109c7aee`.
9. HSN rows actually loaded per tenant (import script).
10. Electron packaging and offline behaviour.
11. The aiRuntime workflows: which tenants have them enabled.
12. Zoho and Odoo capabilities: every competitor statement in the existing reports and the HTML is **unsourced**. Name exact editions (for example Zoho Books Premium / Zoho Inventory / Zoho CRM Enterprise; Odoo 18 Enterprise) and verify against vendor documentation before any client use.

---

## 19. Final Technical Verdict

Aupulens' **platform layer** (tenant isolation guard, middleware gating for the main modules, webhook verification) and its **AI Brain safety model** are solid and better engineered than typical. Its **operational data layer** is not yet reliable enough to present as a mature ERP:
- graphs mix generated and real data;
- stock on-hand can be wrong after manufacturing and transfers;
- the period lock and approval controls have holes;
- the PO and 3-way paths carry calculation defects.

None of this needs a rewrite. Each item is a targeted fix in an identifiable file. The order should be: integrity first (R-01 to R-04), then workflow correctness (R-05 to R-09), then capability (R-10 onward). The executive HTML should not go to the client in its current form (see `GEMINI_VS_CLAUDE_FINDINGS.md`, "Executive report corrections").

**Audit limitations:** static only; `lib/aiRuntime`, HR payroll calculations, the CRM write paths, Studio, migration and platform billing were not reviewed in depth; about 60 mass-assignment routes were identified but not individually reviewed; competitor research was not performed.

---

## Corrections after publication

- **2026-11-09, aiRuntime documentation.** This audit calls `lib/aiRuntime` "unaudited". More precisely, it was not covered by *this* audit. The system has its own handover and audits in `docs/ai/` (for example `docs/ai/README.md` and `docs/ai/audits/KILLSWITCH_AUDIT.md`). Chat-started runs are forced draft-only (`chatDraftOnly` in `lib/aiRuntime/runtime/executor.ts`). R-12 stands, reworded: review those documents against this audit's findings before any tenant enables execute-level workflows.
- **2026-11-10, remediation status.** This audit records the state at `109c7aee`. Since then:
  - Fixed in the working tree, Preview checks pending: C-01..06 (P1-01B), C-07/C-08 (P1-02), C-20 (P1-04, P1-04b; every path in §9.1 except the legacy `/api/accounting` route), C-12..16 and C-22 (P1-05).
  - Answered: §18 item 6. A receipt can't be matched twice, because the stock-move and transfer state machines prevent it.
  - Still open: C-11, C-17..19, C-09/C-10, C-21, C-23..25.
  - New findings C-31..39 are tracked only in `docs/PROJECT_STATUS.md`, which is authoritative for current status.
- **2026-11-09, Brain test history.** The project handoff records that `brain.test.ts`, `destructiveRefusal`, `planEntitlements` and the Brain DB suites passed on a disposable MongoDB on 2026-11-06 (334 passed, 0 failed), before commits `79cd3994` and `109c7aee`. §13 should be read with that in mind.
