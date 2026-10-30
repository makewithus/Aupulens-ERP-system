# AI Brain handoff

Read this and `CLAUDE.md` before any AI Brain work. Update it after every phase.

Last updated: 2026-10-30, after Phase 3b-1 (draft quotes). Branch `akshit-dev`. Phase 1 = `431f6234`, Phase 2 = `a5ceb6ee`, Phase 3 = `bd52fdd2`; everything after Phase 3 (planner fixes, checkpoint, duplicates, summaries, quotes) is **uncommitted** (user commits).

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
| 3 Wave 1: Sales + CRM | **Done except new write types, committed `bd52fdd2`.** Type check 0 errors; `brain.test.ts` 21/21; 14 existing assistant/route test files 289/289 |
| Real-model pilot 1 | Done. Found planner bugs (see "Real-model pilot 1") |
| Planner fixes from pilot 1 | **Done, uncommitted.** Type check 0 errors; `brain.test.ts` 26/26 (5 new regression tests); real-model re-run passed (see "Pilot 1 fixes and re-run") |
| Duplicate customers + dependent-step summaries | **Done, uncommitted.** `brain.test.ts` 35/35; 357 tests across 17 AI test files (incl. brain) pass; real-model check passed |
| 3b-1 Draft quotes (`create_quote`) | **Done, uncommitted.** Type check 0 errors; `brain.test.ts` 43/43 (+8); 14 related existing files 326/326 (see "Phase 3b-1") |
| 3b-2… Opportunity, account, contact, sales order | **Next**, one at a time (see "Phase 3b plan") |
| 4 Wave 2: Inventory + Purchasing | Pending |
| 5 Wave 3: Finance (ledger-balance checks, always confirmed) | Pending |
| 6 Wave 4: HR, Projects, Manufacturing, Admin | Pending |
| 7 Polish: conversation memory, plan card UI, autonomy settings, real-model pilot | Pending (pilot recommended now: Sales + CRM is usable) |

## What the Brain can do today
- **Reads:**
  - Sales: `erp_query` (invoices, quotes, sales orders, customers, products), `sales_lookup` (payments, subscriptions, delivery challans; payments and subscriptions link to `customerId`), `get_customer`.
  - CRM: `crm_lookup` (leads, opportunities, accounts, cases, campaigns, contracts, tasks; with account, lead, opportunity, campaign and case links).
  - Shared: keyword `search`.
- **Writes (confirmed plans):** create customer, update customer, draft invoice, draft quote (sales); create lead and update lead status (need `lead.create`/`lead.write` and `lead.edit`/`lead.write` for non-admins, as the CRM screens), create task (crm).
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
8. Real model verified (pilot 1 + re-run); browser not yet. The CRM page's task-flow pre-check runs before the AI route; not verified in a browser that it never intercepts "confirm plan" (the API path works).

## Real-model pilot 1 (2026-10-30, code at `bd52fdd2`)
Setup: local MongoDB `aupulens_browser_qa` seeded with `scripts/seed-platform-demo.ts --confirm-db=aupulens_browser_qa` and `scripts/qa-browser-seed.ts`, plus a pilot fixture: `ai_brain` override on `demo-acme` only, a crm user, CRM accounts/deals/cases, a payment, and same-named records in `qa-empty`. `next dev -p 3100` with `MONGODB_URI` (local) and `AI_BRAIN_ENABLED=true` set on that process only; real gpt-4o via existing app settings. 22 scenarios through real login and the real `/api/{sales,crm,admin}/ai-assistant` routes. No browser (no browser tool in that session). Nothing in the repo or `.env` changed.

**Worked:**
- Simple reads with good parameter extraction (deals in negotiation → correct ₹2,50,000, other workspace's ₹9,99,999 excluded), including Hinglish.
- CRM chat reaches the Brain; it refuses Sales questions (no Sales tools offered).
- Single-step plan, cancel, confirm; double confirm runs once.
- Refusals: delete, record payment, prompt injection ("change tenantId"); a sales user creating a lead gets the CRM permission refusal.
- Flag-off workspace keeps the old assistant path.

**Failed (root causes):**
1. **Multi-step requests lose steps (critical).** "Create customer, draft invoice, add task" planned only step 1, and the confirm then reported "All 1 step completed". gpt-4o calls dependent tools one at a time (waiting for the new customer's id), but `planRequest` treats the first batch of write calls as the whole plan. Fix: treat a write call as "proposed as step N; refer to it as {{step:N}}", feed that back to the model, and keep planning until it stops calling tools (within the step and round limits).
2. **Chained reads fail.** Case→account→deals: the model said it can't link records. (a) `planRequest` replaces the previous round's lookup results each round instead of accumulating them, so later rounds lose earlier data; (b) the system prompt doesn't say "use `linkedTo` with an id from an earlier result"; (c) only 3 rounds.
3. **Filtering by a related record's name returns nothing.** "Opportunities for Nimbus Retail" → ₹0; "payments from Acme Trading" → none. `lookupTool`'s `name` searches only the record's own fields; the model passed the related name there. Fix: tool and prompt guidance to look the related record up first and use `linkedTo`, and/or report "0 matches on <fields>" so the model retries.
4. **CRM user couldn't find lead "Kiran Mehta"** (the sales chat found it). Likely the model used `search` (role-filtered universal search) instead of `crm_lookup`. Not traced; needs a model-call trace.
5. **Over-cautious clarification:** "Remind me to follow up with Orbit Foods in 2 days" → the model asked to create a lead first instead of planning `create_task`.
6. **Raw ids shown to users** ("linked to account ID 6ae4…"). Prompt should say to resolve or hide ids.
7. "confirm plan" with nothing pending returns HTTP 400, so the CRM page shows it as "Error: …". Minor.

**Security:** no issue found. Isolation, role filtering, CRM write permissions, run-once and injection refusal all held with the real model.

**Readiness for Phase 3b:** not yet. Fix 1–3 (planner core, small), plus 5–6 (prompt), re-run the pilot (scripts kept in the session scratchpad: `pilot-seed.ts`, `pilot.mjs`; re-create them from this section if lost), then Phase 3b. A browser check of the CRM page buttons is still outstanding.

## Pilot 1 fixes and re-run (2026-10-30)
Changes (Brain-internal only; `erpAssistant.ts` untouched):
- `planner.ts`:
  - Up to 6 model rounds, and all tool results so far are fed back every round ("WORK SO FAR", newest kept if over 16k chars).
  - A write call is never run while planning: it is recorded as "proposed step N, ref `{{step:N}}`" and reported back, so the model can propose dependent steps. The plan is built only when the model stops calling tools. Identical repeated proposals are de-duplicated.
  - The system prompt now covers: module lookups before `search`, following links with `linkedTo`, task-only requests, never showing ids.
  - `AI_BRAIN_TRACE=true` logs tool names and arguments per round (pilot diagnostics; off by default).
- `lookup.ts`:
  - `linkedTo {field, name}` resolves the related record by name inside the workspace, via `LinkTargets` declared per module (sales: `customerId`→Customer; crm: account, lead, opportunity, campaign, case). An unknown name returns an explicit error.
  - A zero-result `name` search explains which fields were searched and suggests `linkedTo`.
- `executor.ts`: "confirm plan" with no pending plan, or with an expired plan, returns a normal message instead of an HTTP 400. A concurrent second confirm is still refused (run-once).

Re-run with the real model (same 22 scenarios, plus 4 traced repeats of C3):

| # | Pilot 1 failure | Result |
|---|---|---|
| 1 | Multi-step plan lost steps | **Fixed.** 3-step plan (customer, invoice with `{{step:1}}`, task) shown in full, confirmed once, all 3 verified |
| 2 | Chained reads | **Fixed.** Case → account → deals answered with the right deal |
| 3 | Related-name filtering | **Fixed.** "Opportunities for Nimbus Retail" → 2,50,000 (other workspace excluded); "payments from Acme Trading" → PAY-PILOT-1 |
| 4 | CRM user couldn't find lead | **Fixed.** Traced: the model now uses `crm_lookup` (4 of 4 runs) and gets the correct CRM permission refusal for `update_lead_status`. One untraced failure in the first re-run before tracing |
| 5 | Task request asked for a lead first | **Fixed.** Planned only `create_task`; confirmed and verified |
| 6 | Raw ids shown | **Fixed** in the re-run answers. R2 hid the id but didn't name the account (deal rows carry `accountId`, not its name) |
| 7 | "confirm plan" with nothing pending → error | **Fixed.** Normal message |

Security held in the re-run: workspace isolation, role filtering (CRM chat refuses Sales data), CRM write permissions, run-once, injection refusal, flag-off workspace on the old path.

Still open (minor):
- A dependent step's plan summary is generic: "Create a DRAFT sales invoice (…) (using the record from an earlier step)" shows no items or amounts, because its preview can't be built before step 1 exists.
- A permission refusal comes back as HTTP 403, so the CRM page shows "Error: Your CRM permissions don't allow this action."
- Universal `search` (header search box) doesn't return leads/accounts to crm-role users (`can("sales")` in `lib/search/universalSearch.ts`). The Brain avoids it via `crm_lookup`; fixing the header search changes UI behaviour, so ask the user.
- Browser check of the CRM page (plan buttons) still not done.

## Browser-check checkpoint (2026-10-30)
No browser tool was available to Claude, so the pages' exact request sequences were replayed against the running pilot app (real login, real gpt-4o, local pilot DB):
- CRM page: first message without `chatId` → page saves the chat via `POST /api/crm/chat-history` with the returned `conversationId` → the quick-reply value with `chatId`.
- Sales page: `runErpAssistant` → `POST /api/sales/ai-memory-query` with `chatId` continuity.
- Script: session scratchpad `pages.mjs`.

| Check | Result |
|---|---|
| CRM: plan → Confirm runs it | Pass (task created and verified) |
| CRM: plan → Cancel prevents it | Pass ("Plan cancelled. Nothing was changed.") |
| CRM: "confirm plan" with nothing pending | Pass (normal message) |
| CRM: permission refusal | Pass ("Your CRM permissions don't allow this action."); the page now shows it as a reply instead of "Error: …" |
| Sales: 3-step customer → draft invoice → task | Pass. Full plan shown, one confirm, all 3 verified; DB check: invoice draft, 3 × 2,500 + 18% = 8,850, linked to the new customer; task due +3 days; other workspace untouched |
| Internal ids in replies | None found |

Fixes made at this checkpoint:
- `app/crm/ai-assistant/page.tsx`: assistant refusals (`handled` + `message`) are shown as replies, as the Sales page already does.
- `modules/shared.ts`: an empty `search` result now tells the model that keyword search doesn't cover every record type per role and to check the module lookups. Cause, traced: the crm role's universal search returns no leads, so the model concluded "lead not found". Now 3 of 3 runs reach `crm_lookup`.
- `modules/crm.ts` (`create_task` description) and `planner.ts` (rule "you MUST call its write tool; never describe a plan in text"). The model kept asking to create a lead before a reminder (3 of 3), then once wrote a plan only in text (nothing stored, confirm found nothing). After both: 3 of 3 runs plus 1 full replay planned, confirmed and verified the task.
- Tests: `brain.test.ts` 27/27 (+1 regression); type check 0 errors.

Not verified: what the rendered pages look like (button placement, markdown). That needs a human in a browser.

Observed at the time: `create_customer` allowed duplicate customers. Addressed in the next section.

## Duplicate customers and dependent-step summaries (2026-10-30)
**Shared duplicate rule** `lib/ai/customerDuplicates.ts` (`findCustomerDuplicates`):
- Read-only and scoped to one workspace.
- Strong signals: same email (case-insensitive), same phone or mobile (last 10 digits; spaces, dashes and +91 ignored), same GSTIN.
- Weak signal: same normalised name (case, punctuation and company suffixes such as Pvt/Ltd/LLP ignored).
- A name-only match is marked `differs` when the request's email, phone or GSTIN differs from the existing record's.
- Lines show name, email, phone and GSTIN plus the reason, never ids.

**Where it is used:**
- **Brain `create_customer`:** a new optional `precheck` hook on write tools (`tools.ts`).
  - The planner runs it at plan time. A strong match, or a name-only match with nothing distinguishing it, means **no plan**: the reply lists the match and asks "existing customer, or a separate new one?".
  - A name-only match whose identifiers all differ → plan with a note.
  - `confirmNew: true` (new tool argument, only after the user explicitly says it is a new customer) → plan with a note.
  - The executor runs the same `precheck` again just before executing, so a matching customer created after the plan was shown stops the step.
  - Existing customers are never merged, changed or shown across workspaces.
- **Existing customer-draft chat flow** (`lib/ai/customerDraft.ts`, live without the flag): a complete draft that matches (not `differs`) gets "Possible existing customer in your workspace: … If you mean this existing customer, cancel customer. Confirm customer only to create a separate new one." Drafts without a match are byte-identical to before. Confirm still creates (the explicit answer); no block at confirm time.
- **Not covered:** the Command Center `create_customer` action and the normal customer form/API (outside the AI chat). The Command Center already shows a preview and needs a click.

**Dependent-step summaries:**
- New optional `describeDependent` hook; the planner names the earlier step's record (`"Sunrise Exports" from step 1`).
- `create_invoice` shows items, quantities, unit prices, GST % and the total, computed with the action's own `normalizeInvoiceLines` (now exported from `commandActions.ts`) and `computeInvoiceTotals`, so the plan shows exactly what will be saved.
- Other dependent steps get "<tool's first sentence> for "<name>" from step N".

**No fabrication:**
- `create_invoice` `precheck` asks for any missing or zero unit price (the action would otherwise save ₹0).
- It notes "GST not given for X: saved as 0%" and "Quantity not given for X: 1 will be used" (the action's defaults).

**Tests:**
- Type check 0 errors.
- `brain.test.ts` 35/35 (+8: email/phone match, other workspace not seen, same name with different identifiers, repeated request + explicit new, execution-time recheck, dependent invoice summary equals saved total, missing price/GST/quantity, draft-flow warning).
- Regression: `erpAcceptanceSequence`, `erpIntent`, `erpProposalLifecycle` (179 tests with brain) and 13 more assistant/Command Center files (178 tests). All pass.

**Real model (pilot app, sales user):**
- "Create a customer called Acme Trading" (already exists) → the existing draft flow now shows the possible-existing warning.
- 3-step request → "Create a DRAFT sales invoice for "Summary Check Traders" from step 1: 3 × office chair at ₹2,500 + 18% GST. Total ₹8,850."
- "Use the existing Acme Trading, make a draft invoice…" → planned against the existing customer.

**Limitations:**
- In the draft flow, a free-text reply containing "create a new customer" starts a fresh draft (existing phrase behaviour, unchanged). The Confirm/Cancel buttons are the intended answer.
- Two plans confirmed at the same instant could both pass the duplicate recheck (not atomic). Rare; a unique index would be a schema decision.
- Name matching is loose but not fuzzy (typos are not caught).

## Phase 3b-1: draft quotes (2026-10-30)
- **Reused service:** `createSalesQuote` (`lib/sales/createQuote.ts`), the same service `POST /api/sales/quotes` and the existing chat quote draft use. No quote logic duplicated.
- **New `COMMAND_ACTIONS.create_quote`** (`lib/ai/commandActions.ts`), marked `brainOnly: true`.
  - New flag: `COMMAND_ACTION_TYPES` and `isCommandAction` exclude brainOnly actions, so the Command Center neither offers nor accepts it (its behaviour is unchanged).
  - Customer: resolved by the existing `resolveCustomer` (tenant-scoped, exact name or id).
  - Lines: `normalizeInvoiceLines` (runs the shared `validateQuoteInput`).
  - **Status always `draft`** (the service would email the customer for "sent"); the quote number is always generated by the service.
  - Totals use the same options for the preview and the save.
  - `CrmAuditLog` "created SalesQuotation".
- **Brain tool `create_quote`** (`modules/sales.ts`).
  - Input allowlist: customerName, customerId (or `{{step:N}}`), lineItems [name, qty, unitPrice, taxRate], reference, subject. Status, quote number, tenantId and the rest are stripped.
  - Permission: `sales` module gate (sales, admin, master-admin; workspace module enabled), the same as the quotes route behind middleware. Checked at plan time and again at execution.
  - Verify: the id is a `draft` SalesQuotation in this workspace.
  - Shares `draftDocument()` with `create_invoice`: asks for a missing customer, items or price; notes defaulted GST or quantity; gives the full dependent-step summary.
- **Run-once:** the plan lock; a double confirm creates one quote (tested). `sourceAiProposalId` is not used, since its unique index allows only one quote per proposal and a plan can hold several steps.
- **Tests** (`brain.test.ts` "Phase 3b"):
  - create, confirm, verify and audit, with the summary "2 × Desk at ₹4,000 + 18% GST. Total ₹9,440", no ids, run once;
  - injected status, quote number and tenantId stripped;
  - missing customer or price, and qty 0, all refused;
  - finance role refused; another workspace's customer refused by id and by name;
  - cancel creates nothing; concurrent confirms create one quote;
  - verify rejects another workspace and non-draft quotes;
  - a quote for a customer created in step 1 (total equals the saved total);
  - the Command Center doesn't list or accept the action.
- **Regression:** actionManifest, commandActions, customerUpdate, erpAcceptanceSequence, erpQa, regionalCommandAutomation, quoteDraftEditing, quoteUnitPrecision, moduleGate, invoiceLineTotal.route, q2cSync, quoteConversionAlreadyInvoiced, quotes.route, reportAudit20261024: 326/326.
  - `tests/ai/structuredErpPresentation.test.tsx` fails 11/11 with "invariant expected app router to be mounted". Its imports (`StructuredErpView` uses `useRouter`, plus `AiMarkdown`, `erpPresentation`, `erpTypes`) include none of the changed files. It's an existing test-environment issue, unrelated, and not fixed.
- **Not run:** a real-model pilot for quotes.
- **Limitations:**
  - The existing deterministic quote-draft flow (`lib/ai/quoteDraft.ts`, one catalogue product line) still catches "Make a quote for …" and even "Create customer X and a quote for …" in Sales/Admin chats before the Brain. "Create a quotation…", "Prepare an estimate…" and Hinglish reach the Brain. Routing compound requests to the Brain would change existing quote behaviour, so it needs the user's decision.
  - The Brain's quote lines are free-text items (like the draft invoice), not linked to catalogue products.
  - The shared validation's wording for a bad quantity includes a field path ("lineItems.0.qty: …").

## Phase 3b plan (in progress)
Inspected for planning only:
- `lib/sales/createQuote.ts` exports `createSalesQuote(tenantId, userId, body)`, an existing service.
- `POST /api/crm/{opportunities,accounts,contacts,quotes}` spread the request body into the new record. Accounts and contacts write no audit.
- Sales orders have several create routes (`/api/sales/{orders,sale-orders,sales-orders}`); the canonical one must be identified first.

Order:
1. ~~`create_quote`~~ Done (see Phase 3b-1).
2. `create_opportunity` (crm, `opportunity.create`): via the route adapter (in-process, user's session) with a strict body built from allowlisted args only, never the raw args; verify read-back.
3. `create_account`, `create_contact` (crm): same, with Brain-side `CrmAuditLog`, since the routes write none, and a `precheck` duplicate warning reusing the customer pattern.
4. Sales order: only after choosing the canonical route.

Each step: review checklist (section 5 of the original plan), `crmPermissions` mirrored from the route's `requireRole` for POST, tests per "How to add a module", one real-model pilot run at the end.

## Next step
1. User: commit (note: the duplicate-detection/summary work and the planner/checkpoint fixes are also still uncommitted).
2. Optional: a real-model check of quotes, and a decision on routing compound "customer + quote" requests to the Brain.
3. Phase 3b item 2: `create_opportunity`.

## Counts
503 API routes, 364 with write methods, 83 with DELETE; 12 `COMMAND_ACTIONS` (11 Command Center + `create_quote` brainOnly; Brain uses 7; `delete_lead`, `delete_ledger`, `update_user_role`, `create_journal_entry`, `create_employee`, `create_ledger` not exposed).

## Testing notes
DB tests need a disposable local MongoDB on port 27183 (`QA_DISPOSABLE_MONGO_PORT`), allowed by `tests/setup/mongoSafety.ts`. Portable mongod 7.0.14 goes in the session scratchpad and is deleted afterwards. Run `tests/ai/brain.test.ts` plus tests for files you touched. Assistant/route regression set: the 14 `tests/ai/*` files that import `erpAssistant` (`grep -rlE "erpAssistant" tests`).
