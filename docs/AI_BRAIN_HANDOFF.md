# AI Brain handoff

Read this and `CLAUDE.md` before any AI Brain work. Update it after every phase.

Last updated: 2026-10-30, after Phase 3 (Wave 1: Sales + CRM). Branch `akshit-dev`. Phase 1 = `431f6234`, Phase 2 = `a5ceb6ee`; **Phase 3 uncommitted** (user commits).

## Objective
ONE central Brain for the whole Aupulens ERP (Sales, CRM, Finance, Inventory, Purchasing, Manufacturing, HR, Projects, Admin, future modules). Users read, combine, create and update data across modules in natural language, including multi-step requests. The Brain acts as the logged-in user: tenant isolation, role/module permissions, existing business logic, validation, confirmation, run-once, verification and audit always apply. No raw DB access. Nothing is enabled by default: every capability is individually reviewed and registered. DELETE stays disabled unless approved per tenant; money, deletes, role and settings changes always need explicit confirmation.

## Architecture (as built)
- **Entry:** `tryErpAssistant` in `lib/ai/erpAssistant.ts`.
  - Sales, Finance and Admin chats: the deterministic intent parser runs first; if it finds nothing **and** `isBrainEnabled()` → `planRequest`.
  - CRM chat (`app/api/crm/ai-assistant/route.ts`) calls it with `brainOnly: true`: only the Brain and its plan confirm/cancel run, never the Sales deterministic engine. With `AI_BRAIN_ENABLED` off it returns `null` before touching anything, so the CRM route is unchanged.
  - The CRM page shows plan buttons from `data.actions`.
- **Flag:** env `AI_BRAIN_ENABLED=true` **and** tenant entitlement `featureFlags.ai_brain` (fails closed).
- **Module files** `lib/ai/brain/modules/<module>.ts`: each exports a `BrainModule` `{ module, read, write }` of reviewed tools. Current: `shared.ts` (search), `sales.ts`, `crm.ts`.
- **`lib/ai/brain/tools.ts`:** shared types and helpers, and the read-result format.
- **`lib/ai/brain/lookup.ts`:** `lookupTool(name, description, entities)`, a generic tenant-scoped read for any module. Per record type it declares the model, searchable fields, status field (valid values read from the schema enum, never copied), date field, amount field, approved output `fields`, and `links` (`*Id` → ObjectId path, also usable as `linkedTo` filters). Operations: list (10 rows), count, sum. Regex input is escaped; queries have `maxTimeMS`.
- **Registry** `lib/ai/brain/catalogue.ts`:
  - `BRAIN_MODULES`, with load-time checks (unique names; a write sits in its action's module);
  - `toolSpecsFor(scope)`: offers only tools of modules the role may enter and the workspace has enabled;
  - `requireToolAccess(name, scope)`: the single gate per call, made of the module gate plus, for CRM writes, the same `requireRole` permission list the CRM screen uses (`crmPermissions` on the tool, reading `User.permissions`). Used for reads, at plan time and at execution;
  - `runReadTool()`, `allowlistArgs()`, `isBrainEnabled()`.
- **Permissions:** module roles only from `lib/ai/commandAccess.ts` (`moduleRoles`, `requireCommandAccess`, `requireWorkspaceModuleAccess`); CRM write permissions from `lib/crm/rbac.ts` (`requireRole`). CRM reads are allowed for every role that passes the module gate, exactly as in the CRM routes.
- **Read-result format:** `{ entity, total, rows: [{ id, ...approved fields, *Id links }], truncated, sum? }`.
- **Planner** `lib/ai/brain/planner.ts`: tool-calling via `callClaudeForTenant(..., { tools })`; up to 3 read rounds; writes become a plan (max 6 steps, `{{step:N}}`, 30 min TTL).
- **Executor** `lib/ai/brain/executor.ts`: `AiCommandProposal` `actionType: "ai_plan"`; atomic lock; per step `requireToolAccess` → existing action `execute` → `verify`; stops on failure; no auto-undo.
- **Route adapter** `lib/ai/brain/routeAdapter.ts`: reviewed `GET /api/sales/customers/[id]` only.
- **Provider:** `callClaudeWithTools*` in `lib/ai/claude.ts` (OpenAI/Azure gpt-4o); optional `tools` in `lib/ai/tenantAi.ts`.

## How to add a module (no core changes)
1. Create `lib/ai/brain/modules/<module>.ts` exporting a `BrainModule`, with `module` equal to the permission key (`finance`, `inventory`, `hr`, …).
2. Reads: prefer `lookupTool(...)` with entity specs (approved fields + `*Id` links only), or wrap an existing service or reviewed route returning `readResult(...)`. Sensitive fields (salary, bank details, cost prices) stay out unless explicitly approved.
3. Writes: point at an existing `COMMAND_ACTIONS` entry of the same module, with a `verify`. If the module's screens use extra permission checks (as CRM's `requireRole`), mirror them on the tool.
4. Add the module to `BRAIN_MODULES` in `catalogue.ts`.
5. Make sure that module's users can reach the Brain from their chat (see gap 1).
6. Tests in `tests/ai/brain.test.ts`: allowed role works; other roles are not offered it and are refused if the model calls it anyway; other tenant's data is never returned; links filter correctly.

## Status
| Phase | State |
|---|---|
| 1 Foundation (planner, executor, flag, 6 write actions) | Done, committed. Simulated model only |
| 2 Foundation for all modules | Done, committed `a5ceb6ee` |
| 3 Wave 1: Sales + CRM | **Done except new write types, uncommitted.** Type check 0 errors; `brain.test.ts` 21/21; 14 existing assistant/route test files 289/289 |
| 3b Route-backed writes (opportunity, quote, contact, account, sales order) | **Next** |
| 4 Wave 2: Inventory + Purchasing | Pending |
| 5 Wave 3: Finance (ledger-balance checks, always confirmed) | Pending |
| 6 Wave 4: HR, Projects, Manufacturing, Admin | Pending |
| 7 Polish: conversation memory, plan card UI, autonomy settings, real-model pilot | Pending (pilot recommended now: Sales + CRM is usable) |

## What the Brain can do today
- **Reads:**
  - Sales: `erp_query` (invoices, quotes, sales orders, customers, products), `sales_lookup` (payments, subscriptions, delivery challans; payments and subscriptions link to `customerId`), `get_customer`.
  - CRM: `crm_lookup` (leads, opportunities, accounts, cases, campaigns, contracts, tasks; with account, lead, opportunity, campaign and case links).
  - Shared: keyword `search`.
- **Writes (confirmed plans):** create customer, update customer, draft invoice (sales); create lead and update lead status (need `lead.create`/`lead.write` and `lead.edit`/`lead.write` for non-admins, as the CRM screens), create task (crm).
- **Who can reach it:** Sales, Finance and Admin chats (deterministic engine first) and the CRM chat (Brain only). Tools are filtered by role.
- **Cross-module:** within Sales (customer → invoices/payments/subscriptions) and within CRM (account → deals/cases/contracts/tasks). A Sales customer and a CRM account are different records with no stored link; the model can only match them by name through `search`.

## Known gaps (verified in code)
1. **HR, Inventory and Manufacturing chats don't reach the Brain yet.** Their routes (`app/api/{hr,inventory}/ai-assistant`) don't call `tryErpAssistant`. Use the same `brainOnly` hook as CRM when their wave adds tools. `chatModule` in `erpAssistant.ts` honours a non-sales module only for `brainOnly` CRM; extend that list the same way.
2. **No new Sales/CRM write types yet.** Every existing non-destructive Sales/CRM `COMMAND_ACTION` is already registered. Opportunities, quotes, contacts, accounts and sales orders have their logic only in API routes, so they need either new `COMMAND_ACTIONS` wrapping that logic or executor support for reviewed route writes (route adapter + manifest + verify). That is Phase 3b.
3. **Command Center CRM actions skip CRM write permissions.** `create_lead` and `update_lead_status` in `lib/ai/commandActions.ts` don't apply `requireRole` as the CRM screens do. The Brain now enforces it; the Command Center does not. Fixing it changes Command Center behaviour, so ask the user.
4. **Existing sales memory-query route permission gap:** only middleware's `/api/sales` gate plus admin-only `activity_log`, so a sales user can read vendor bills, expenses and admin users there. Not used by the Brain; fixing it changes behaviour, so ask the user.
5. `GET /api/crm/leads` and `GET /api/crm/leads/[id]` call `requireRole(...)` without using its result (no effect today, since reads are always allowed). Harmless now; worth fixing when real read permissions arrive.
6. `moduleRoles("inventory")` is stricter than the middleware (which also admits finance). Align it in Wave 2 if finance users need inventory reads.
7. Reads are not audited. Decide before HR/finance reads.
8. Never run against the real model or in a browser. The CRM page's task-flow pre-check runs before the AI route. Not verified that it never intercepts "confirm plan".

## Next step
Recommended: a short real-model pilot on a test tenant (Sales + CRM chats, flag on) before Phase 3b. Then Phase 3b: choose between new `COMMAND_ACTIONS` wrapping the existing opportunity/quote/contact logic (simpler) or generic reviewed route writes in the executor (reusable for all later waves). Recommendation: route writes, reviewed one route at a time.

## Counts
503 API routes, 364 with write methods, 83 with DELETE; 11 `COMMAND_ACTIONS` (Brain uses 6; `delete_lead`, `delete_ledger`, `update_user_role`, `create_journal_entry`, `create_employee`, `create_ledger` not exposed).

## Testing notes
DB tests need a disposable local MongoDB on port 27183 (`QA_DISPOSABLE_MONGO_PORT`), allowed by `tests/setup/mongoSafety.ts`. Portable mongod 7.0.14 goes in the session scratchpad and is deleted afterwards. Run `tests/ai/brain.test.ts` plus tests for files you touched. Assistant/route regression set: the 14 `tests/ai/*` files that import `erpAssistant` (`grep -rlE "erpAssistant" tests`).
