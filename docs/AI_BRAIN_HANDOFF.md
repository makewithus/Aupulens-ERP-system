# AI Brain handoff

Last verified: 2026-10-30 (status check by reading code only; no tests run in that check). Branch `akshit-dev`, all work **uncommitted**.

## Objective
Users operate the whole ERP in natural language: read across modules, create/update records, run multi-step workflows. The AI acts as the logged-in user: tenant isolation, role/module permissions, business logic, validation, confirmation, idempotency and audit always apply. No raw DB access, no unreviewed routes.

## Architecture (Phase 1, on disk)
- Entry: `lib/ai/erpAssistant.ts` → when the deterministic intent parser finds nothing **and** `isBrainEnabled()` → brain.
- Flag: env `AI_BRAIN_ENABLED=true` **and** tenant entitlement `featureFlags.ai_brain` (fails closed). Off = old path.
- `lib/ai/brain/catalogue.ts`: the only tools the model sees. `READ_TOOLS` (erp_query, search, get_customer) and `WRITE_TOOLS` (create_customer, update_customer, create_lead, update_lead_status, create_task, create_invoice draft), each write delegating to `COMMAND_ACTIONS` with a `verify` read-back. `allowlistArgs` strips undeclared fields.
- `lib/ai/brain/routeAdapter.ts`: reviewed routes called in-process; re-applies the middleware module gate (`requireCommandAccess`) because middleware doesn't run in-process; output field allowlist. Only `GET /api/sales/customers/[id]` reviewed.
- `lib/ai/brain/planner.ts`: tool-calling via `callClaudeForTenant(..., { tools })`; reads run during planning; writes become a plan (max 6 steps, `{{step:N}}` refs, 30 min TTL); permission checked from session role.
- `lib/ai/brain/executor.ts`: plan stored as `AiCommandProposal` `actionType: "ai_plan"`; atomic lock on confirm; per-step permission re-check, run, verify; stop on failure, report done / failed / skipped. No auto-undo.
- Provider: `callClaudeWithTools*` added in `lib/ai/claude.ts`; optional `tools` in `lib/ai/tenantAi.ts` (existing callers unchanged).
- Tests: `tests/ai/brain.test.ts` (12 tests, model mocked).

## Status
- Phase 1: code present. Earlier session reported type check clean and 306 tests in 13 files passing; **not re-verified since**. Never tried against the real model or in a browser.
- Phase 2 (broad read coverage): **not started**.

## Read coverage facts
- Brain today: sales only (invoice, customer, quote, sales_order, product) + universal keyword search + one customer read.
- Existing lookups not yet wired in, both with query logic **inline in the route handler** (not reusable functions), each making its own LLM extraction call:
  - `app/api/sales/ai-memory-query/route.ts` (24 entities: sales, payment, subscription, delivery_challan, vendor_bill, expense, purchase_order, inventory_delivery/receipt, manufacturing_order, batch, crm_lead/opportunity/case/campaign/contract, admin_user, admin_task, activity_log). Calls `tryErpAssistant` first, so calling it from the brain would recurse.
  - `app/api/inventory/ai-memory-query/route.ts` (10 entities: product, batch, warehouse, receipt, delivery, manufacturing_order, return, stock_move, inventory_order, alert).
- **Permission gap:** the sales lookup is behind the `/api/sales` middleware gate (sales/admin), but has no per-entity check except `activity_log` (admin only). Brain must map each entity to its module gate (crm_* → crm, vendor_bill/expense/payment → finance, inventory → inventory, admin_* → admin).
- Not covered anywhere yet: HR, ledgers/journals/balances, projects.

## Next step (Phase 2, smallest)
Move the per-entity query code of the sales memory-query route (after its LLM extraction) into an exported lib function, unchanged; the route keeps calling it. Add one brain read tool `erp_lookup` whose structured args are that function's input (no second LLM call), with a per-entity module permission map and output limits. Then the same for the inventory lookup. Targeted tests only: brain tests + existing memory-query tests.

## Later
Writes per module (finance with ledger checks, inventory, HR), delete policy (off by default, per-tenant approval), conversation memory of referenced records, plan UI card, real-model pilot on one tenant.

## Rules
Nothing enabled by default; every AI-accessible route needs an individually reviewed manifest entry and tests; no bulk route import or auto-discovery; prioritise the client's top 15–20 tasks; DELETE disabled by default, per-tenant approval. Counts: 503 routes, 364 with writes, 83 DELETE, 11 command actions.
