# AI Brain: Status and Handoff

**Last updated:** 2026-11-09 (P1-02) · **Code at:** `akshit-dev` @ `109c7aee` (same commit as `personal/main`)
The central tracker for AI Brain work. Update it at the end of every AI task (rules in `CLAUDE.md`).
- **Environments, owner rules and per-batch history:** START HERE in `docs/AI_BRAIN_HANDOFF.md`.
- **Per-module capability and client cases:** `docs/AI_BRAIN_CAPABILITY_MATRIX.md`.
- **Static audit evidence:** `docs/CLAUDE_INDEPENDENT_AUDIT.md` §13.

Evidence levels: Static → Test (mocked) → DB (disposable local Mongo) → Model (real model, owner-run) → Preview → Production → Client.

---

## 1. Current overall status
- **Stage:** the client bug phase is closed. The "intelligence" phase (making the existing Brain smarter, with no new subsystems) is paused while the owner reviews the 2026-11-09 audit.
- **Client acceptance:** 27 of 28 client Excel cases PASS on **Preview** in `default-tenant` (test data). B10 (two-tab session) needs the owner's browser check. Nothing is client-accepted, and nothing is verified on client production.
- **Overall completion:** no percentage is given; there is no evidence basis for one. All 9 modules have reads and at least one confirmed write, but understanding depth differs by module (§3).
- **Stability:** last full set of Brain DB suites passed on 2026-11-06 (334 passed, 0 failed). Commits `79cd3994` and `109c7aee` came after that; only mocked unit tests ran for them. The owner has reported intermittent "couldn't reach the assistant" errors; the cause is unknown.
- **Known limitations, in brief:**
  - Tool results are not kept between turns.
  - Steps that depend on earlier steps are not previewed.
  - There is no rollback after a partial plan.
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
| ACC-08 | The system prompt says the assistant can't do "inventory, HR…", yet goods-receipt and leave tools exist (`planner.ts:55`) | Prompt drift | Static | NOT STARTED |

## 6. Multi-step operations
- **Exists (Test/DB):** up to 6 write steps in one plan; `{{step:N}}` passes a record created earlier into a later step's top-level id field; steps run in order after one confirmation; access re-check, precheck and verify on each step; the first failure stops the plan; uncertain saves are reported as uncertain.
- **Execution pattern:** reads first (any number of rounds, up to 6 model rounds), then one plan. There is no conditional branching and no loops.
- **Limitations (Static, 2026-11-09 audit):**
  - MS-01: no rollback; completed steps stay saved.
  - MS-02: a step that uses `{{step:N}}` skips preview and parameter resolution, so the user confirms it without amounts or lines.
  - MS-03: a later step that fails preview for another reason is accepted with "checked when it runs".
  - MS-04: references only work in top-level id fields, not inside line items.
  - MS-05: if the process dies after the lock, the plan stays `proposed` with `executing:true` and can't be cancelled (harmless but stale).
- **Not possible yet:** reorder → choose supplier → compare prices → draft POs. There is no product-supplier link or price data.
- **Position:** extend the existing planner and executor (fix MS-01..03 first). No new agent framework.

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
| AB-01 | Re-run the Brain suites after `79cd3994`/`109c7aee` | P1 | tests/ai | **Partly done 2026-11-09 (P1-02):** `brain.test.ts`, `brainSummaries.testdb`, `brainLookupEntities` and `inventoryMemoryQueryRbac` passed on a disposable DB (inside 342/343; the one failure is C-35, unrelated). Not yet re-run: `destructiveRefusal`, `planEntitlements`, `brainRetrieval`, `brainLeadUpdate`, `brainGrounding`, `erpIntent` | IN PROGRESS | Run the remaining six when Brain code next changes, or before release |
| AB-02 | ACC-01 contact-at-account | P2 | `lib/ai/brain/lookup.ts` | Preview | NOT STARTED | Owner approves the fallback design |
| AB-03 | ACC-02 tool results kept between turns | P2 | `ChatHistory` model, planner | Code | BLOCKED | Schema approval |
| AB-04 | MS-02/MS-03 dependent-step preview | P1 | `planner.ts:197-219`, `executor.ts` | Static | NOT STARTED | Design: re-preview at execution, or show unresolved fields |
| AB-05 | MS-01 partial-plan policy (document or compensate) | P2 | `executor.ts` | Static | NOT STARTED | Owner decision |
| AB-06 | ACC-08 prompt drift | P3 | `planner.ts` | Static | NOT STARTED | One-line prompt fix plus a test |
| AB-07 | Intermittent "couldn't reach the assistant" | P2 | unknown | Owner report | BLOCKED | Owner shares the Vercel log with a timestamp |
| AB-08 | 5 stray test orders in collection `inventoryorders` | P3 | data | DB read 2026-11-07 | BLOCKED | Owner decides (delete or leave) |
| AB-09 | Group count and inventory-order fixes not yet seen on Preview | P2 | `lookup.ts`, `inventory.ts` | Test | NEEDS VERIFICATION | Owner Preview check |
| AB-10 | B10 two-tab session | P2 | `lib/auth/sessionActivity.ts` | Test | NEEDS VERIFICATION | Owner browser check |
| AB-11 | Stock answers depended on ERP fix C-07. **Fixed 2026-11-09 (P1-02):** `getOnHandQuantity` and `inventoryMetrics` use the shared ledger rule, so `stock_level`, `inventory_summary` and BOM shortages are corrected | P0 | `lib/inventory/*` | DB (disposable) | NEEDS VERIFICATION (owner Preview) | Owner checks a stock question on Preview |

## 9. Completed work history
Summary only; the detail and test counts are in `docs/AI_BRAIN_HANDOFF.md`.
| Date | Work completed | Files/components | Verification | Status |
|---|---|---|---|---|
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
