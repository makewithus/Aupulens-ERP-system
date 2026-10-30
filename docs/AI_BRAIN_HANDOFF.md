# AI Brain handoff

Read this and `CLAUDE.md` before any AI Brain work. Update it after every phase.

Last updated: 2026-10-30, after Phase 2. Branch `akshit-dev`. Phase 1 committed in `431f6234`; **Phase 2 uncommitted** (user commits).

## Objective
ONE central Brain for the whole Aupulens ERP (Sales, CRM, Finance, Inventory, Purchasing, Manufacturing, HR, Projects, Admin, future modules). Users read, combine, create and update data across modules in natural language, including multi-step requests. The Brain acts as the logged-in user: tenant isolation, role/module permissions, existing business logic, validation, confirmation, run-once, verification and audit always apply. No raw DB access. Nothing is enabled by default: every capability is individually reviewed and registered. DELETE stays disabled unless approved per tenant; money, deletes, role and settings changes always need explicit confirmation.

## Architecture (as built)
- **Entry:** `lib/ai/erpAssistant.ts` → the deterministic intent parser runs first; if it finds nothing **and** `isBrainEnabled()` → `planRequest`. Plan confirm/cancel intents live in `lib/ai/erpIntent.ts`.
- **Flag:** env `AI_BRAIN_ENABLED=true` **and** tenant entitlement `featureFlags.ai_brain` (fails closed). Either off → old path, unchanged.
- **Module files** `lib/ai/brain/modules/<module>.ts`: each exports a `BrainModule` `{ module, read, write }` of reviewed tools. Current: `shared.ts` (search), `sales.ts`, `crm.ts`.
- **Shared building blocks** `lib/ai/brain/tools.ts`: `ReadTool`, `WriteTool`, `BrainModule`, the read-result format, helpers.
- **Registry** `lib/ai/brain/catalogue.ts`: lists `BRAIN_MODULES`; checks at load that tool names are unique and that every write sits in its `COMMAND_ACTIONS` action's module. Also:
  - `toolSpecsFor(scope)`: offers only tools of modules the role may enter and the workspace has enabled;
  - `runReadTool()`: gates every read by module;
  - `allowlistArgs()`: strips undeclared fields;
  - `isBrainEnabled()`.
- **Permissions:** one source, `moduleRoles()` / `requireCommandAccess()` / `requireWorkspaceModuleAccess()` in `lib/ai/commandAccess.ts` (role + workspace module + subscription). `crm` admits sales and crm; every other module admits `<module>`, admin and master-admin. Module `"shared"` = no gate, because the underlying code already filters by role.
- **Read-result format** (every read tool): `{ entity, total, rows: [{ id, ...approved fields }], truncated, sum? }`, at most 10 rows. A field ending in `Id` (e.g. `customerId`) links to a record in another tool. That's how cross-module answers are combined.
- **Planner** `lib/ai/brain/planner.ts`: tool-calling through `callClaudeForTenant(..., { tools })`; up to 3 read rounds; writes become a plan (max 6 steps, `{{step:N}}` refs, 30 min TTL); write permission checked at plan time.
- **Executor** `lib/ai/brain/executor.ts`: plan = `AiCommandProposal` `actionType: "ai_plan"`; atomic lock on confirm; per step: permission re-check → existing action `execute` → `verify` read-back; stops on failure; reports done/failed/skipped. No auto-undo.
- **Route adapter** `lib/ai/brain/routeAdapter.ts`: reviewed routes called in-process (own `auth()` + tenant check run). Middleware does not run in-process, so the module gate is re-applied. Reviewed: `GET /api/sales/customers/[id]` only.
- **Provider:** `callClaudeWithTools*` in `lib/ai/claude.ts` (OpenAI/Azure gpt-4o); optional `tools` in `lib/ai/tenantAi.ts`.

## How to add a module (no core changes)
1. Create `lib/ai/brain/modules/<module>.ts` exporting a `BrainModule`, with `module` equal to the permission key (`finance`, `inventory`, `hr`, …).
2. Reads: wrap an existing service, query function or reviewed route; return `readResult(...)` with only approved fields plus `*Id` links. Sensitive fields (salary, bank details, cost prices) stay out unless explicitly approved.
3. Writes: point at an existing `COMMAND_ACTIONS` entry of the same module (add one wrapping an existing service if needed) and give a `verify` read-back.
4. Add the module to `BRAIN_MODULES` in `catalogue.ts`.
5. Tests in `tests/ai/brain.test.ts`: allowed role works; other roles are not offered it and are refused if the model calls it anyway; other tenant's data is never returned.

## Status
| Phase | State |
|---|---|
| 1 Foundation (planner, executor, flag, 6 write actions) | Done, committed. Simulated model only |
| 2 Foundation for all modules (module files, one permission source, role-filtered tools, gated reads, read-result format) | **Done, uncommitted.** Type check 0 errors; `brain.test.ts` 16/16; `commandActions` + `customerUpdate` 60/60 |
| 3 Wave 1: Sales + CRM full read/write | Next |
| 4 Wave 2: Inventory + Purchasing | Pending |
| 5 Wave 3: Finance (ledger-balance checks, always confirmed) | Pending |
| 6 Wave 4: HR, Projects, Manufacturing, Admin | Pending |
| 7 Polish: conversation memory, plan card UI, autonomy settings, real-model pilot | Pending (pilot recommended right after Phase 3) |

## What the Brain can do today
- **Read:** sales lookups (`erp_query`: invoice, customer, quote, sales order, product), one customer's details (`get_customer`), cross-module keyword `search`.
- **Write (confirmed plans):** create customer, update customer, draft invoice (sales); create lead, update lead status, create task (crm).
- **Not yet:** CRM pipeline reads, finance, inventory, purchasing, manufacturing, HR, projects, admin; deletes; payments; posting.

## Known gaps (verified in code)
1. **Entry point serves only sales, finance and admin chats.** `erpAssistant.ts` maps any other chat module to `sales` and requires sales access for most intents, and `conversationContext.ts` restricts chat memory by role. CRM, HR, inventory and manufacturing users therefore can't reach the Brain yet. This must be fixed in Phase 3 (needs care: it touches the existing assistant path).
2. **Existing lookups, not yet wired in:** `app/api/sales/ai-memory-query/route.ts` (24 entities across sales, crm, finance docs, inventory, manufacturing, admin) and `app/api/inventory/ai-memory-query/route.ts` (10 entities). Their query code is inline in the route handlers, each route makes its own LLM call, and the sales route calls `tryErpAssistant` first, so calling the route would recurse. Plan: move the per-entity code unchanged into lib functions returning rows + text; register reads per owning module.
3. **Permission gap in the existing sales lookup route:** only middleware's `/api/sales` gate plus admin-only `activity_log`, so a sales user can read vendor bills, expenses and admin users there. The Brain's per-module gate closes this for the Brain only. Fixing the route itself changes behaviour, so ask the user.
4. `moduleRoles("inventory")` is stricter than the middleware, which also admits finance. Safe (fails closed); align it if finance users need inventory reads.
5. Reads are not audited. Decide before HR or finance reads.
6. Never run against the real model or in a browser.

## Next step (Phase 3: Wave 1, Sales + CRM)
1. Let CRM users reach the Brain (gap 1), keeping existing sales/finance/admin chat behaviour unchanged.
2. Move the sales/crm entity blocks of the sales memory-query route into lib functions, unchanged; register reads in `modules/sales.ts` / `modules/crm.ts`.
3. Register remaining reviewed sales/CRM writes (quotes, orders, contacts, opportunities) from existing actions or routes.
4. Tests per the "How to add a module" checklist, plus that route's existing tests.

## Counts
503 API routes, 364 with write methods, 83 with DELETE; 11 `COMMAND_ACTIONS` (Brain uses 6; `delete_lead`, `delete_ledger`, `update_user_role`, `create_journal_entry`, `create_employee`, `create_ledger` not exposed).

## Testing notes
DB tests need a disposable local MongoDB on port 27183 (`QA_DISPOSABLE_MONGO_PORT`), allowed by `tests/setup/mongoSafety.ts`. Portable mongod 7.0.14 goes in the session scratchpad and is deleted afterwards. Run only `tests/ai/brain.test.ts` plus tests for files you touched.
