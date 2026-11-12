# Legacy `/api/accounting/*`: Security Matrix (P1-03A)

**Date:** 2026-11-09 · **Code at:** `akshit-dev` @ `109c7aee` (plus the uncommitted P1-01B chart changes, which don't touch these routes) · **Type:** read-only investigation; nothing changed.
**Status (2026-11-12):** §6 spec **approved** by the owner with D1–D3 (§7). D-03a-c **implemented and committed** (`82f94d73`, DB-verified, Preview pending); D-03d/C-25 implemented 2026-11-12 (uncommitted, DB-verified). SUPERSEDED (2026-11-12): "spec awaits the owner's final review. Not implemented."
Related findings: C-17, C-18, C-19, C-20, C-25 (`docs/CLAUDE_INDEPENDENT_AUDIT.md`, `docs/PROJECT_STATUS.md`).

## 1. How these routes are protected today (verified)
- **Authentication:** every handler calls `auth()` (NextAuth session) and `requireTenantId(session)`. There is no API-key or token path, so only logged-in users can call them.
- **Role gate:** **none.** `middleware.ts` gates `/api/finance`, `/api/sales` and the other module prefixes by role, but has no `/api/accounting` branch. No handler checks a role.
- **Module or plan gate:** **none.** `lib/middleware/moduleGate.ts` `MODULE_PATH_MAP` has no `/api/accounting` entry, so a workspace whose plan has no `finance` module can still use these routes. The subscription-inactive check does apply.
- **Tenant isolation:**
  - Reads and updates filter on the session `tenantId`.
  - `lib/db/tenantOwnershipGuard.ts` blocks changing a record's tenant.
  - **Not checked:** whether referenced ids (`partnerId`, `accountId`, `parentId`, `productId`) belong to the same tenant. The finance routes do check this with `rejectForeignCustomer` / `rejectForeignRecords`.
- **Period lock:** **none** in any of the 8 handlers.
- **Gated equivalents already exist:**
  - `/api/finance/accounting/accounts` (GET, POST, PATCH, DELETE; Chart of Accounts screen; finance role through middleware).
  - `/api/finance/invoices` and `/[id]` (finance role; period lock enforced).
- **Callers outside the UI:** none. No server code, AI Brain, AI Runtime, Studio, integration or Electron file calls `/api/accounting`.
- **Tests:** `tests/accounting/legacy-accounts.route.test.ts` (DB-backed) covers only `GET /accounts?type=bank`. No invoice route has a test.

## 2. Endpoint matrix

Roles: `admin` and `master-admin` are implied wherever a role list is given.

| # | Endpoint | Method | Authentication | Current permission | Callers (verified) | Required roles (proposed) | Risk | Proposed correction |
|---|---|---|---|---|---|---|---|---|
| E1 | `/api/accounting/accounts` | GET (`?type=bank`, `?type=tds-receivable`) | Session + tenant | Any role, any plan | **13 call sites:** sales products page and product popup, customer popup, `CustomerForm` and `PaymentForm` (sales); manufacturing items and products; inventory stock; finance popups (asset, bank import, bill, expense, invoice, journal) | finance, sales, inventory, manufacturing | **Low.** The Chart of Accounts is readable by hr, project and crm roles. GET also **writes**: it auto-seeds the chart when empty, and `type=tds-receivable` runs `ensureChartOfAccounts` | Add a role allow-list in the handler. **No module gate:** workspaces without `finance` (for example the admin, hr and inventory plan) use it from the inventory stock page. Keep the seeding (behaviour change otherwise) |
| E2 | `/api/accounting/accounts` | POST | Session + tenant | Any role, any plan | **9 call sites**, all sending `{code, name, account_type, reconcile, parent_id?}`: sales products page and product popup, customer popup (sales); manufacturing products; finance popups (asset, bank import, expense, invoice, journal) through `SelectSearchAdd` | finance, plus **sales and manufacturing only if the owner keeps inline GL-account creation (D-03a)** | **Medium.** Any role can add GL accounts. `...body` lets a client set `isLocked`, `isSystemSeeded` (hides the account from bank pickers and blocks deletion), `normal_balance`, `is_contra_account`, `status` and `parentId`, with no tenant check on the parent. `account_type` isn't validated. `parent_id` is silently dropped (the schema field is `parentId`) | Field allow-list `{code, name, account_type, reconcile, description, parentId}` (accept `parent_id` as an alias). Validate `account_type` against `GROUP_MAPPING`. Check `parentId` belongs to the tenant. Role list per D-03a |
| E3 | `/api/accounting/invoices` | GET | Session + tenant | Any role, any plan | **None** | finance | **Medium (data exposure).** Returns **every** customer invoice and vendor bill, all fields, with the full customer record, unbounded, to any role | Restrict to finance. Or retire it: no caller exists |
| E4 | `/api/accounting/invoices` | POST | Session + tenant | Any role, any plan | **1:** `/finance/bills` "Generate invoice from bill" (finance screen; sends a draft `out_invoice` with lines and totals, **no `name`**) | finance | **High.** `...body` lets any role create an invoice already `posted` or `paid`, with any `amountResidual`, `journalId`, `poMatchStatus: "matched"` or `moveType`. No ledger entry is made. `partnerId`, `accountId` and `productId` aren't tenant-checked, so a foreign `partnerId` is later **populated across tenants** by E3/E5 (possible cross-tenant read if another tenant's id is known). C-25: the default name `"Draft"` under the unique `{tenantId, name}` index means a second unnamed draft fails | Restrict to finance. Allow-list the fields the bills page sends. Force `state: draft`, `paymentState: not_paid`, `amountResidual = amountTotal`; strip `journalId` and match fields. Add `rejectForeignCustomer` and `rejectForeignRecords` (accounts, products). C-25: give drafts a unique placeholder name (a numbering decision, needs approval) |
| E5 | `/api/accounting/invoices/[id]` | GET | Session + tenant | Any role, any plan | **None** | finance | **Medium.** Any role reads any invoice or bill with its full customer record; populate follows foreign `partnerId`s (see E4) | Restrict to finance, or retire |
| E6 | `/api/accounting/invoices/[id]` | PATCH | Session + tenant | Any role, any plan | **None** | finance (if kept) | **Critical (C-17..19).** Any role can approve and post to the ledger. `approvalRequired: false` from the client skips approval (draft → posted). `Object.assign(invoice, body)` edits amounts, lines, partner and state, including on posted documents. Posting folds GST into revenue/expense lines, dates the journal today and checks no period lock. The journal is written before the invoice is saved, with no transaction, so a failed save can leave an unlinked journal. (Rechecked: a refused approval can't leave a journal, because the transition check runs first.) | **Recommended: retire the write path.** Return 410 with a pointer to `/api/finance/invoices/[id]`, which already handles posting with the lock. If it must stay: finance only, no client `approvalRequired`, field allow-list, posted documents immutable, period lock, GST split, invoice-date posting (accounting changes, so separate approval) |
| E7 | `/api/accounting/invoices/[id]` | DELETE | Session + tenant | Any role, any plan | **None** | finance | **Medium.** Any role hard-deletes draft invoices or bills. Only drafts can be deleted, but there's no period-lock check | Restrict to finance (or retire with E6). Add the period lock on the invoice date |
| E8 | `/api/accounting/invoices/from-order` | POST | Session + tenant | Any role, any plan | **None** (the sales flow uses `/api/sales/...convert-to-invoice`) | sales, finance (if kept) | **Medium.** Any role creates invoices from any sales order, including draft or cancelled ones, with no duplicate-invoice check. Name `"Draft"` (C-25). Totals copied from the order | **Recommended: retire** (no caller; superseded). If kept: sales or finance only, require a confirmed order, refuse a second invoice, unique draft name |

## 3. Effect of each correction on existing consumers
| Correction | Who could be affected | Assessment |
|---|---|---|
| E1 role allow-list | hr, project and crm users | **No current screen of theirs calls it** (all 13 callers are on sales, manufacturing, inventory and finance screens). Safe |
| E1 module gate (not proposed) | Workspaces without `finance` that use inventory, sales or manufacturing | Would break their account pickers, so it is **not recommended** |
| E2 field allow-list | All 9 callers | They send only allow-listed fields. Safe. Mapping `parent_id` → `parentId` *fixes* the dropped parent (a small behaviour change: parents start being saved) |
| E2 role restriction to finance | Sales (product, customer popups) and manufacturing (products) inline "add account" | **Would break inline creation** for those roles. Needs D-03a |
| E3, E5, E7 restrict or retire | Nobody (no callers) | Safe. External API clients can't call these routes (session only) |
| E4 restrict and allow-list | `/finance/bills` (finance role) | Compatible: its payload fits the allow-list and it already sends `state: "draft"` |
| E4 C-25 unique draft name | Anything displaying `"Draft"` | Numbering and display change, so it needs approval |
| E6 retire (410) | Nobody (no UI or server caller) | Safe for the app. An undocumented external script using a browser session would break, which is unlikely and can't be checked here |
| E8 retire | Nobody | Safe |
| Period lock on E4, E6, E7 | Finance users editing old periods | Intended control. Lock modules `sales` (`out_invoice`) and `purchases` (`in_invoice`), as the finance routes use |

## 4. Approvals needed (D-03)
- **D-03a:** may sales and manufacturing users keep creating GL accounts inline? **Recommendation:** yes for now: allow-list the fields, validate the type, and keep their roles (no workflow break). Revisit after Phase 2A.
- **D-03b:** retire E6 PATCH, E8 from-order, E3 GET and E5 GET (410 plus a pointer) rather than harden them. **Recommendation:** retire E6 and E8, and restrict E3, E5 and E7 to finance. Retiring removes the most dangerous posting path with no consumer impact.
- **D-03c:** E1 and E2 role lists as in §2 (no module gate on accounts).
- **D-03d:** C-25 placeholder naming for legacy drafts.
- Proposed with D-03 but code-level, not policy: the E2 and E4 field allow-lists, the tenant checks on referenced ids, and the period lock on E4, E6 and E7. Each needs a route-level mocked test.

## 5. Not verified
- Runtime behaviour: everything above is from reading code.
- Whether any production tenant has legacy invoices created through E4 or E8 (would need a data read, which is off-limits).
- Whether drafts named "Draft" already exist, which would make C-25 fail now.

## 6. Implementation spec (2026-11-11, callers re-verified; awaiting final owner review)
**Callers re-checked 2026-11-11 (grep of app, components, lib, store, hooks, scripts, electron):**
- `accounts` GET: 13 sites on sales, finance, inventory and manufacturing screens. Middleware restricts those screens to: `/sales` sales; `/finance` finance; `/inventory` inventory + finance; `/manufacturing` manufacturing (admin and master-admin everywhere).
- `accounts` POST: sales products page and product popup, customer popup, manufacturing products, finance popups. SUPERSEDED (2026-11-12, re-check): "Inventory never POSTs" was wrong. `/inventory/operations/deliveries` and `/receipts` render `CustomerPopupContent` with no accounts and no create handler, so its own inline "add account" POSTs as an inventory user (D1).
- `invoices` POST: only `/finance/bills` "Generate invoice from bill" (`app/finance/bills/page.tsx` `handleGenerateInvoiceFromBill` / `handleSaveInvoice`, edited in `InvoicePopupContent`). Payload: `moveType: out_invoice, partnerId, invoiceDate, dueDate, invoiceLines[productId, name, quantity, priceUnit, priceSubtotal, accountId], state: draft, currencyId, amountUntaxed, amountTax, amountTotal, sourceDocument`, and optionally `receivableAccountId`.
- No caller: invoices GET, `[id]` GET/PATCH/DELETE, `from-order`. Only `tests/accounting/legacy-accounts.route.test.ts` imports these handlers (accounts GET). AI-14 and a comment in `lib/accounting/reports.ts` mention the `[id]` PATCH as a source of journal `sourceId`; they only read that field.
- Nothing in the code depends on an Invoice named `"Draft"`.

| Endpoint | Change |
|---|---|
| `accounts` GET | Roles finance, sales, inventory, manufacturing, admin, master-admin; others 403. No module gate. Seeding unchanged |
| `accounts` POST (D-03a, D-03c) | Roles finance, sales, manufacturing, admin, master-admin. Allow-list `code, name, account_type, reconcile, description, parentId` (accept `parent_id` as an alias). Validate `account_type` against `GROUP_MAPPING`; `parentId` must belong to the tenant |
| `invoices` POST (D-03b) | finance, admin, master-admin. Allow-list the payload above. Force `state: draft`, `paymentState: not_paid`, `amountResidual = amountTotal`, `moveType: out_invoice`. `rejectForeignCustomer` + `rejectForeignRecords` (accounts, products). `assertTransactionNotLocked(tenantId, "sales", invoiceDate)` |
| `invoices` GET, `[id]` GET, `[id]` DELETE | finance, admin, master-admin. DELETE also checks the period lock on the invoice date |
| `[id]` PATCH, `from-order` POST | Retired: 410 with a pointer to `/api/finance/invoices/[id]` and `/api/sales/quotes/[id]/convert-to-invoice` |
| D-03d (C-25) | A draft without a name gets `DRAFT-<new ObjectId hex>` |

**Compatibility risk:** hr, project, crm and `user` roles calling these routes directly get 403 (no screen of theirs does). **Tests planned:** one mocked route test per endpoint (roles, allow-list, forced fields, foreign ids, 410), each failing on today's code; plus `legacy-accounts.route.test.ts`.


## 7. Implementation (2026-11-12: D-03 committed `82f94d73`; C-25 uncommitted)
Owner approval 2026-11-12: §6, plus **D1** inventory may POST accounts, **D2** legacy DELETE refuses vendor bills, **D3** GETs never populate another workspace's partner, master-admin in every list (tenant still from the session only), and a strict parent check that keeps the reserved-tenant aliases.

| Endpoint | Implemented |
|---|---|
| `accounts` GET, POST | Roles finance, sales, inventory, manufacturing, admin, master-admin (else 403). POST saves only `code, name, account_type, reconcile, description, parentId` (`parent_id` alias); `account_type` must be a `GROUP_MAPPING` key (own property, string), else 400; a parent must be a valid id of an account in `ownTenantIds(tenantId)` (`lib/tenant/foreignCustomer.ts`, the same alias rule as `isForeignRecord`), else 400 |
| `invoices` GET, `[id]` GET | finance, admin, master-admin. `populate({ path: "partnerId", match: { tenantId: { $in: ownTenantIds } } })`: a foreign partner shows as `null` |
| `invoices` POST | finance, admin, master-admin. Header and line allow-list (the bills page payload). Forced `out_invoice`, `draft`, `not_paid`, residual = total. `rejectForeignCustomer`, `rejectForeignRecords` (line accounts, `receivableAccountId`, products). Sales lock on the invoice date (today when none is sent, the schema default). Name `DRAFT-<own _id>`, client `name` ignored (C-25; the same on `/api/finance/invoices` POST, which also ignores `invoiceNumber`) |
| `[id]` DELETE | finance, admin, master-admin. Vendor bill → 400 pointing to `/api/finance/bills/[id]`; draft only; lock on `lockModuleForMoveType` + invoice date |
| `[id]` PATCH, `from-order` POST | 410 with pointers. The PATCH posting helpers (no exports, no references outside the file) were removed |

**Test:** `tests/accounting/legacyAccountingSecurity.testdb.test.ts` (13; standalone DB is enough) and `legacy-accounts.route.test.ts` (now sends a finance session).
**Known, out of scope:** invoice totals still come from the client (drafts with no posting path, as MA-4); the "Generate invoice from bill" draft has no screen that lists or posts it; the `Invoice` schema default name is still `"Draft"` (only a create path that sets no name would hit it). C-25 test: `tests/accounting/draftNaming.testdb.test.ts`.
