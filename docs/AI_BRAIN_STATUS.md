# AI Brain: Status and Handoff

**Last updated:** 2026-11-17 (Batch 7: Cross-Module Integration Regression Suite, Complete) · **Code at:** `akshit-dev`.
The central tracker for AI Brain work. Update it at the end of every AI task (rules in `CLAUDE.md`).
- **Environments, owner rules and per-batch history:** START HERE in `docs/AI_BRAIN_HANDOFF.md` and `docs/AI_BRAIN_GRAVITY_WORKLOG.md`.
- **Per-module capability and client cases:** `docs/AI_BRAIN_CAPABILITY_MATRIX.md`.
- **Static audit evidence:** `docs/CLAUDE_INDEPENDENT_AUDIT.md` §13.

Evidence levels: Static → Test (mocked) → DB (disposable local Mongo) → Model (real model, owner-run) → Preview → Production → Client.

---

## 1. Current overall status
- **Stage:** The multi-task execution improvement program is active. Batches 1, 2, 3, 4, 5, 6, and 7 are complete and verified with **83 passing automated tests** (72 unit and orchestration tests + 11 genuine disposable MongoDB integration tests).
- **Client acceptance:** 27 of 28 client Excel cases PASS on **Preview** in `default-tenant` (test data). B10 (two-tab session) needs the owner's browser check. Nothing is client-accepted, and nothing is verified on client production.
- **Overall completion:** Universal dependent previews across all write tools; dedicated `create_project_task` tool in Projects; resilient execution state tracking with incremental progress persistence, runId fencing, in-process periodic heartbeat renewal, and atomic stale lock reconciliation (`reconcileStaleProposal`); universal pre-execution reference and tenant ownership verification; attribute-level post-execution verification and financial totals precision verification across all modules; complete cross-module integration regression suite covering Sales, CRM, Projects, Finance, Inventory, HR, and Manufacturing.
- **Stability:** 72 unit/orchestration tests passing in 2.53s (`tests/ai/brainCrossModuleOrchestration.test.ts`, `tests/ai/brainExecutionAndDependencies.test.ts`, `tests/ai/brainRoutingSingleAction.test.ts`) + 11 database integration tests passing in 4.18s against disposable MongoDB (`tests/ai/brainCrossModuleIntegration.testdb.test.ts`). `npx tsc --noEmit` produces 0 errors.
- **Known limitations & resolved items:**
  - Tool results are not kept between turns (active turn only).
  - *Resolved (Batches 2 & 4):* Steps that depend on earlier steps now have universal, rich `describeDependent` previews across all write tools.
  - *Resolved (Batch 3):* Property-aware reference resolution (`{{step:N.property}}`) with server-side allowlists and prerequisite skipping.
  - *Resolved (Batch 4):* Dedicated project-linked task creation (`create_project_task`) supporting upstream project references.
  - *Resolved (Batch 5):* Interrupted workflows and stale execution locks are safely reconciled (`reconcileStaleProposal`), runId fencing prevents stale writes, and atomic locks are released without duplicate writes.
  - *Resolved (Batch 6):* Pre-execution business-rule verification in `precheck` (tenant ownership, cross-tenant account rejection, active supplier/account checks, completed-project lifecycle restriction, receivable PO status check), attribute-level post-execution verification across all modules, and financial totals precision verification (`create_invoice`, `create_sales_order`, `create_quote`, `create_purchase_order`, `create_journal_entry`).
  - *Resolved (Batch 7):* Cross-module integration regression suite proving realistic multi-step workflows across ERP modules with dual-mode testing (fast orchestration + genuine disposable MongoDB integration).
  - There is no rollback after a partial plan (stopped at failure; completed steps kept).
  - Answers inherit ERP data defects (stock on-hand, flat PO tax).

## 2. Existing architecture (verified, Static)
| Part | Where | What it does |
|---|---|---|
| Entry | `lib/ai/erpAssistant.ts` `tryErpAssistant`; `/api/ai/command`; module chats with `brainOnly` | The deterministic parser (`lib/ai/erpIntent.ts`) answers simple list/count requests first; otherwise the Brain plans. Routing rules are in the `CLAUDE.md` AI Brain section |
| Switch | `catalogue.ts` `isBrainEnabled` | Needs env `AI_BRAIN_ENABLED=true` **and** plan flag `ai_brain`. Fails closed |
| Catalogue | `lib/ai/brain/catalogue.ts` | Registers tools from 9 module files. Load-time checks (unique names; a write sits in its action's module; refused actions can't be registered). `toolSpecsFor` offers only the modules this role and workspace may use |
| Module tools | `lib/ai/brain/modules/*.ts`, `lookup.ts` (`lookupTool`), `tools.ts` | Reads return `{entity,total,rows,truncated}` (10 rows max). Writes point to `COMMAND_ACTIONS` |
| Command actions | `lib/ai/commandActions.ts`, `lib/ai/brain/routeAdapter.ts` | Existing business logic; many writes call reviewed routes in-process (**middleware doesn't run, so the Brain's gates must never be wider than middleware's**) |
| Planner | `lib/ai/brain/planner.ts` | Up to 6 model rounds (`MAX_ROUNDS`); reads run immediately; writes collected into a plan of at most 6 steps (`MAX_PLAN_STEPS`), `{{step:N}}` references, 30-minute TTL, one open plan per conversation |
| Grounding | `lib/ai/brain/grounding.ts`, `summaryReplies.ts` | Figures must come from tools or the conversation; otherwise one forced tool round, then refusal; lookup replies get one rewrite, then the stored records are shown |
| Context | `lib/ai/conversationContext.ts` `budgetChatTurns` | 12,000 characters of history plus the saved summary (context only, never evidence) |
| Permissions | `lib/ai/commandAccess.ts` (`moduleRoles`, `requireWorkspaceModuleAccess`), `requireToolAccess` | Module role plus workspace entitlement; CRM writes also check `requireRole`. Checked at read time, at plan time and at execution |
| Confirmation | `AiCommandProposal` (`actionType: "ai_plan"`) | User sends "confirm plan" or "cancel plan" |
| Executor | `lib/ai/brain/executor.ts` `confirmPlan` | Atomic `params.executing` lock, then per step: access re-check → precheck → `execute` → `verify`. Stops at the first failure and keeps completed steps. Uncertain outcomes are reported as uncertain |
| Audit | `lib/ai/brain/audit.ts` `recordAiAction` → `ActivityLog`; read audit → `CrmAuditLog` (finance, hr, admin; no values) | |
| Refusals | `excludedOperation()` in `erpIntent.ts`; `AI_REFUSED_ACTIONS` | Owner-excluded operations, listed in the `CLAUDE.md` AI Brain section |
| Provider | `lib/ai/claude.ts`, `lib/ai/tenantAi.ts` | Azure OpenAI (gpt-4o). Usage limits per tenant |
| **AI Runtime** (separate) | `lib/aiRuntime/`, docs `docs/ai/` | Event- and cron-driven finance workflows with their own executor and autonomy levels. Chat-started runs are draft-only (`chatDraftOnly`). Not part of this tracker except where it touches chat |

## 3. Module understanding status
"Understanding" here means: correct tool choice and correct figures, shown at the given evidence level. Having a tool is not understanding.

| Module | Understanding | Read tools | Write tools (confirmed) | Known gaps | Status |
|---|---|---|---|---|---|
| Sales | Good on client cases (Preview) | `erp_query`, `sales_lookup`, `get_customer` | create/update customer, draft invoice, quote, sales order | Ageing buckets; payment history per customer; no credit limits in ERP | NEEDS VERIFICATION beyond client cases |
| CRM | Good on client cases (Preview) | `crm_lookup`, `pipeline_summary` | lead (create, status, update, remove one), account, contact, opportunity, task | "Contact at that account" can wrongly say none (model searches contact fields, not `linkedTo`); no opportunity stage/amount update | IN PROGRESS |
| Finance | Partial: figures DB-verified, few Preview cases | `finance_position`, `financial_summary`, `account_lookup`, `journal_lookup`, `bill_expense_asset_lookup` | draft journal | No P&L tool; no bank reconciliation status; period lock and legacy-route defects in the ERP (C-17..20) | NEEDS VERIFICATION |
| Procurement | Partial | `purchase_lookup`, `supplier_lookup`, `purchase_order_summary` | draft PO | No bills-against-PO view; PO tax flat 18% (C-11); no supplier-product or price data | NEEDS VERIFICATION |
| Inventory | Partial; on-hand figures unreliable | `inventory_lookup`, `inventory_summary`, `stock_level` | goods receipt (left at QC pending) | `stock_level` inherits the stock sign defect (C-07); two low-stock definitions; two stock stores | BLOCKED on C-07 for stock figures |
| Manufacturing | Partial (DB) | `manufacturing_lookup`, `manufacturing_summary`, `production_order_details`, `bom_details` | draft production order, edit | Group count fix ("4 vs 7 work orders") committed in `79cd3994`, not seen on Preview; shortages read on-hand (C-07) | NEEDS VERIFICATION |
| HR | Partial (DB) | `hr_lookup`, `employee_lookup`, `hr_summary` | leave request (pending) | Attendance summary, reviews; salary and bank details refused by design | NEEDS VERIFICATION |
| Projects | Partial (DB) | `project_lookup`, `project_summary` | create/update project | No change history | NEEDS VERIFICATION |
| Admin | Partial (DB) | `admin_lookup` (users, admin tasks, vendors, activity log) | admin tasks | Role changes refused by design | NEEDS VERIFICATION |

## 4. Tool inventory (verified 2026-11-09 from `lib/ai/brain/modules/*.ts`: 27 read, 23 write)
**Permissions:** the module's roles from `moduleRoles`. CRM: `sales, crm, admin, master-admin`. Projects: `project, admin, master-admin`. Every other module: `<module>, admin, master-admin`. The workspace must also have the module enabled. `search` is unrestricted at module level and scoped by role inside.
**Confirmation:** every write tool needs a confirmed plan. Reads run immediately. Finance, HR and admin reads are audited.

| Module | Read | Write | Extra requirements and known issues |
|---|---|---|---|
| shared | `search` | – | Keyword fallback |
| sales | `erp_query`, `get_customer`, `sales_lookup` | `create_customer`, `update_customer`, `create_invoice`, `create_sales_order`, `create_quote` | Customer precheck warns about duplicates. Drafts only. `create_customer` only checks that the record exists afterwards |
| crm | `pipeline_summary`, `crm_lookup` | `create_contact`, `create_account`, `create_opportunity`, `create_lead`, `update_lead_status`, `update_lead`, `remove_lead`, `create_task` | CRM `requireRole` permissions (for example `lead.delete` for `remove_lead`). `remove_lead` disqualifies, it never hard-deletes |
| inventory | `inventory_summary`, `stock_level`, `inventory_lookup` | `create_goods_receipt` | Receipt stops at QC pending. `stock_level` is wrong after MO issue and outgoing transfers (C-07) |
| finance | `supplier_lookup`, `account_lookup`, `finance_position`, `purchase_order_summary`, `financial_summary`, `bill_expense_asset_lookup`, `purchase_lookup`, `journal_lookup` | `create_purchase_order`, `create_journal_entry` | Draft PO uses product cost and a flat 18% tax. Journal is a draft (`AI-JV-<timestamp>` name) |
| hr | `employee_lookup`, `hr_summary`, `hr_lookup` | `create_leave_request` | Pending status only; balance checked |
| manufacturing | `manufacturing_summary`, `production_order_details`, `bom_details`, `manufacturing_lookup` | `create_production_order`, `update_production_order` | The only action that honours the run-once key. Never reserves, issues or moves stock |
| projects | `project_summary`, `project_lookup` | `create_project`, `update_project` | Sub-roles checked inside the actions |
| admin | `admin_lookup` | `create_admin_task`, `update_admin_task` | No passwords, phones or IPs returned |

Refused even if asked: `update_user_role`, `create_stock_adjustment`, `delete_lead` (`AI_REFUSED_ACTIONS`); posting, payments and approvals (no tools exist for them).

## 5. Context and accuracy
| ID | Issue | Type | Evidence | Status |
|---|---|---|---|---|
| ACC-01 | "Who is the contact at that account" can wrongly say none | Tool selection | Owner Preview, 2026-11-07 | NOT STARTED (a fallback in `lookupTool` was proposed, not approved) |
| ACC-02 | Tool results are not kept between turns; follow-ups re-query | Missing context | Code | BLOCKED (needs a new optional `ChatHistory` field; owner approval) |
| ACC-03 | Stock figures wrong after MO issue and transfers | Data defect (C-07) | Static | BLOCKED on ERP fix R-02 |
| ACC-04 | PO totals use a flat 18% tax | Data defect (C-11) | Static | BLOCKED on ERP fix R-06 |
| ACC-05 | Lookup grounding checks amounts and record numbers, not names or counts | Grounding limit | Code | DEFERRED (known limit) |
| ACC-06 | The model picks tools by name; a description change alone may not fix routing (B20 needed a rename) | Tool selection | Preview history | DEFERRED (known limit) |
| ACC-07 | Sales `Customer` and CRM `Account` have no stored link; matched by name | Cross-module | Code | DEFERRED (data model) |
| ACC-08 | The system prompt says the assistant can't do "inventory, HR…", yet goods-receipt and leave tools exist (`planner.ts:55`) | Prompt drift | Static | **FIXED 2026-11-16 (Test, uncommitted):** corrected prompt to list actual restricted operations (role changes, payments, posting, stock adjustments, bulk deletes) without falsely claiming inventory or HR are unsupported. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (12/12) |

## 6. Multi-step operations
- **Exists (Test/DB):** up to 6 write steps in one plan; `{{step:N}}` passes a record created earlier into a later step's top-level id field; steps run in order after one confirmation; access re-check, precheck and verify on each step; the first failure stops the plan; uncertain saves are reported as uncertain.
- **Execution pattern:** reads first (any number of rounds, up to 6 model rounds), then one plan. There is no conditional branching and no loops.
- **Limitations (Static, 2026-11-09 audit):**
  - MS-01: no rollback; completed steps stay saved.
  - MS-02: a step that uses `{{step:N}}` skips preview and parameter resolution, so the user confirms it without amounts or lines.
  - MS-03: a later step that fails preview for another reason is accepted with "checked when it runs".
  - MS-04: references work across nested objects and line items via recursive `resolveRefs` (`executor.ts`; fixed 2026-11-16).
  - MS-05: stale locks (> 2 min heartbeat expiration) safely reconciled via `reconcileStaleProposal` with zero blind writes (`executor.ts`; fixed 2026-11-17, Batch 5).
- **Multi-Task Execution Improvement Program (2026-11-16/17):**
  - **Batch 1 & 2 (COMPLETED, Test):** ACC-08 prompt drift corrected; `projectId` in `ID_FIELDS`; recursive `resolveRefs`; dependent previews for CRM tasks/contacts and Project updates.
  - **Batch 3 (COMPLETED, Test):** Explicit dependency metadata (`dependsOn: number[]`); safe property-aware reference resolution (`{{step:N.property}}`); server-side tool allowlists (`exportedProperties`); pre-execution dependency prerequisite checks and skipped-step reporting; 100% backward compatibility for existing `{{step:N}}` primary ID references.
  - **Batch 4 (COMPLETED, Test):** Universal `describeDependent` previews across Finance, Inventory, HR, and Manufacturing; dedicated `create_project_task` tool registered in Projects module with `models/admin/Task.ts`, tenant isolation, and post-execution verification.
  - **Batch 5 (COMPLETED, Test):** Resilient execution state tracking & stale lock reconciliation; execution ownership (`runId`, `startedAt`, `heartbeatAt`, `currentStep`); incremental step progress persistence to MongoDB; runId fencing on every execution write; in-process periodic heartbeat renewal (every 20s); atomic stale lock claim via `findOneAndUpdate` with runId rotation (`reconcileStaleProposal`, `reconcileProposalById`) with zero blind writes. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (44/44 passed).
- **Not possible yet:** reorder → choose supplier → compare prices → draft POs. There is no product-supplier link or price data.
- **Position:** extend the existing planner and executor (sequential execution model with explicit dependency metadata; property-aware reference resolution `{{step:N.property}}`; universal `describeDependent` previews; schema-accurate task mapping; reconciliation-based stale lock recovery). No separate DAG engine or automatic retry loops. Roadmap: Batches 3–7 in `docs/AI_BRAIN_GRAVITY_WORKLOG.md` §J.

## 7. Security and reliability
| Control | State | Evidence |
|---|---|---|
| Tenant isolation | Tenant only from session/scope; `tenantScopeScan.test.ts` ratchet; global ownership guard | Test/DB |
| Role permissions | `moduleRoles` at read, plan and execution; CRM `requireRole` on CRM writes | Test |
| Entitlements | `ai_brain` flag plus `requireWorkspaceModuleAccess` | Test |
| Sensitive read audit | finance, hr, admin to `CrmAuditLog` (no values) | Test |
| Write confirmation | All writes via a confirmed `AiCommandProposal` | Test/DB/Preview |
| Execution lock | Atomic `params.executing` | Test |
| Post-write verification | `verify` on every write; strength varies (some only check that the record exists) | Static |
| Write audit | `recordAiAction` → `ActivityLog`, read back | DB |
| External provider | Azure OpenAI; client-owned and costly; **never call it from here**; per-tenant monthly limit (test workspace: 100 calls) | Owner rule |
| AI Runtime | Separate gates and autonomy levels; chat-started runs draft-only; execute-level tools such as `reconcile_transaction` exist for enabled tenants | Static; see `docs/ai/` and `docs/ai/audits/KILLSWITCH_AUDIT.md` |
| Middleware bypass | In-process route calls skip middleware, so Brain gates must stay no wider than middleware's | Test (`aiRoleRouting.test.ts`) |

## 8. Known issues and pending work
| ID | Description | P | Files | Evidence | Status | Next action |
|---|---|---|---|---|---|---|
| AB-01 | Re-run the Brain suites after `79cd3994`/`109c7aee` | P1 | tests/ai | **DONE 2026-11-15 (after Phases 1–3):** disposable mongod 8.2.6 (127.0.0.1:27183, isolation checked, deleted after): `brain.test` 215/215 (after AB-13), `brainGrounding`, `brainLeadUpdate.testdb`, `brainRetrieval.testdb`, `destructiveRefusal`, `erpIntent`, `planEntitlements` all passed (632 tests in the run; the only failure was AB-13, then fixed). No real model. SUPERSEDED: **Partly done 2026-11-09 (P1-02):** `brain.test.ts`, `brainSummaries.testdb`, `brainLookupEntities` and `inventoryMemoryQueryRbac` passed on a disposable DB (inside 342/343; the one failure is C-35, unrelated). Not yet re-run: `destructiveRefusal`, `planEntitlements`, `brainRetrieval`, `brainLeadUpdate`, `brainGrounding`, `erpIntent` | IN PROGRESS | Run the remaining six when Brain code next changes, or before release |
| AB-02 | ACC-01 contact-at-account | P2 | `lib/ai/brain/lookup.ts` | Preview | NOT STARTED | Owner approves the fallback design |
| AB-03 | ACC-02 tool results kept between turns | P2 | `ChatHistory` model, planner | Code | BLOCKED | Schema approval |
| AB-04 | MS-02/MS-03 dependent-step preview | P1 | `planner.ts`, `executor.ts`, `crm.ts`, `projects.ts` | Test | **PARTIALLY FIXED 2026-11-16 (Test, uncommitted):** recursive `resolveRefs` handles nested objects/arrays; `describeDependent` added for CRM tasks/contacts and project updates. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (12/12) | Phase 4 |
| AB-05 | MS-01 partial-plan policy (document or compensate) | P2 | `executor.ts` | Static | NOT STARTED | Owner decision |
| AB-06 | ACC-08 prompt drift | P3 | `planner.ts` | Test | **FIXED 2026-11-16 (Test, uncommitted):** prompt updated to accurately state restricted operations without falsely refusing inventory or HR tools. Test: `tests/ai/brainExecutionAndDependencies.test.ts` | COMPLETED (Test) |
| AB-07 | Intermittent "couldn't reach the assistant" | P2 | unknown | Owner report | BLOCKED | Owner shares the Vercel log with a timestamp |
| AB-08 | 5 stray test orders in collection `inventoryorders` | P3 | data | DB read 2026-11-07 | BLOCKED | Owner decides (delete or leave) |
| AB-09 | Group count and inventory-order fixes not yet seen on Preview | P2 | `lookup.ts`, `inventory.ts` | Test | NEEDS VERIFICATION | Owner Preview check |
| AB-10 | B10 two-tab session | P2 | `lib/auth/sessionActivity.ts` | Test | NEEDS VERIFICATION | Owner browser check |
| AB-12 | **FIXED 2026-11-15 (Test, uncommitted):** the model now gets `monthlyByPeriod` (object keyed by IST YYYY-MM; months before the first posting omitted, later months without postings = 0), `allTime*` totals and `currentMonth` (period, revenue/expenses to date); window from `businessMonthStart(11)`; capped counts (`transactionCount`/`invoiceCount`/`billCount`, really the query limit) removed with the unused bills query; fallback names all-time vs this month and forecasts the next calendar month from complete months only (≥2), else says there isn't enough history. Also found: `safeContextJson` drops `_id` keys and keeps 6 array items, so the model had been seeing the 6 *oldest* monthly totals with no month at all. Tests `financeAiRoute` (+6) 35/35 incl. `chatHistoryIsolation`, UTC and IST. Model behaviour on Preview not checked. ORIGINAL: P3R-1, finance legacy chat (`app/api/finance/ai-assistant/route.ts` `fetchFinanceData`/`generateSimpleResponse`). Runs when the Brain is off for the tenant (every tenant without the `ai_brain` override), with attachments, or when the Brain declines. The model receives `monthlyRevenue/monthlyExpenses` with `_id.month = index + 1` (not the calendar month) over present months only, a window starting in server time (`new Date(y, m-11, 1)`), and an unlabelled all-time `totalRevenue`, and is told to forecast; the no-model fallback prints all-time revenue as "Current Month" | P1 | finance ai-assistant route | Static (2026-11-15 Phase 3 review) | NOT STARTED | Phase 4 batch 4.1, owner OK (changes AI answers) |
| AB-13 | **FIXED 2026-11-15 (DB, uncommitted):** the test now fails the PATCH step directly (`vi.doMock` of the transfers `[id]` route) and checks the saved draft; adapter unchanged. ORIGINAL: BRAIN-T1: `brain.test.ts` goods-receipt "failed second operation" case expects a failure MA-8 removed; stale test, fails on HEAD | P3 | `tests/ai/brain.test.ts` | Test (Phase 2) | OPEN | Phase 4 batch 4.0 |
| AB-14 | Only tenants with a per-tenant `featureFlags.ai_brain` override get the Brain (no plan grants it; today `default-tenant` only). All others use the 8 legacy module chats (own data fetch + prompt + model call, no grounding check) and the separate Command Center dispatcher (`/api/ai/command`) | P1 (decision) | `catalogue.ts` `isBrainEnabled`, module `ai-assistant` routes | Static | NEEDS OWNER DECISION | Phase 4 batch 4.3 |
| AB-15 | Single-action customer/quote routing to Brain | P1 | `lib/ai/erpAssistant.ts` | Test | **FIXED 2026-11-16 (Test, uncommitted):** removed `isMultiOperation` restriction in `tryErpAssistant:131`. Brain-enabled tenants now route single and multi-step customer/quote requests to `planRequest`/`confirmPlan`; non-Brain tenants preserve legacy deterministic handlers. Tests: `tests/ai/brainRoutingSingleAction.test.ts` (8/8 passed) | COMPLETED (Test) |
| AB-16 | Multi-Task Program Batch 3: Dependency metadata & property-aware reference resolution | P1 | `tools.ts`, `planner.ts`, `executor.ts`, module tools | Test | **FIXED 2026-11-16 (Test, uncommitted):** `STEP_REF` extended for property access; server-side allowlists on tools (`exportedProperties`); planner validates properties and bounds, attaches `dependsOn: number[]`; executor extracts allowlisted properties into rich execution records; prerequisite failure skipping with explicit error attribution; 100% backward compatible with `{{step:N}}` primary ID references. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (21/21 passed) | COMPLETED (Test) |
| AB-17 | Multi-Task Program Batch 4: Universal Dependent Previews & Project Task Support | P1 | `modules/finance.ts`, `inventory.ts`, `hr.ts`, `manufacturing.ts`, `projects.ts`, `commandActions.ts` | Test | **FIXED 2026-11-16 (Test, uncommitted):** universal `describeDependent` across Finance, Inventory, HR, and Manufacturing; dedicated `create_project_task` tool in Projects using `models/admin/Task.ts`, tenant isolation, and post-execution verification. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (33/33 passed) | COMPLETED (Test) |
| AB-18 | Multi-Task Program Batch 5: Resilient Execution State Tracking & Stale Lock Reconciliation | P1 | `executor.ts` | Test | **FIXED 2026-11-17 (Test, uncommitted):** execution ownership (`runId`, `startedAt`, `heartbeatAt`, `currentStep`); incremental step progress persistence to MongoDB; stale lock detection (`STALE_LOCK_TIMEOUT_MS = 2 min`); `reconcileStaleProposal` & `reconcileProposalById` with zero blind writes. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (40/40 passed) | COMPLETED (Test) |
| AB-19 | Multi-Task Program Batch 6: Pre-Execution Business-Rule Verification & Attribute-Level Verification | P1 | `executor.ts`, `modules/*.ts`, `tools.ts` | Test | **FIXED 2026-11-17 (Test, uncommitted):** universal reference and tenant ownership prechecks after `resolveRefs()`; customer phone/email validation; cross-tenant journal account verification; project lifecycle restrictions; receivable purchase order status checks; post-execution attribute-level verification; financial totals precision verification across invoices, sales orders, quotes, POs, and journal entries. Tests: `tests/ai/brainExecutionAndDependencies.test.ts` (57/57 passed) | COMPLETED (Test) |
| AB-20 | Multi-Task Program Batch 7: Cross-Module Integration Regression Suite | P1 | `tests/ai/brainCrossModuleIntegration.testdb.test.ts`, `tests/ai/brainCrossModuleOrchestration.test.ts`, `modules/sales.ts` | DB (disposable) + Test | **FIXED 2026-11-17 (Test + DB, uncommitted):** dual-mode integration regression suite covering Sales, CRM, Projects, Finance, Inventory, HR, Manufacturing, and Failure/Recovery; verified `header.partnerId` projection and quotation GST totals ($2 \times \text{₹}45,000 + 18\%\text{ GST} = \text{₹}1,06,200.00$). Tests: 83/83 passed (11 DB + 72 unit/orchestration), `tsc --noEmit` clean. | COMPLETED (Test + DB) |
| AB-11 | Stock answers depended on ERP fix C-07. **Fixed 2026-11-09 (P1-02):** `getOnHandQuantity` and `inventoryMetrics` use the shared ledger rule, so `stock_level`, `inventory_summary` and BOM shortages are corrected | P0 | `lib/inventory/*` | DB (disposable) | NEEDS VERIFICATION (owner Preview) | Owner checks a stock question on Preview |

## 9. Completed work history
Summary only; the detail and test counts are in `docs/AI_BRAIN_HANDOFF.md`.
| Date | Work completed | Files/components | Verification | Status |
|---|---|---|---|---|
| 2026-11-17 | Multi-Task Execution Program Batch 7: Dual-mode cross-module integration regression suite covering Sales, CRM, Projects, Finance, Inventory, HR, Manufacturing, and Failure/Recovery; verified `header.partnerId` projection and quotation GST totals ($2 \times \text{₹}45,000 + 18\%\text{ GST} = \text{₹}1,06,200.00$) | `tests/ai/brainCrossModuleIntegration.testdb.test.ts`, `tests/ai/brainCrossModuleOrchestration.test.ts`, `lib/ai/brain/modules/sales.ts` | Test + DB (11/11 DB tests passed against disposable Mongo, 72/72 unit/orchestration passed, `tsc --noEmit` 0 errors) | COMPLETED (Test + DB, uncommitted) |
| 2026-11-17 | Multi-Task Execution Program Batch 6: Pre-execution business-rule verification & attribute-level verification; universal reference and tenant ownership prechecks after `resolveRefs()`; customer phone/email validation; cross-tenant journal account verification; project lifecycle restrictions; receivable purchase order status checks; post-execution attribute-level verification; financial totals precision verification | `lib/ai/brain/executor.ts`, `lib/ai/brain/modules/*.ts`, `lib/ai/brain/tools.ts` | Test (`brainExecutionAndDependencies.test.ts` 57/57, `tsc --noEmit` 0 errors) | COMPLETED (Test, uncommitted) |
| 2026-11-17 | Multi-Task Execution Program Batch 5: Resilient execution state tracking & stale lock reconciliation; execution ownership (`runId`, `startedAt`, `heartbeatAt`, `currentStep`); incremental step progress persistence; runId fencing on every execution write; in-process periodic heartbeat renewal (every 20s); atomic stale lock claim via `findOneAndUpdate` with runId rotation (`reconcileStaleProposal`, `reconcileProposalById`) with zero blind writes | `lib/ai/brain/executor.ts` | Test (`brainExecutionAndDependencies.test.ts` 44/44, `brainRoutingSingleAction.test.ts` 8/8, `tsc --noEmit` 0 errors) | COMPLETED (Test, uncommitted) |
| 2026-11-16 | Multi-Task Execution Program Batch 4: Universal dependent previews across Finance, Inventory, HR, and Manufacturing; dedicated `create_project_task` tool in Projects module using `models/admin/Task.ts` | `lib/ai/brain/modules/*.ts`, `commandActions.ts` | Test (`brainExecutionAndDependencies.test.ts` 33/33, `tsc --noEmit` 0 errors) | COMPLETED (Test, uncommitted) |
| 2026-11-16 | Multi-Task Execution Program Batch 3: Dependency metadata (`dependsOn: number[]`), safe property-aware references (`{{step:N.property}}`), server-side tool allowlists (`exportedProperties`), prerequisite failure skip tracking, planning-time bounds & property validation | `lib/ai/brain/tools.ts`, `planner.ts`, `executor.ts`, `modules/sales.ts`, `crm.ts`, `projects.ts`, `finance.ts` | Test (`brainExecutionAndDependencies.test.ts` 21/21, `brainRoutingSingleAction.test.ts` 8/8, `tsc --noEmit` 0 errors) | COMPLETED (Test, uncommitted) |
| 2026-10-30 | Foundation, Sales + CRM writes, quotes, opportunities, accounts, contacts, sales orders, inventory/purchasing reads, draft PO, goods receipt, finance reads and draft journal (commits `a5ceb6ee`…`3b996076`) | brain core, modules | Test, DB, Model pilots | COMPLETED (per handoff) |
| 2026-10-30/31 | HR, Projects, Manufacturing reads/writes; Admin (`d905eaab` and later) | modules | Test, DB | COMPLETED (per handoff) |
| 2026-11-05 | Stabilization 1 (refused operations, stock adjustment removed, chat runtime draft-only); stabilization 2 (routing); tenant ownership guard; IST dates; shared lookup engine | erpIntent, catalogue, `lib/db` | Test, DB, Preview for B01/B03/B05 | COMPLETED (per handoff) |
| 2026-11-06 | Client bug pass; B15 single-lead delete; `ai_brain` on for `default-tenant` | various | Preview 27/28 | COMPLETED except B10 |
| 2026-11-06/07 | Intelligence batch (`f02d7a8b`), group-count and order-status fixes (`79cd3994`), totals-status defaults and disclosures (`109c7aee`) | planner, grounding, lookup, modules | Test, DB (before the last two commits), Preview partly | NEEDS VERIFICATION (AB-01, AB-09) |
| 2026-11-09 | Independent static audit of the Brain (50 tools; MS-01..05; ACC-08) | docs | Static | COMPLETED (audit only) |
| 2026-11-09 | This status file created | docs | n/a | COMPLETED |
| 2026-11-11 | C-26: catalogue header comment corrected (`create_journal_entry` is registered and drafts only; no hard-delete, role, journal-posting or payment tools) | `lib/ai/brain/catalogue.ts` (comment only), commit `e67c494e` | n/a | COMPLETED |
| 2026-11-11 | ERP fixes that touch AI paths: C-23 (`lib/docIntel/billCreate.ts`, used by AI Runtime `draft_bill`/AI-01: no invented vendors; AI-01 falls back to propose-only on error) and C-43 (atomic Document Intelligence confirm), commit `99d8664f`. AI-01 tests 9/9 on a disposable replica set. Brain mocked regression (`brain.test.ts`, `destructiveRefusal`, `planEntitlements`) still not re-run since `109c7aee`; planned in the Phase 1 consolidated regression | see `docs/PROJECT_STATUS.md` | DB (AI-01) | NEEDS VERIFICATION (Brain suite) |
| 2026-11-09 | ERP fix P1-02 (stock ledger reading) corrects Brain stock answers; Brain suites partly re-run | `lib/inventory/*` (not Brain code) | DB (disposable) | NEEDS VERIFICATION (Preview) |

## 10. Next recommended task
**AB-01: re-run the Brain regression suites on the disposable local MongoDB (needs owner approval).**
- **Objective:** confirm that `79cd3994` and `109c7aee` did not break the Brain before any further Brain change.
- **Why:** both commits went in after the last DB run. Every later Brain task assumes a green baseline.
- **Dependencies:** D-01 was resolved on 2026-11-09. Claude may create a disposable local MongoDB and must verify isolation first (`CLAUDE.md` rule 7). The owner's Atlas database and `default-tenant` are off-limits. Azure blocked through the environment variables. This task doesn't block the ERP Phase 1 work.
- **Expected outcome:** pass/fail counts for `brain.test.ts`, `destructiveRefusal`, `planEntitlements`, `brainRetrieval`, `brainSummaries`, `brainLeadUpdate`, `brainGrounding`, `brainLookupEntities`, `erpIntent`, recorded here.
- **Verification:** DB level. No real model and no Preview.

The ERP-wide priority (charts and P0 integrity fixes) is tracked in `docs/PROJECT_STATUS.md`. AB-01 doesn't block those.

## Change log
- 2026-11-09: created from the handoff, the capability matrix and the independent audit.
- 2026-11-15: programme Phase 4 (unified AI flow) context recovered; AB-12..AB-14 added; proposed batches 4.0–4.5 in `docs/PROJECT_STATUS.md` §7 item 0 (not approved). Naming: the handoff's "Phase 4" (inventory/purchasing tools, done 2026-10-30) is a Brain-internal phase, not programme Phase 4.
- 2026-11-15: Phase 4 focused batch: AB-01 done, AB-13 (BRAIN-T1) and AB-12 (P3R-1) fixed, uncommitted. Brain code unchanged. Not done by owner decision: ACC-08, AB-04, Brain reach (AB-14), Command Center / module-chat migration.
