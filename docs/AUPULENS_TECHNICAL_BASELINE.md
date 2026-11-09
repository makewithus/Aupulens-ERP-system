# Aupulens ERP — Technical Baseline

**As of:** 2026-11-09 · `akshit-dev` @ `109c7aee` · Static audit; no tests run.
**Purpose:** the reference for improvement discussions. Details and evidence: `docs/CLAUDE_INDEPENDENT_AUDIT.md`. Reconciliation with Gemini: `docs/GEMINI_VS_CLAUDE_FINDINGS.md`.

## Architecture
- Next.js 15 App Router (React 18), Mongoose 8 / MongoDB (multi-tenant by `tenantId`), NextAuth, Electron 39 desktop shell, Vitest 4.
- `middleware.ts`: session, tenant match, role gate by path prefix, plan/module gate (`lib/middleware/moduleGate.ts`).
- `lib/db.ts` installs a global guard that refuses any update or save changing a record's `tenantId`.
- Accounting libraries: `lib/accounting/` (posting, sales invoice posting, payments, stock accounting, PO matching, period lock).
- AI Brain: `lib/ai/brain/` (planner, executor, catalogue, 9 module files) on top of `lib/ai/commandActions.ts`.
- AI Runtime: `lib/aiRuntime/` (128 files, 33 workflow dirs), a separate finance-automation system. Each workflow is off unless a tenant policy enables it. **Unaudited.**
- MongoDB transactions are used in 2 places only. Most multi-document financial writes are not atomic.

## Licensed modules (8)
`admin, finance, sales, inventory, manufacturing, hr, crm, project`

## Functional domains
| Domain | Lives under | Note |
|---|---|---|
| Admin and governance | `/admin` | includes Vendors |
| Finance and GL | `/finance` | AP bills, POs, banking, GST, period lock, assets, expenses |
| Legacy accounting API | `/api/accounting` | **not role- or module-gated** |
| Sales | `/sales` | Q2C, invoices, payments, subscriptions, delivery challans, e-invoice |
| CRM | `/crm` | |
| Inventory | `/inventory` | also manufacturing orders |
| Manufacturing | `/manufacturing` | BOMs, items, logistics tracking |
| HR and payroll | `/hr` | |
| Projects | `/projects` | |
| Cross-role tools | Calendar, Marketplace, Migration, Integrations, Document Intelligence, Studio | login only |
| AI Brain | | |
| AI Runtime | | |
| Platform / master-admin | | |

## Implemented (verified in code)
- Double-entry journal validation.
- Sales invoice posting with AR, revenue and GST split.
- Finance bills: approve → post → pay, a PO-match gate, posted-amount immutability, input-GST lines, and the period lock.
- PO matching engine: price, 2-way and 3-way checks (`lib/accounting/matching.ts`).
- Stock guard against negative balances (on the routes that call it).
- Tenant ownership guard; tenant-filtered routes; foreign-reference rejection in finance routes.
- Signed webhooks (Razorpay, integrations); Document Intelligence upload validation.
- AI Brain: 50 tools (27 read, 23 write).
  - Gated by role, module and plan, re-checked at execution.
  - Arguments allow-listed; sensitive reads audited.
  - Writes run only after confirmation, under a lock, with post-write verification.
  - Grounding checks on figures.
  - Multi-step plans of up to 6 steps with `{{step:N}}` references.
- Canvas charts with zoom, pan, presets and crosshair (`TradingLineChart`, alias `ERPLineChart`; `DailyBrickBarChart`).

## Partially implemented
- **3-way matching:** the gate exists, but it is bypassable and inflates `billedQty`, and its default mode is 2-way.
- **Period lock:** enforced on manual journals, finance bills/invoices and bank reconcile only.
- **Inventory:** two stock stores (`Stock` ledger and `InventoryItem`). Manufacturing and SO shipping have no accounting. Valuation uses the unit cost supplied on each line (no FIFO or average costing).
- **Supplier master:** split between `Customer` (used by POs, bills and Document Intelligence) and `Vendor` (used by Admin, aiRuntime and migration). There is no supplier flag on Customer.
- **AI multi-step:** no rollback; steps that depend on earlier steps are not previewed.

## Not implemented
- Customer credit limits.
- Landed cost.
- Product → supplier link and supplier price lists.
- PWA / offline.
- Automated bank feeds (manual import only, per Gemini; not re-verified).
- Carrier integration.
- Measured performance benchmarks.

## Verified bugs (P0 = integrity or security)
| ID | P | Bug |
|---|---|---|
| C-01..06 | P0 | Production charts show generated history. Campaign ROI is always generated (missing endpoint). Pipeline is generated when there are fewer than 30 days of data. Bar charts are generated when the data is empty. Stats are computed over generated points. |
| C-07 | P0 | Stock sign conflict: on-hand rises after MO material issue and outgoing transfers. This also affects the AI `stock_level` answers. |
| C-17..19 | P0 | `/api/accounting/invoices/[id]`: any role can post to the GL, the client can skip approval, the body is mass-assigned, GST is folded into revenue/expense, and the journal is dated today. |
| C-20 | P0 | Period lock is missing on most posting paths. |
| C-13..15 | P1 | `billedQty` is added on every bill save; the 3-way check is not cumulative; a client-asserted match is trusted. |
| C-11 | P1 | PO tax is a flat 18%. |
| C-12 | P1 | PO numbering fails after a draft PO is deleted (pattern repeated in 12 count-based routes). |
| C-09/C-10 | P1 | SO shipping changes `InventoryItem` by name with no ledger or COGS; MO issue has no stock guard and no journals. |

## Architectural risks
- Non-atomic financial writes.
- About 60 routes apply the raw request body (tenant change is blocked; other server-owned fields are not systematically protected).
- Count-based document numbering.
- Dual stock stores.
- Dual supplier models.
- An unaudited second AI system with execute-level tools.
- Demo page `/charts-demo` reachable in production (login only).

## AI Brain capability
It reads across all 9 modules and can propose drafts and records in sales, CRM, finance (draft PO, draft journal), inventory (goods receipt left at QC pending), HR (leave request), manufacturing, projects and admin tasks. It cannot post, pay, delete (except one lead), change roles, set credit limits, or pick suppliers or prices on its own. Read answers inherit the data defects above.

## Test coverage
- 343 test files, 755 `describe` blocks, ~3,334 test cases (static count).
- Distribution: AI 154 files, platform 54, accounting 40, sales 24; inventory 2, HR 2, **manufacturing 0**.
- **No pass rate is known.** Untested: chart data integrity, stock signs and on-hand, transfers, repeated matching, legacy-route role gating, period-lock wiring per route, PO numbering after delete.

## Known limitations of this baseline
Static only. Not reviewed in depth: `lib/aiRuntime`, payroll calculations, CRM writes, Studio, migration, platform billing, and about 60 mass-assignment routes. Competitor (Zoho/Odoo) statements in earlier reports are unsourced.

## Outstanding verification work
1. Runtime-confirm C-08 (transfer availability), C-16 (non-PO bill approval), C-25 (second legacy draft), C-07 (MO stock effect), C-12 (PO number after delete).
2. Full test run on a disposable Mongo (needs approval).
3. Re-run `brain.test.ts`, `destructiveRefusal`, `planEntitlements` after `109c7aee`.
4. Separate audit of `lib/aiRuntime` and its tenant enablement.
5. Sourced Zoho/Odoo comparison with named editions.
6. Electron packaging and offline behaviour.
7. HSN data actually loaded per tenant.
