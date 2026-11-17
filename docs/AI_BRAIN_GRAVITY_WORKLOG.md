# Aupulens ERP — AI Brain Worklog (Antigravity Handoff)

**Document:** `docs/AI_BRAIN_GRAVITY_WORKLOG.md`  
**Purpose:** Temporary audit trail and handoff record for AI-related development during Claude's quota pause.  
**Operating Rules:** Strictly read-only on production Atlas (`Aupulens-erp`); zero destructive Git operations; preserve all existing functionality; minimal backward-compatible changes; evidence-based logging.

---

## A. Handoff Baseline

- **Date Work Started:** 2026-11-16T21:17:00+05:30
- **Starting Branch:** `akshit-dev`
- **Starting Git Commit:** `520520a0` (`chore: test commit` on top of `c0f5a245`)
- **Remote Alignment:** `personal/akshit-dev` and `personal/main` at `c0f5a245`. `akshit-dev` ahead by 1 empty test commit (`520520a0`). Working tree clean.
- **Starting Status References:**
  - `CLAUDE.md`: Mandatory start file; defines evidence levels (Static → Test → DB → Model → Preview → Production → Client), strict DB safety (D-01), role permissions.
  - `docs/PROJECT_STATUS.md`: Canonical project status. Phase 1 (core backend) stabilized; Phase 2 (reliability) closed with documented exceptions; Phase 3 (charts/analytics) closed with Batch 3.3 (`e614417b`); Phase 4 AI baseline initialized.
  - `docs/AI_BRAIN_STATUS.md`: Existing AI Brain status. 27 read tools, 23 write tools; 9 module files under `lib/ai/brain/modules/`; multi-round planning (max 6 rounds); multi-step plans (max 6 steps); atomic execution locks (`params.executing`); read/write audit logging.
- **Previously Completed AI Work:**
  - Commit `c0f5a245`: Fixed finance assistant monthly figures by IST calendar month (AB-12 / P3R-1), labelled all-time vs current month, honest fallback forecast; fixed stale goods-receipt test (BRAIN-T1 / AB-13).

---

## B. Investigation Log

### Entry B-01: Git State and Repository Integrity
- **Date/Time:** 2026-11-16T21:17:08+05:30
- **What was inspected:** Branch, working tree status, recent git log (`git status`, `git log -n 5 --oneline`).
- **Files/Components:** Entire repository working tree.
- **Findings:** Working tree is clean on branch `akshit-dev`. Recent commit `520520a0` is an empty test commit on top of `c0f5a245`. Remote `origin/main` is untouched at `bf5ebb3e`.
- **Action Taken:** None (read-only verification).

---

### Entry B-02: AI Brain Architecture & Tool Catalogue Audit
- **Date/Time:** 2026-11-16T21:18:00+05:30
- **What was inspected:** `lib/ai/brain/catalogue.ts`, `lib/ai/brain/tools.ts`, `lib/ai/brain/modules/*.ts`, `lib/ai/commandActions.ts`.
- **Findings:**
  - **Catalogue Structure:** `BRAIN_MODULES` lists 9 module files: `shared`, `sales`, `crm`, `inventory`, `finance`, `hr`, `projects`, `manufacturing`, `admin`.
  - **Tool Counts:** Exactly 27 read tools and 23 write tools registered.
  - **Catalogue Validation:** Strict compile-time/load-time verification: tools must belong to their action's module; duplicate names throw; refused actions in `AI_REFUSED_ACTIONS` throw.
  - **Permission Gate:** `toolSpecsFor(scope)` filters tools offered to the LLM based on user session role (`moduleRoles(m).includes(scope.role)`) and workspace module enablement (`requireWorkspaceModuleAccess`).
  - **Execution Gate:** `requireToolAccess(name, scope)` re-validates access at execution time directly from session context, preventing hallucinated or client-spoofed tool calls.
- **Action Taken:** Architecture verified as clean and complete; no refactoring needed.

---

### Entry B-03: Single-Action Execution Flow Investigation
- **Date/Time:** 2026-11-16T21:18:20+05:30
- **What was inspected:** `lib/ai/erpAssistant.ts`, `lib/ai/brain/planner.ts`, `lib/ai/brain/executor.ts`, `lib/ai/customerDraft.ts`, `lib/ai/quoteDraft.ts`.
- **Client Requirement:** Support reliable single-action execution (create customer, draft invoice, create quote, update CRM lead, create project, create task, draft PO) without building a redundant engine.
- **Findings:**
  1. **Existing Brain Infrastructure:** The Brain planner (`planRequest`) and executor (`confirmPlan`) are fully capable of handling 1-step actions. When the model proposes a single write tool call, `buildPlan` generates a proposal with `steps.length === 1`. Confirmation produces: `Done. All 1 step completed and verified:\n✓ 1. <summary> — done and verified.`
  2. **Divergent Legacy Routing in `erpAssistant.ts`:**
     - In `erpAssistant.ts:131`, if `intent === "quote_draft"` or `intent === "customer_draft"` and `!isMultiOperation(text)`, the flow is diverted to legacy regex draft builders (`prepareCustomerDraft` / `prepareQuoteDraft`) instead of the Brain.
     - However, invoices (`create_invoice`), CRM leads (`update_lead`, `create_lead`), projects (`create_project`), tasks (`create_task`), and purchase orders (`create_purchase_order`) have no legacy draft intent in `parseErpIntent`. Thus, `intent` is `null`, and they **already route directly to `intent = "brain"`**!
  3. **Verification of Single Actions in Brain:**
     - `create_customer`: Has `customerDuplicateCheck` precheck, verified via `exists(Customer)`.
     - `create_invoice`: Has `draftDocument` precheck (validates prices > 0, customer given, items given), verified as draft in `SalesInvoice`.
     - `create_quote`: Has `draftDocument` precheck, verified as draft in `SalesQuotation`.
     - `update_lead` / `update_lead_status`: Validates status in `LEAD_STATUSES`, verified via `leadUpdateApplied`.
     - `create_project`: Validates name length >= 2, allowed status, priority, progress (0-100), verified in `Project`.
     - `create_task`: Validates title, sets due date, audited in `CrmAuditLog`.
     - `create_purchase_order`: Validates supplier, lines, quantities > 0, verified as draft in `PurchaseOrder`.
- **Conclusion:** Single-action execution can safely and completely reuse the existing Brain planner and executor. No new single-action execution engine is necessary.

---

### Entry B-04: Multi-Step Execution Flow & Dependency Resolution Investigation
- **Date/Time:** 2026-11-16T21:18:40+05:30
- **What was inspected:** `lib/ai/brain/planner.ts:180-230`, `lib/ai/brain/executor.ts:25-36`, `lib/ai/commandActions.ts`.
- **Client Requirement:** Support multi-step execution (e.g. create customer → quote → sales order; low-stock read → PO draft; read sales → identify customer → CRM update; project read → task create).
- **Findings:**
  1. **Multi-Round Planning:** `planner.ts` runs up to 6 rounds (`MAX_ROUNDS = 6`). When a write tool is called in round $N$, it returns `{ proposedStep: N, ref: "{{step:N}}" }` to the model. In subsequent rounds, the model can supply `{{step:N}}` as arguments to dependent steps.
  2. **Step Resolution (`resolveRefs`):**
     - In `executor.ts:26-36`, `resolveRefs` replaces `{{step:N}}` with the `resultRef` produced by step $N$.
     - **Gap / Limitation Identified (MS-04):** `resolveRefs` currently checks only top-level string values of `args`. If a reference is nested inside an object or array, it is not resolved.
  3. **ID Field Precheck in Planner:**
     - In `planner.ts:24`, `ID_FIELDS` only contains `{ customerId: Customer, leadId: CrmLead, accountId: CrmAccount, supplierId: Customer }`.
     - If a dependent step passes `{{step:N}}` into an ID field, it recognizes the reference pattern and marks `usesEarlierStep = true`.
  4. **Dependent Step Preview (MS-02 / AB-04):**
     - When `usesEarlierStep` is true, standard `buildPreview` cannot run because the record ID does not yet exist in the DB.
     - For Sales tools (`create_invoice`, `create_quote`, `create_sales_order`), `describeDependent` was implemented to compute and render full line-item totals and refer to the upstream step by name (e.g., `"Sunrise Exports" from step 1`).
     - Other modules fall back to generic summary text (`<description> for <record> from step N`).
  5. **Failure & Rollback Behavior:**
     - If step $K$ fails, execution halts immediately (`failedAt = i`).
     - Steps $1 \dots K-1$ remain committed (no automatic rollback in Phase 1 ERP architecture).
     - Steps $K+1 \dots M$ are marked `"skipped"` and never executed.
     - The user receives an accurate, granular report: completed steps (✓), failed step (✗), skipped steps (–).
- **Conclusion:** The multi-step planning and execution flow is fundamentally sound. Key improvements needed are widening reference resolution where necessary, ensuring accurate dependent previews, and maintaining strict execution halting on failures.

---

### Entry B-05: Command Center & Module Assistants Integration Architecture
- **Date/Time:** 2026-11-16T21:18:55+05:30
- **What was inspected:** `app/api/ai/command/route.ts`, `app/api/*/ai-assistant/route.ts`, `docs/AI_BRAIN_STATUS.md` (AB-14).
- **Findings:**
  1. **Dual AI Paths in the System:**
     - **Brain Path:** Enabled when `process.env.AI_BRAIN_ENABLED === "true"` AND `resolveEntitlements(tenantId).featureFlags.ai_brain === true`. (Active on `default-tenant`).
     - **Legacy Module Assistants:** Routes like `app/api/finance/ai-assistant/route.ts`, `app/api/sales/ai-assistant/route.ts`, `app/api/inventory/ai-assistant/route.ts`, etc., use bespoke data-fetch functions and direct model prompts. When the Brain is off, or when queries contain file attachments, or for tenants without `ai_brain`, these legacy routes serve chat requests.
  2. **Command Center (`app/api/ai/command/route.ts`):**
     - Handles natural language commands across Navigation, Search, Explain Report, and Actions.
     - For Actions, it resolves params via `COMMAND_ACTIONS` and creates an `AiCommandProposal` with individual action types (e.g. `create_task`, `create_lead`), confirmed via `/api/ai/command/actions/[id]/confirm`.
     - When `ai_brain` is enabled, certain excluded actions return `{ action: "unknown" }` to allow the module assistant/Brain to handle them under confirmation.
  3. **Preservation Principle:** Existing module screens and routes must be preserved. We must not forcefully replace working routes or remove legacy fallback paths.

---

### Entry B-06: Known Issues Relevant to Current Work
- **Date/Time:** 2026-11-16T21:19:10+05:30
- **What was inspected:** `docs/AI_BRAIN_STATUS.md` section 8, `tests/ai/brain.test.ts`.
- **Findings:**
  - **AB-06 / ACC-08 (Prompt Drift):** `planner.ts:55` system prompt states: `If the request needs something no tool can do (deleting anything other than one lead, payments, posting, roles, inventory, HR…), say plainly that the assistant can't do that yet.` This erroneously claims the assistant cannot do inventory or HR, despite `create_goods_receipt` and `create_leave_request` existing in the catalogue.
  - **AB-04 (Dependent-Step Preview):** Multi-step plans with dependent references should have clean, descriptive previews across all supported write tools.
  - **AB-01 (Brain Test Suite Execution):** `tests/ai/brain.test.ts` connects to Mongoose in `beforeAll` (`mongodb://127.0.0.1:27183/aupulens_test_brain_...`). It requires the local disposable MongoDB instance on port 27183 to be running to execute tests.

---

## C. Implementation Log

### Change C-01: Batch 1 — Prompt Drift Correction & Project ID Scope
- **Date/Time:** 2026-11-16T21:34:00+05:30
- **Task/Issue:** Batch 1 (ACC-08 / AB-06 prompt drift & Project ID field validation).
- **Reason:** System prompt falsely listed "inventory, HR…" as unsupported operations, causing potential refusal of registered tools (`create_goods_receipt`, `create_leave_request`). In addition, `projectId` was missing from `ID_FIELDS`, preventing clean workspace validation and dependent-step reference detection for projects.
- **Exact Files Changed:** `lib/ai/brain/planner.ts`.
- **What Changed:**
  - Updated line 55 in `SYSTEM_PROMPT` to accurately list actual restricted operations: `(deleting anything other than one lead, payments, journal posting, user role changes, stock adjustments…)`, removing the false blanket exclusion of inventory and HR.
  - Added `import Project from "@/models/shared/Project"` and included `projectId: Project` in `ID_FIELDS`.
  - Added `findStepRef` in `buildPlan` to traverse and detect step references across all fields and nested arguments, ensuring `usesEarlierStep` is reliably flagged.
  - Added `a.projectName` to `refLabel` resolution for upstream project naming.
- **Why Existing Architecture Reused:** Directly updated `SYSTEM_PROMPT` and `ID_FIELDS` inside the existing `planner.ts` without introducing new abstractions.
- **Expected Behavior:** Model no longer declines valid inventory or HR tools; project IDs are validated against `Project.exists` and step references like `{{step:1}}` are recognized.
- **Potential Regression Risks:** None. Refused operations remain strictly enforced.

---

### Change C-02: Batch 2 — Recursive Reference Resolution & Dependent Previews
- **Date/Time:** 2026-11-16T21:36:00+05:30
- **Task/Issue:** Batch 2 (MS-04 recursive reference resolution & MS-02 / AB-04 dependent-step previews).
- **Reason:** Upstream step references (`{{step:N}}`) were previously only resolved if present at the top level of `args`. Nested objects or arrays (such as line items) did not have references substituted. In addition, CRM tasks/contacts and project updates lacked contextual dependent previews.
- **Exact Files Changed:**
  - `lib/ai/brain/executor.ts`
  - `lib/ai/brain/modules/crm.ts`
  - `lib/ai/brain/modules/projects.ts`
- **What Changed:**
  - `executor.ts`: Replaced flat `resolveRefs` with recursive implementation. Handles strings, arrays, and plain objects. Pure function (deep clone) that does not mutate input arguments. Replaces only exact matches against `STEP_REF = /^\{\{step:(\d+)\}\}$/`. Throws `CommandActionError` if a referenced step did not complete. Exported for direct testing.
  - `crm.ts`: Added `describeDependent` to `create_contact` (`"Create CRM contact ... at account <from step N>"`) and `create_task` (`"Create CRM task ... linked to <from step N>"`).
  - `projects.ts`: Added `describeDependent` to `update_project` (`"Update project <from step N> with proposed changes"`).
- **Why Existing Architecture Reused:** Extends the existing `describeDependent` pattern already used in `sales.ts` and `crm.ts` without altering the executor loop or action definitions.
- **Expected Behavior:** Multi-step plans with nested line-item references or CRM/Project dependencies resolve cleanly and render informative human-readable previews.
- **Potential Regression Risks:** None. Top-level resolution is fully preserved.

---

## D. Testing Log

### Test D-01: Mocked Suite Verification Attempt
- **Date/Time:** 2026-11-16T21:19:25+05:30
- **Command:** `$env:MONGODB_URI="mongodb://127.0.0.1:27183/aupulens_test_unit"; $env:AZURE_OPENAI_API_KEY="disabled-for-tests"; $env:AZURE_OPENAI_ENDPOINT="http://127.0.0.1:9"; npx vitest run tests/ai/brain.test.ts`
- **Result:** `tests/ai/brain.test.ts` connects to Mongoose in `beforeAll` (line 68) to initialize schemas and seed test organizations/users. Because port 27183 was stopped, connection threw `ECONNREFUSED 127.0.0.1:27183`.
- **Classification:** Gated DB suite. Requires starting the local disposable `mongod` on port 27183 when verification is executed in Stage D.
- **Safety Status:** Confirms `mongoSafety.ts` prevented any fallback connection to external or Atlas databases.

### Test D-02: Focused Brain Execution & Dependencies Suite
- **Date/Time:** 2026-11-16T21:38:20+05:30
- **Command:** `$env:MONGODB_URI="mongodb://127.0.0.1:27183/aupulens_test_unit"; npx vitest run tests/ai/brainExecutionAndDependencies.test.ts tests/ai/commandActions.test.ts tests/ai/erpIntent.test.ts tests/ai/financeAiRoute.test.ts`
- **Why Necessary:** Verify Batch 1 & Batch 2 changes: recursive reference resolution, ACC-08 prompt fix, ID_FIELDS projectId inclusion, describeDependent helpers, and safeguard against regressions in command actions, erp intent, and finance AI routes.
- **Test Classification:** Unit / Mocked Vitest suites (zero model costs, zero Atlas connections).
- **Result:** **318 / 318 passed (0 failures, 0 skipped)** across 4 test files:
  - `tests/ai/brainExecutionAndDependencies.test.ts`: 12/12 passed (resolves top-level, nested objects, nested arrays; immutability; ordinary strings ignored; missing step errors; prompt text verified; describeDependent outputs verified; permission safeguards verified).
  - `tests/ai/commandActions.test.ts`: 30/30 passed.
  - `tests/ai/erpIntent.test.ts`: 244/244 passed.
  - `tests/ai/financeAiRoute.test.ts`: 32/32 passed.
- **TypeScript Compilation:** `npx tsc --noEmit` exited with code 0 (zero errors).

---

## E. Decisions and Approvals

1. **Architecture Reuse (Decision E-01):**
   - **Proposal:** Use the existing Aupulens AI Brain (`lib/ai/brain/planner.ts` and `lib/ai/brain/executor.ts`) for both Single-Action and Multi-Step execution.
   - **Reason:** The Brain already implements multi-round planning, permissions check, grounding, atomic execution locking, post-write verification, and audit logging. Creating a separate single-action engine would violate the core architectural rule and introduce redundant logic.
   - **Status:** **APPROVED by User on 2026-11-16T21:32:35+05:30**.

2. **Preserve Legacy Module Fallbacks (Decision E-02):**
   - **Proposal:** Do not dismantle or alter legacy module assistants (`/api/*/ai-assistant`). The Brain should be used where enabled (`ai_brain` flag), preserving legacy routes for non-Brain tenants and attachment-driven interactions.
   - **Status:** **APPROVED by User on 2026-11-16T21:32:35+05:30**.

3. **Batch 1 Implementation Scope (Decision E-03):**
   - **Approval:** Correct ACC-08 prompt drift in `lib/ai/brain/planner.ts` without broadening permissions. Investigate and add `projectId` to `ID_FIELDS` preserving existing validation semantics.
   - **Status:** **APPROVED for immediate execution**.

4. **Batch 2 Implementation Scope (Decision E-04):**
   - **Approval:** Implement recursive reference resolution in `executor.ts` (safe deep clone, no unexpected mutation, exact regex match). Add `describeDependent` previews for CRM and Projects workflows.
   - **Status:** **APPROVED for execution following Batch 1**.

---

## F. Known Issues and Uncertainties

1. **Local Test Environment:** Running `tests/ai/brain.test.ts` requires launching the local disposable `mongod` instance on `127.0.0.1:27183` as established in Phase 1.
2. **Dependent Steps Across New Tools:** Need to verify that any multi-step sequence spanning newly updated Phase 1–3 routes (e.g. Sales Quotation → Sales Order, or Customer → Lead → Task) passes all required route parameters.

---

## G. Claude Handoff Checklist

- [x] Initial Git state documented (`akshit-dev` @ `520520a0`).
- [x] Stage A architectural understanding completed.
- [x] Mandatory documents read (`CLAUDE.md`, `PROJECT_STATUS.md`, `AI_BRAIN_STATUS.md`).
- [x] Tool catalogue and permissions audited (27 read, 23 write).
- [x] Worklog initialized and maintained (`docs/AI_BRAIN_GRAVITY_WORKLOG.md`).
- [x] Stage B minimal implementation plan reviewed and approved by user.
- [x] Controlled implementation executed (Batches 1 & 2):
  - [x] ACC-08 / AB-06 prompt drift corrected in `lib/ai/brain/planner.ts`.
  - [x] `projectId` added to `ID_FIELDS` and step references validated.
  - [x] MS-04 recursive reference resolution implemented in `lib/ai/brain/executor.ts`.
  - [x] MS-02 / AB-04 dependent-step previews added in `crm.ts` and `projects.ts`.
- [x] Focused verification completed (318 / 318 passed across 4 test suites; `tsc --noEmit` clean).
- [x] Status documents updated (`AI_BRAIN_STATUS.md`, `PROJECT_STATUS.md`, `CLAUDE.md`).
- [x] Focused verification completed for single-action routing discrepancy, reference resolution safeguards, and AB-04 dependent previews.

---

## H. Post-Implementation Verification & Routing Audit

### H-01: Single-Action Routing Discrepancy Verification
- **Date/Time:** 2026-11-16T22:17:00+05:30
- **Routing Analysis (`lib/ai/erpAssistant.ts` & `lib/ai/erpIntent.ts`):**
  1. **Invoice Creation:** `parseErpIntent` returns `null`. `tryErpAssistant:132` sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan` directly.
  2. **CRM Lead Creation:** `parseErpIntent` returns `null`. `tryErpAssistant:132` sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan` directly.
  3. **Project Creation:** `parseErpIntent` returns `null`. `tryErpAssistant:132` sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan` directly.
  4. **Task Creation:** `parseErpIntent` returns `null`. `tryErpAssistant:132` sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan` directly.
  5. **Purchase Order Creation:** `parseErpIntent` returns `null`. `tryErpAssistant:132` sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan` directly.
  6. **Customer Creation & Quote Creation:**
     - **In `brainOnly: true` modules (CRM, Finance, HR, Inventory, Manufacturing):** `tryErpAssistant:129` resets `intent = null`, and line 132 sets `intent = "brain"`. Reaches `planRequest` and `confirmPlan`.
     - **In Sales (`/api/sales/ai-assistant`), Admin (`/api/admin/ai-assistant`), Projects (`/api/projects/ai-assistant`):**
       - When `isMultiOperation(text)` is `true`, line 131 sets `intent = "brain"` (reaches `planRequest` and `confirmPlan`).
       - When `isMultiOperation(text)` is `false`, line 131 does NOT trigger; routes to legacy deterministic draft handlers (`customerDraft.ts` / `quoteDraft.ts`) executing via `prepareCustomerDraft` / `prepareQuoteDraft` and confirmed via `confirmCustomerDraft` / `confirmQuoteDraft`.
- **Why Legacy Behavior Exists:**
  - Designed in Phase 3b-2 (`5f61b78e`, `AI_BRAIN_HANDOFF.md`) to provide zero-cost, instant deterministic drafting without external LLM token expenditure for basic single-entity inputs, while preserving backward compatibility for non-Brain tenants (`ai_brain: false`).
- **Proposed Minimal Safe Correction (Not applied, pending owner review):**
  - If the client/owner requires that even single Customer and Quote requests in the Sales/Admin chat route to the Brain when enabled:
    In `lib/ai/erpAssistant.ts:131`, change:
    `if ((intent === "quote_draft" || intent === "customer_draft") && brainSwitch && isMultiOperation(input.text) && (await isBrainEnabled(input.tenantId))) intent = "brain";`
    to:
    `if ((intent === "quote_draft" || intent === "customer_draft") && brainSwitch && (await isBrainEnabled(input.tenantId))) intent = "brain";`
  - This ensures non-Brain tenants remain on legacy paths, while Brain-enabled tenants use `planRequest` / `confirmPlan` across all 7 actions.

### H-02: Reference Resolution Safeguards Verification
1. **Top-Level References:** Verified intact via `resolveRefs` tests (`tests/ai/brainExecutionAndDependencies.test.ts:6-13`).
2. **Nested Objects & Arrays:** Verified resolving correctly across nested structures and line-item arrays (lines 26-66).
3. **Multiple Dependent Steps:** Verified resolving multiple steps in one step payload (lines 15-24).
4. **Missing References Gate:** `resolveRefs` throws `CommandActionError("it depends on step N, which did not complete")` before `def.execute` or `tool.precheck` run, preventing ungrounded writes from reaching any database tool.
5. **Failed Dependencies Handling:** `confirmPlan` sets `failedAt = i` on first failure; all subsequent steps are marked `"skipped"` and never executed (`executor.ts:75`).
6. **Immutability:** `resolveRefs` returns fresh deep clones without mutating original plan arguments (`args.lines[0].productId` remains unchanged).

### H-03: Dependent Previews & AB-04 Remaining Scope
- **CRM Previews:** `create_contact` and `create_task` render accurate contextual upstream descriptions (`"Jane Doe" at account "Acme Corp" from step 1`, `linked to "Acme Corp" from step 1 due in 5 day(s)`) using `refLabel`. No values are fabricated.
- **Projects Previews:** `update_project` renders `Update project "Website Redesign" from step 1 with proposed changes.`.
- **Remaining Open in AB-04:**
  1. Other modules (Inventory `create_goods_receipt`, HR `create_leave_request`, Manufacturing `create_manufacturing_order`, Finance `create_purchase_order`) do not yet have specialized `describeDependent` helpers and fall back to generic summary text.
  2. MS-03: At execution time in `executor.ts`, steps re-run `tool.precheck`, but do not present an intermediate interactive re-preview to the user before running `def.execute`.

### H-04: Readiness for Claude Review
- Batches 1 & 2 are complete, typecheck-clean (`npx tsc --noEmit` 0 errors), unit-verified (318/318 tests passed), and strictly aligned with project boundaries and database safety rules.

---

## I. Minimal Single-Action Routing Correction (Approved & Implemented)

### I-01: Decision and Implementation Details
- **Date/Time:** 2026-11-16T22:28:00+05:30
- **Approval:** User approved the minimal single-action routing correction in `lib/ai/erpAssistant.ts:131`.
- **Change Made:**
  ```typescript
  // Removed isMultiOperation(input.text) condition while preserving brainSwitch and isBrainEnabled checks:
  if ((intent === "quote_draft" || intent === "customer_draft") && brainSwitch && (await isBrainEnabled(input.tenantId))) intent = "brain";
  ```
- **Architectural Impact:**
  - **Brain-Enabled Tenants (`ai_brain: true`):** Single Customer and Quote creation now route through the Brain planner (`planRequest`) and executor (`confirmPlan`), unifying all 7 single actions (Customer, Quote, Invoice, CRM Lead, Project, Task, Purchase Order).
  - **Non-Brain Tenants (`ai_brain: false` or `AI_BRAIN_ENABLED !== "true"`):** Retain existing deterministic legacy handlers (`customerDraft.ts`, `quoteDraft.ts`) with zero disruption.
  - **Multi-Step Workflows:** Retain complete multi-round planning and dependency resolution.
  - **Zero New Architecture:** No parallel execution engine was created; reuses existing Brain tools, prechecks, verification, and audit logging.

### I-02: Targeted Verification Suite (`tests/ai/brainRoutingSingleAction.test.ts`)
- **Date/Time:** 2026-11-16T22:30:00+05:30
- **Command:** `$env:MONGODB_URI="mongodb://127.0.0.1:27183/aupulens_test_unit"; npx vitest run tests/ai/brainRoutingSingleAction.test.ts`
- **Results:** **8 / 8 passed (0 failures, 0 skipped) in 22ms**:
  1. `routes single Customer creation to the Brain when Brain is enabled` (✓ PASSED)
  2. `routes single Quote creation to the Brain when Brain is enabled` (✓ PASSED)
  3. `routes Customer creation to legacy handler when AI_BRAIN_ENABLED switch is false` (✓ PASSED)
  4. `routes Quote creation to legacy handler when tenant feature flag is false` (✓ PASSED)
  5. `routes multi-step Customer and Quote workflows to the Brain` (✓ PASSED)
  6. `handles plan_confirm through confirmPlan when Brain plan is confirmed` (✓ PASSED)
  7. `enforces role permissions and fails closed when role lacks module access` (✓ PASSED)
  8. `enforces tenant isolation by always using authenticated session tenantId` (✓ PASSED)
- **Combined Targeted Runs:**
  `npx vitest run tests/ai/brainRoutingSingleAction.test.ts tests/ai/brainExecutionAndDependencies.test.ts`
  **Result:** 2 test suites passed, 20 / 20 tests passed in 2.60s.
- **TypeScript Compilation:** `npx tsc --noEmit` exited with code 0 (zero errors).

---

## J. Multi-Task Execution Improvement Program — Strategy & Architecture Review

### J-01: Program Context & Objectives
- **Date/Time:** 2026-11-16T22:45:00+05:30
- **Scope:** Evolve the existing AI Brain into a dependable, production-grade multi-task ERP workflow engine across all modules, preserving sequential execution, security, permissions, and database integrity without speculative rewrites or parallel engines.

### J-02: Existing ERP Schema & Architectural Facts Verified
1. **Customer-to-Project Relationship:**
   - Schema `models/shared/Project.ts` holds `tenantId, name, description, status, priority, progress, ownerId, members, startDate, dueDate, createdBy`.
   - **Crucial Finding:** `Project` has NO `customerId` or `clientId` field. Cross-module references must be captured through project naming/description (e.g. `"Acme Enterprises - ERP Onboarding"`) without forcing schema migrations or breaking existing queries.
2. **Project-Linked Tasks vs CRM Tasks:**
   - `models/crm/Task.ts` (`CrmTask`) links to `linked_lead_id`, `linked_account_id`, `linked_opportunity_id`, `linked_case_id`. It has NO link to projects.
   - `models/admin/Task.ts` (`Task`) contains `project?: mongoose.Types.ObjectId` (ref: "Project") and `assignee?: mongoose.Types.ObjectId` (ref: "User").
   - Currently, the Brain only has `create_task` registered in `crm.ts`. A dedicated `create_project_task` tool in `projects.ts` mapped to `models/admin/Task.ts` is the optimal, schema-accurate way to support project-linked task assignment.
3. **Supplier and Purchase-Order Dependencies:**
   - In `models/finance/PurchaseOrder.ts`, `partnerId` stores suppliers as `Customer` documents (`ref: "Customer"`, Odoo res.partner pattern).
   - In `planner.ts:24`, `ID_FIELDS` already maps `supplierId: Customer`.
   - `create_purchase_order` requires a supplier and line items with quantities. When a user requests a quote and purchase order in one prompt, the PO cannot assume the customer is the vendor; the planner must require supplier identification before drafting.
4. **Sequential Execution Model vs Separate DAG Engine:**
   - **Evaluated & Rejected:** Introducing a standalone DAG execution engine or topological scheduler. It adds heavy runtime complexity, state serialization overhead, and race conditions.
   - **Chosen Optimal Design:** Retain the linear sequential execution loop in `executor.ts`, enriched with step-level dependency metadata (`dependsOn: number[]`) derived at plan time from `{{step:N}}` references. If an upstream prerequisite fails, dependent steps are cleanly skipped with explicit attribution.
5. **Rich Output Propagation vs Primary ID References:**
   - **Evaluated & Rejected:** Arbitrary object bubbling or unrestricted JSONPath resolution.
   - **Chosen Optimal Design:** Extend `resolveRefs` backward-compatibly to support `{{step:N.field}}` using a strict per-action property allowlist (e.g. `quoteNumber`, `invoiceNumber`, `name`), while `{{step:N}}` continues returning the primary record ID (`resultRef`).
6. **Stale Lock Recovery Policy:**
   - **Evaluated & Rejected:** Automatic timeout-based retries. A timeout alone must NEVER trigger blind retry, as network drops after database commits could create duplicate financial records.
   - **Chosen Optimal Design:** Ownership tracking (`runId`, timestamps) with administrative/query-time reconciliation. If a plan was interrupted, verify whether records were persisted before reporting state or allowing manual resumption.

### J-03: Revised Batch Plan (Incrementally Gated)
- **Batch 3:** Advanced Dependency Metadata & Safe Property-Aware Reference Resolution (`{{step:N.property}}`).
- **Batch 4:** Universal `describeDependent` Previews across missing modules (Finance, Inventory, HR, Mfg) & Project Task Support.
- **Batch 5:** Resilient Execution State Tracking, Heartbeat & Stale Lock Reconciliation.
- **Batch 6:** Pre-Execution Business-Rule Re-validation & Attribute-Level Verification Hardening.
- **Batch 7:** Cross-Module Multi-Task Integration Testing & Regression Suite.

### J-04: Batch 3 Detailed Design & Guardrails (Awaiting Approval)
- **Objective:** Enable property extraction (e.g. `{{step:1.quoteNumber}}` alongside `{{step:1}}`) with server-side allowlists, validate references during planning, and enrich steps with `dependsOn` metadata without introducing a parallel DAG engine.
- **Exact File Changes Planned:**
  1. `lib/ai/brain/tools.ts`: Add `exportedProperties?: readonly string[]` to `WriteTool` interface.
  2. `lib/ai/brain/catalogue.ts` & module files: Define explicit allowlists on write tools (`create_customer: ["id", "name", "email", "phone", "gstin", "is_company"]`, `create_quote: ["id", "quoteNumber", "totalAmount", "status", "customerId"]`, etc.).
  3. `lib/ai/brain/planner.ts`: Update `STEP_REF = /^\{\{step:(\d+)(?:\.([a-zA-Z0-9_]+))?\}\}$/`; compute `dependsOn: number[]`; validate property names against upstream tool allowlists at plan time.
  4. `lib/ai/brain/executor.ts`: Update `resolveRefs(value, results)` to resolve properties from allowlisted execution results; fail closed with `CommandActionError` if property was not produced or step did not complete.
- **Backward Compatibility:**
  - Existing `{{step:N}}` references continue returning the primary record ID string (`resultRef`).
  - `resolveRefs` accepts both `string[]` and `StepResult[]`, preserving existing tests and callers without modification.
- **Security & Data Isolation:**
  - LLM cannot specify arbitrary internal Mongoose paths or bypass allowlists.
  - Sensitive internal hashes, tokens, and system fields are excluded.
- **Testing Scope:**
  - Unit tests in `tests/ai/brainExecutionAndDependencies.test.ts` or `tests/ai/brainDependencyResolution.test.ts` covering plain IDs, properties, invalid properties, missing properties, failed prerequisites, and input immutability.---

## K. BATCH 3 IMPLEMENTATION & VERIFICATION (2026-11-16)

### K-01: Summary of Implementation
- **Batch 3 Objective:** Implement dependency metadata and safe property-aware reference resolution (`{{step:N.property}}`) while preserving complete backward compatibility with existing `{{step:N}}` references and sequential execution.
- **Completed Components:**
  1. **Tool Definition Extensions (`lib/ai/brain/tools.ts`):**
     - Added `exportedProperties?: readonly string[];` to `WriteTool` interface.
     - Updated `REF_NOTE` to document `{{step:N.propertyName}}`.
  2. **Server-Side Property Allowlists:**
     - Sales (`lib/ai/brain/modules/sales.ts`):
       - `create_customer`: `["id", "name", "email", "phone", "gstin", "is_company"]`
       - `create_invoice`: `["id", "invoiceNumber", "totalAmount", "status", "customerId"]`
       - `create_sales_order`: `["id", "orderNumber", "totalAmount", "status", "customerId"]`
       - `create_quote`: `["id", "quoteNumber", "totalAmount", "status", "customerId"]`
     - CRM (`lib/ai/brain/modules/crm.ts`):
       - `create_lead`: `["id", "lead_name", "company_name", "email", "phone", "status"]`
       - `create_opportunity`: `["id", "deal_name", "amount", "stage", "leadId"]`
       - `create_account`: `["id", "company_name", "type", "industry"]`
       - `create_contact`: `["id", "first_name", "last_name", "email", "mobile"]`
       - `create_task`: `["id", "title", "status", "category", "due_date"]`
     - Projects (`lib/ai/brain/modules/projects.ts`):
       - `create_project`: `["id", "name", "status", "priority", "ownerId"]`
     - Finance (`lib/ai/brain/modules/finance.ts`):
       - `create_purchase_order`: `["id", "name", "status", "partnerId", "totalAmount"]`
  3. **Planner Reference Validation & `dependsOn` Metadata (`lib/ai/brain/planner.ts`):**
     - Extended `STEP_REF` regex: `/^\{\{step:(\d+)(?:\.([a-zA-Z0-9_]+))?\}\}$/`.
     - Added recursive reference scanner collecting all referenced steps across nested arguments and arrays.
     - Added bounds check: `stepIdx < 1 || stepIdx > i` (rejects forward references and self-references).
     - Added property validation: if `ref[2]` is provided, verifies `targetTool.exportedProperties?.includes(ref[2])`. If unexported, safely rejects proposal with clear user explanation without executing.
     - Computed and attached `step.dependsOn = Array.from(new Set(...)).sort(...)` to each proposal step.
  4. **Executor Safe Property Extraction & Prerequisite Enforcement (`lib/ai/brain/executor.ts`):**
     - Defined `export type StepExecutionResult = string | { id: string; properties?: Record<string, unknown> }`.
     - Implemented `extractExportedProperties`: safely extracts only allowlisted attributes from execution results, Mongoose documents, and resolved parameters. Stringifies ObjectIds and converts Dates to ISO strings. Sensitive internal fields, passwords, hashes, and Mongoose metadata (`__v`) are never exposed.
     - Updated `resolveRefs`:
       - 100% backward compatible: string entries in `results` continue resolving `{{step:N}}` and `{{step:N.id}}`.
       - Property references (`{{step:N.property}}`) extract allowlisted values from rich execution records.
       - Rejects property access on plain string results or missing properties with clear `CommandActionError`.
       - Returns a pure deep copy; original plan arguments remain strictly immutable.
     - Prerequisite check in `confirmPlan`:
       - If any step in `step.dependsOn` failed or is not done, marks dependent step `status: "skipped"` with `error: "prerequisite step N did not complete"`.
       - Reports skipped dependent steps with explicit prerequisite failure notes.

### K-02: Test Evidence & Verification
- **Test Suite:** `tests/ai/brainExecutionAndDependencies.test.ts` (21 tests, all passing):
  - Legacy `{{step:N}}` reference resolution with string arrays (backward compatibility).
  - Property extraction (`{{step:1.name}}`, `{{step:1.email}}`, `{{step:2.quoteNumber}}`, `{{step:2.totalAmount}}`).
  - Rejection of property access on legacy string results.
  - Rejection of unexported / missing properties.
  - Safe handling of ordinary strings, numbers, dates, null, booleans (no accidental substring resolution).
  - `extractExportedProperties` allowlist filtering and sensitive field exclusion.
  - Verification of server-side tool allowlists across Sales, CRM, Projects, and Finance.
  - `confirmPlan` prerequisite failure skipping with explicit error attribution (`prerequisite step 1 did not complete`).
  - `confirmPlan` multi-step execution with rich property passing (`Apex Ltd` name and email passed to invoice).
  - Immutability of proposal arguments and locked parameters.
  - `buildPlan` planning-time validation: forward reference rejection, unexported property rejection, and `dependsOn` metadata computation.
- **Single-Action Routing Test Suite:** `tests/ai/brainRoutingSingleAction.test.ts` (8 tests, all passing).
- **Total Focused Tests Passing:** 29 / 29 tests passing in 2.24s.
- **TypeScript Compilation (`npx tsc --noEmit`):** 0 errors.
- **Database Safety:** Zero mutations on MongoDB Atlas; all tests run with local mocked databases.

### K-03: Targeted Code Review & Property Provenance Hardening
- **Code Review Finding:** In `executor.ts:getDocProperty`, a fallback to resolved proposal `args` was present if a field wasn't found in `outcome.result`. While harmless in tests, this breached the strict requirement that exported properties must originate solely from verified execution results, and never from unverified input parameters.
- **Remediation Applied:**
  1. Removed `args` parameter completely from `getDocProperty` and `extractExportedProperties`.
  2. Properties are now strictly extracted only from `outcome.result` (the persisted Mongoose document/record returned by the write action).
  3. If an action's execution output lacks a field, it is omitted from `properties`, causing downstream access to fail safely with `CommandActionError("property '...' was not produced by step N")` rather than assuming input parameters.
  4. Added regression test verifying that partial/missing execution results omit unproduced fields even if input args contained them.
  5. Verified: 29/29 tests pass; `tsc --noEmit` clean.

---

## SECTION L: BATCH 4 IMPLEMENTATION — UNIVERSAL DEPENDENT PREVIEWS & PROJECT TASK SUPPORT

**Date:** 2026-11-16
**Status:** Completed & Verified

### L-01: Objective A — Universal Dependent Previews
Extended `describeDependent` to the remaining write tools across Finance, Inventory, HR, and Manufacturing:
1. **Finance (`lib/ai/brain/modules/finance.ts`): `create_purchase_order`**
   - Implemented `describeDependent(args, refLabel)` formatting clear upstream supplier reference (via `refLabel(args.supplierId)`), line items, quantities, and prices.
   - Clarifies draft state: `Saved as a draft; nothing is sent to the supplier or received.`
2. **Inventory (`lib/ai/brain/modules/inventory.ts`): `create_goods_receipt`**
   - Declared `exportedProperties: ["id", "purchaseOrder", "status", "qcStatus"]`.
   - Implemented `describeDependent(args, refLabel)` resolving upstream purchase order reference (via `refLabel(args.purchaseOrderId) ?? refLabel(args.purchaseOrder)`).
   - Accurately details received item scope (`all remaining items` or itemized lines).
   - Explicitly clarifies: `Saved as "Goods received — QC pending"; stock and PO received quantities change only after human QC and GRN approval on the Receipts screen.`
3. **HR (`lib/ai/brain/modules/hr.ts`): `create_leave_request`**
   - Declared `exportedProperties: ["id", "employeeId", "leaveType", "status", "totalDays"]`.
   - Implemented `describeDependent(args, refLabel)` formatting employee upstream reference, leave type, start/end dates, and reason.
   - States clearly: `Balance and eligibility are checked when the step runs; leave is deducted only upon manager approval.`
4. **Manufacturing (`lib/ai/brain/modules/manufacturing.ts`): `create_production_order`**
   - Declared `exportedProperties: ["id", "name", "productionStatus", "status", "productId"]`.
   - Implemented `describeDependent(args, refLabel)` formatting finished product reference, quantity, associated project reference, and scheduled date.
   - States clearly: `BOM requirements and components are resolved when the step runs.`

### L-02: Objective B — Project-Linked Task Creation
1. **Model & Architecture:**
   - Tasks linked to projects strictly utilize `models/admin/Task.ts` (`Task` mongoose model with `project: { type: ObjectId, ref: "Project" }`).
   - CRM tasks (`models/crm/Task.ts`) remain completely untouched and separate.
   - Zero database schema migrations or additions to `Project` or `Task` models.
2. **Action Implementation (`lib/ai/commandActions.ts`):**
   - Implemented `resolveProjectForTask(params, tenantId)`: resolves target project by ObjectId or exact/partial name with strict `tenantId` scope isolation. Rejects cross-tenant access with `CommandActionError`.
   - Implemented `projectTaskPlan(params, tenantId)`: validates task title (1–200 characters), resolves project, validates priority/status/dueDate, resolves optional assignee via `resolveProjectUser`, and constructs verified preview and summary.
   - Registered `create_project_task` under `COMMAND_ACTIONS`:
     - `module: "projects"` (satisfying catalogue registry constraints).
     - `destructive: false`, `brainOnly: true`.
     - `buildPreview`: read-only preview generation.
     - `execute`: enforces `assertProjectWriteAllowed(tenantId, userId)`, creates task via route adapter with tenant isolation, logs action to `CrmAuditLog`, and returns `{ resultRef, result }`.
3. **Module Tool Registration (`lib/ai/brain/modules/projects.ts`):**
   - Added `create_project_task` under `projects.write`.
   - Declared `exportedProperties: ["id", "title", "status", "priority", "projectId", "dueDate", "assigneeId"]`.
   - Implemented `describeDependent`: displays task title, linked upstream project reference, assignee, priority, and due date.
   - Implemented `precheck`: asserts project permissions, validates title length, requires project reference/name.
   - Implemented `verify`: checks task exists in `AdminTask` for authenticated tenant and verifies `task.project === args.projectId`.
   - Declared tool spec with clear parameters and types.
4. **Property Extraction Hardening (`lib/ai/brain/executor.ts`):**
   - Added explicit mappings in `getDocProperty` for `projectId`, `assigneeId`, `productId`, `purchaseOrder`, and `employeeId` from verified execution results.

### L-03: Verification Evidence
- **Total Brain Tests:** 41 tests passing across `tests/ai/brainExecutionAndDependencies.test.ts` (33 tests) and `tests/ai/brainRoutingSingleAction.test.ts` (8 tests) in 2.04s.
- **Specific Batch 4 Coverage:**
  - Finance PO dependent preview formatting.
  - Inventory GRN dependent preview formatting.
  - HR leave request dependent preview formatting.
  - Manufacturing production order dependent preview formatting.
  - Tool catalogue and action registration checks.
  - Precheck input validation and project permission checks.
  - Strict tenant isolation and cross-tenant rejection.
  - AdminTask property extraction (`projectId`, `assigneeId`, `title`, `priority`, `status`, `dueDate`).
  - Post-execution verification confirming task existence and project association.
  - Full end-to-end multi-step workflow (`create_project` -> `create_project_task` with `{{step:1.id}}`) planning, reference resolution, and execution.
- **TypeScript Check (`npx tsc --noEmit`):** 0 errors.
- **Atlas Safety:** Zero production/Atlas DB mutations.

---

## SECTION M: BATCH 5 IMPLEMENTATION — RESILIENT EXECUTION STATE TRACKING & STALE LOCK RECONCILIATION

**Date:** 2026-11-17
**Status:** Completed & Verified

### M-01: Objective & Architecture
Batch 5 hardens the AI Brain executor (`lib/ai/brain/executor.ts`) against mid-workflow crashes, server restarts, and stale locks without introducing external dependencies, new background engines, or database schema migrations:
1. **Execution Ownership Tracking:**
   - Stored inside existing Mongoose `params` (`Schema.Types.Mixed`) on `AiCommandProposal`.
   - Tracks `params.execution`: `{ runId, startedAt, heartbeatAt, currentStep, status: "running" | "completed" | "failed" | "skipped" | "interrupted", reconciledAt? }`.
   - Preserves `params.executing: true` during execution for full backward compatibility with existing atomic locking and queries.
2. **Step Lifecycle & Incremental Progress Persistence:**
   - Extended `Step` type with statuses `"running" | "interrupted"` and timestamps `startedAt`, `completedAt`.
   - Step progress (`params.steps`, `params.results`, `currentStep`, `heartbeatAt`) is immediately persisted to MongoDB via `updateOne` after each successfully verified step.
   - If execution is cut short by a process restart, completed steps are permanently preserved in the proposal and never rerun.
3. **Heartbeat Mechanism & Stale Detection:**
   - `heartbeatAt` updated before each step execution and immediately following step completion.
   - Defined `STALE_LOCK_TIMEOUT_MS = 2 * 60 * 1000` (2 minutes).
   - `confirmPlan` evaluates concurrent confirmation requests:
     - Fresh heartbeat (`<= 2 min`): rejects concurrent re-execution with `ErpToolError("BUSINESS_RULE", "This plan is already being run.")`.
     - Stale heartbeat (`> 2 min`): identifies stale interrupted lock and invokes `reconcileStaleProposal`.
4. **Stale Lock Reconciliation (`reconcileStaleProposal` & `reconcileProposalById`):**
   - **No Blind Writes:** A timeout never authorizes blind re-execution.
   - Re-checks all previously completed steps with `tool.verify(step.resultRef, step.args, tenantId)`.
   - If an in-flight step (`running` or `pending`) recorded a `resultRef`, verifies if the write actually completed in the database.
   - Unverified in-flight steps are honestly marked `status: "interrupted"`, `isUncertain: true`.
   - All subsequent unexecuted steps are marked `status: "skipped"` with explicit prerequisite failure notes.
   - Transitions proposal to `status: A.EXECUTED`, releases `params.executing: false`, updates `params.execution.status: "interrupted" | "completed"`, and outputs an explicit summary (`✓`, `?`, `✗`, `–`) with clear instructions for manual inspection.
   - `reconcileProposalById` enforces strict tenant isolation (`tenantId: scope.tenantId`).

### M-02: Verification Evidence
- **Total Brain Tests:** 48 tests passing across `tests/ai/brainExecutionAndDependencies.test.ts` (40 tests) and `tests/ai/brainRoutingSingleAction.test.ts` (8 tests) in 2.04s.
- **Specific Batch 5 Coverage:**
  1. Incremental progress and heartbeat persistence after each successful step.
  2. Active lock enforcement: concurrent confirmation rejected while heartbeat is fresh.
  3. Stale lock detection: automatic reconciliation when heartbeat exceeds `STALE_LOCK_TIMEOUT_MS`.
  4. Crash recovery: verifies completed database writes, marks in-flight uncertain steps as interrupted, skips downstream steps, and releases atomic lock.
  5. Failed database verification: unverified steps marked interrupted with `isUncertain: true`.
  6. Multi-tenant isolation: `reconcileProposalById` rejects cross-tenant proposal access.
- **TypeScript Check (`npx tsc --noEmit`):** 0 errors.
- **Database Safety:** Zero production/Atlas mutations.

### M-03: Batch 5 Final Safety Review Findings & Recommendations
1. **Heartbeat Safety & In-Flight Operations:**
   - Command action writes run in-process (50ms–1,500ms typical; max platform timeout 15s–60s). Under normal operations, single steps do not exceed 2 minutes.
   - During `await def.execute()`, no intermediate heartbeats are currently emitted. If an operation stalls > 2 min, a subsequent request would classify it as stale.
   - Recommended Minimal Solution: Add an in-flight periodic timer (`setInterval(..., 20s)`) in `confirmPlan` that renews `heartbeatAt` while awaiting asynchronous writes, clearing it in a `finally` block.
2. **Atomic Reconciliation Ownership & RunId Fencing:**
   - Current Gap Identified: `reconcileStaleProposal` lacks an atomic `findOneAndUpdate` claim prior to step inspection, allowing two concurrent requests to race. Furthermore, `confirmPlan` step and completion updates filter only by `{ _id: locked._id }`, which could allow a slow worker to overwrite reconciled state.
   - Recommended Minimal Solution:
     - `reconcileStaleProposal` executes an atomic `findOneAndUpdate` with `status: A.PROPOSED`, `executing: true`, stale heartbeat filter, assigning a new `reconciliationRunId`.
     - All `confirmPlan` step and completion updates include `"params.execution.runId": runId` in their filter. If `matchedCount === 0`, the lagging execution immediately halts.
3. **Proposal Status Semantics:**
   - `AiCommandProposal.status` enum strictly allows `["proposed", "confirmed", "executed", "rejected", "expired"]`.
   - `status: A.EXECUTED` serves as the proposal lifecycle terminal state (meaning execution has closed and the proposal can never be re-opened).
   - Business outcome is explicitly preserved in `params.outcome` (`"completed" | "partial" | "failed" | "interrupted"`), `params.execution.status`, and individual `step.status`.
   - To prevent any external dashboard from misclassifying interrupted proposals, the top-level `summary` is prefixed with `"[INTERRUPTED] "` upon reconciliation.

### M-04: Batch 5 Safety Hardening Implementation & Test Evidence
**Date:** 2026-11-17
**Status:** Implemented & Verified (52/52 Tests Passing)

1. **RunId Fencing & Periodic Heartbeat Renewal Implemented:**
   - In `lib/ai/brain/executor.ts:confirmPlan`:
     - Emits in-process heartbeat renewal every 20 seconds (`setInterval(..., 20_000)`), guarded against overlapping updates and cleared unconditionally in `finally`.
     - Fenced every execution write (step start, progress persistence, step failure, and final execution state) with `{ _id: locked._id, "params.execution.runId": runId }`.
     - If an update matches 0 documents (indicating runId was rotated by reconciliation or another process), the slow execution immediately halts without overwriting newer state.
2. **Atomic Stale Reconciliation Ownership Implemented:**
   - In `lib/ai/brain/executor.ts:reconcileStaleProposal`:
     - Atomically claims the proposal using `findOneAndUpdate` filtering by `_id`, `tenantId`, `status: A.PROPOSED`, `executing: true`, and stale heartbeat/updatedAt.
     - Rotates `params.execution.runId` to a fresh `reconciliationRunId`, permanently fencing out any lagging original execution worker.
     - If the atomic claim returns `null` (another caller acquired ownership or the active worker renewed its heartbeat), reconciliation halts with `ErpToolError("BUSINESS_RULE", "This plan is already being run or reconciled.")`.
     - Persists reconciled outcome using filter `{ _id: claimed._id, "params.execution.runId": reconciliationRunId }`.
     - Proposal `summary` is explicitly prefixed with `"[INTERRUPTED] "` or `"[PARTIAL] "` upon reconciliation.
3. **Verification Evidence (52 / 52 Tests Passing):**
   - Added 4 dedicated tests in `tests/ai/brainExecutionAndDependencies.test.ts`:
     1. Proves slow execution cannot overwrite proposal after runId has been rotated (runId fencing halts lagging runner).
     2. Proves only one concurrent stale reconciler can acquire ownership via `findOneAndUpdate`.
     3. Proves fresh active heartbeat still prevents reconciliation.
     4. Proves in-process heartbeat timer is cleaned up after both success and failure in `finally`.
   - Total Brain tests passing: 52 / 52 tests (44 in `brainExecutionAndDependencies.test.ts`, 8 in `brainRoutingSingleAction.test.ts`) in 2.11s.
   - `npx tsc --noEmit`: 0 errors.
   - Database Safety: Zero production/Atlas mutations.

---

## N. Batch 6: Pre-Execution Business-Rule Verification & Attribute-Level Verification

### N-01: Architectural Enhancements & Module Implementation
**Date:** 2026-11-17  
**Scope:** Universal reference and tenant validation immediately before execution, strict business rule verification in `precheck`, and attribute-level post-execution verification across all write tools.

1. **Reference & Step Ref Discrimination (`lib/ai/brain/tools.ts`):**
   - Added `isStepRef(v: unknown): boolean` helper checking `STEP_REF` pattern. Allows planning-time acceptance of unresolved template strings while enforcing strict MongoDB ObjectId and database existence checks immediately before write execution once references are resolved.

2. **Sales Module (`lib/ai/brain/modules/sales.ts`):**
   - **Pre-execution customer validation in `draftDocument.precheck`:** Validates `customerId` existence and tenant isolation against `Customer.exists({ _id, tenantId })` prior to creating invoices, sales orders, or quotes.
   - **Customer email/phone format validation:** Integrated `isValidEmail` and `isValidPhone` from `@/lib/sales/customerValidation` into `customerDuplicateCheck` (`create_customer.precheck`) on fully resolved arguments.
   - **Attribute-level verification:**
     - `create_customer.verify`: Compares persisted `name` and `email` against input arguments.
     - `create_invoice.verify`: Validates `status === "draft"`, checks `customerId` association, and verifies line item count.
     - `create_sales_order.verify`: Validates `salesOrderStatus === "draft"` and checks `customerId`.
     - `update_customer.verify`: Verifies patched `email` and `phone` attributes in `contact_details`.

3. **Finance Module (`lib/ai/brain/modules/finance.ts`):**
   - **Supplier validation in `create_purchase_order.precheck`:** Validates supplier exists in tenant (`Customer.findOne({ _id: args.supplierId, tenantId })`) and is active (`isActive !== false`).
   - **Journal entry account tenant ownership & active status:** Validates every journal line referencing an account (`accountId` or 24-character ObjectId `account`) against `Account.findOne({ _id, tenantId })`. Rejects missing, cross-tenant, or inactive accounts before execution.
   - **Attribute-level verification:**
     - `create_purchase_order.verify`: Verifies `partnerId`, `orderLines` length, and persisted `totals.amountTotal` against expected subtotal + flat 18% tax (`Math.abs(amountTotal - expectedTotal) <= 0.01`).
     - `create_journal_entry.verify`: Verifies line count and balanced financial totals (`Math.abs(amountTotal - expectedTotal) <= 0.01`).

3a. **Sales Financial Precision & Totals Verification (`lib/ai/brain/modules/sales.ts`):**
   - **`create_invoice.verify`:** Upgraded to calculate expected total via canonical `computeInvoiceTotals` from `normalizeInvoiceLines(args)` and assert `Math.abs(inv.totalAmount - expectedTotal) <= 0.01`.
   - **`create_sales_order.verify`:** Upgraded to calculate expected total via canonical `computeInvoiceTotals` and assert `Math.abs(so.totals.amountTotal - expectedTotal) <= 0.01`.
   - **`create_quote.verify`:** Upgraded to calculate expected total via canonical `computeInvoiceTotals` and assert `Math.abs(q.totalAmount - expectedTotal) <= 0.01`.

4. **Projects Module (`lib/ai/brain/modules/projects.ts`):**
   - **Lifecycle business-rule validation in `create_project_task.precheck`:** Validates project existence in tenant and strictly rejects task creation if project status is `"completed"` or `"cancelled"`. Validates `assigneeId` against `User.exists`.
   - **Attribute-level verification:**
     - `create_project.verify`: Validates persisted `name`, `status`, and `priority`.
     - `create_project_task.verify`: Validates persisted `title`, `project` link, `priority`, and `assignee`.

5. **Inventory Module (`lib/ai/brain/modules/inventory.ts`):**
   - **PO status validation in `create_goods_receipt.precheck`:** Validates referenced PO exists in tenant and is in receivable status (`[DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED]`). Rejects receipt on draft PO.
   - **Attribute-level verification:**
     - `create_goods_receipt.verify`: Verifies `header.sourceDocument` matches referenced PO.

6. **HR Module (`lib/ai/brain/modules/hr.ts`):**
   - **Employee status validation in `create_leave_request.precheck`:** Validates employee exists in tenant and is not terminated/inactive.
   - **Attribute-level verification:**
     - `create_leave_request.verify`: Verifies persisted `employeeId` and `leaveType`.

7. **Manufacturing Module (`lib/ai/brain/modules/manufacturing.ts`):**
   - **Product validation in `create_production_order.precheck`:** Validates product existence in tenant.
   - **Attribute-level verification:**
     - `create_production_order.verify`: Verifies `header.productId` and `header.quantity`.

8. **CRM & Admin Modules (`lib/ai/brain/modules/crm.ts`, `admin.ts`):**
   - Added reference existence checks for `accountId` in contacts/opportunities, `leadId` in tasks.
   - Upgraded `verify` functions across all CRM entities (`contact`, `account`, `opportunity`, `lead`, `task`) and `create_admin_task` to verify persisted attributes.

### N-02: Verification Evidence (65 / 65 Tests Passing)
- **Automated Tests:**
  - 13 focused Batch 6 test scenarios in `tests/ai/brainExecutionAndDependencies.test.ts`:
    1. Pre-execution reference validation: non-existent ID fails immediately before write without executing.
    2. Cross-tenant customer reference rejection: validates tenant ownership.
    3. Cross-tenant journal account rejection: validates account ownership before execution.
    4. Customer phone and email format validation on resolved arguments.
    5. Project lifecycle business-rule validation: rejects task on completed project.
    6. Receivable purchase order status validation: rejects receipt on draft PO.
    7. Post-write attribute verification mismatch: marks step failed with uncertain outcome and halts.
    8. Successful end-to-end attribute-level verification across dependent steps.
    9. Permission revocation immediately before execution halts without write.
    10. Regression: name-resolution compatibility works without step references.
    11. Regression: property-based step references resolve and verify cleanly.
    12. Financial totals verification: matching persisted totals pass attribute verification for `create_invoice`, `create_sales_order`, `create_quote`, `create_purchase_order`.
    13. Financial totals verification: mismatched persisted totals fail verification, mark step uncertain, and halt downstream execution.
  - Test suites:
    - `tests/ai/brainExecutionAndDependencies.test.ts`: 57 / 57 passed.
    - `tests/ai/brainRoutingSingleAction.test.ts`: 8 / 8 passed.
    - **Total: 65 / 65 passed** in 2.21s.
- **TypeScript Check (`npx tsc --noEmit`):** 0 errors.
- **Database Safety:** Zero production/Atlas mutations. All existing execution protections (Batch 5 runId fencing, heartbeat renewal, atomic reconciliation) fully preserved.

---

## O. Batch 7: Cross-Module Integration Regression Suite (Complete)

### O-01: Implementation Overview
- **Date/Time:** 2026-11-17T09:50:00+05:30
- **Scope:** Final validation batch for the AI Brain multi-task execution program. Proves realistic multi-step workflows across all ERP modules (Sales, CRM, Projects, Finance, Inventory, HR, Manufacturing, and Failure/Recovery) using a dual-mode integration testing architecture.
- **Dual-Mode Test Separation:**
  1. **Mode 1: Genuine Database Integration Suite (`tests/ai/brainCrossModuleIntegration.testdb.test.ts` - 11 tests):**
     - Runs against local disposable MongoDB (`127.0.0.1:27183`, cached binary v8.2.6) when `QA_RUN_DB_TESTS=1`.
     - Exercises actual Mongoose models, schemas, compound indexes, tenant filters, persistence, and `.verify()` read-backs.
     - Enforces `assertSafeTestMongoUri` and drops the disposable test database in `afterAll`.
     - Zero Atlas connections; external LLM (`callClaudeForTenant`) is deterministically mocked.
  2. **Mode 2: Deterministic Orchestration & State Machine Suite (`tests/ai/brainCrossModuleOrchestration.test.ts` - 7 tests):**
     - Runs in standard Vitest mode without requiring a database daemon (< 100ms execution).
     - Validates planner parsing, schema allowlisting, property resolution, Batch 5 runId CAS fencing, stale lock atomic takeover, in-process 20s heartbeat timer renewal, and output formatting.
- **Concrete Defect Identified and Fixed:**
  - In `lib/ai/brain/modules/sales.ts` (`create_sales_order.verify`), the query selected `customerId` instead of `header.partnerId`. In the authoritative `SaleOrder` schema (`models/sales/SaleOrder.ts`), customer IDs are stored under `header.partnerId`. Upgraded the selector to explicitly include `header.partnerId` (`select("salesOrderStatus customerId header.partnerId totals orderLines")`) and verification check to `so.customerId ?? so.header?.partnerId`, enabling real persisted sales orders to verify cleanly.
  - Added focused regression assertions in `tests/ai/brainCrossModuleIntegration.testdb.test.ts` (Workflow C) confirming `so.customerId` is undefined on real persisted records, customer ID is only under `header.partnerId`, and direct `.verify()` matches correctly.
  - Added unit regression test in `tests/ai/brainExecutionAndDependencies.test.ts` verifying projection of `header.partnerId`.

### O-02: Workflows Verified Across Modules
1. **Workflow A (Sales: Customer → Quote):**
   - Real `Customer` created via Brain -> real `SalesQuotation` created via Brain referencing `{{step:1.id}}`.
   - Verified persisted document, draft status, customer link, line items, and GST totals (`2 × ₹45,000 + 18% GST = ₹1,06,200.00`, precision within 0.01).
   - Verified cross-tenant customer reference rejection.
2. **CRM Workflow (Account → Opportunity):**
   - Verified `create_account` (`CrmAccount`) and `create_opportunity` (`CrmOpportunity`) as distinct models, respecting CRM permissions and audit logging.
3. **Workflow B (Sales → Projects):**
   - Real `Customer` -> real `Project` -> real `AdminTask` referencing `{{step:2.id}}`.
   - Verified project lifecycle gating (precheck rejects task on completed project), foreign key link, and `CrmAuditLog`.
4. **Workflow C (Sales → Finance):**
   - Real `Customer` -> real `SaleOrder` -> real `SalesInvoice` created sequentially.
   - Verified independent draft creation without in-band lifecycle dependencies; verified financial totals precision on both order and invoice.
5. **Workflow D.A (Finance → Inventory: Draft PO Rejection):**
   - Draft `PurchaseOrder` created via Brain -> Goods Receipt attempted referencing `{{step:1.name}}`.
   - Precheck detects PO is `draft` and rejects before writing; zero `StockTransfer` documents created.
6. **Workflow D.B (Finance → Inventory: Approved PO Success):**
   - Approved `PurchaseOrder` prepared as fixture -> `create_goods_receipt` executed via Brain.
   - Incoming `StockTransfer` created in `pending_approval` with `qcStatus: "pending"`; PO source document verified.
7. **Workflow E (HR: Leave Request):**
   - E.1: Precheck rejects leave request for inactive employee.
   - E.2: Real `Employee` seeded -> `create_leave_request` executed via Brain -> real `LeaveRequest` created in `pending` status.
8. **Workflow F (Manufacturing: Production Order):**
   - F.1: Precheck rejects non-existent product ID.
   - F.2: Real `Product` seeded -> `create_production_order` executed via Brain -> real `ManufacturingOrder` created in `demand_forecast` stage.
9. **Workflow G (Failure Cascades, Fencing & Recovery):**
   - G.1: 3-step workflow; Step 2 fails at execute; Step 1 preserved as `done`; Step 2 marked `failed`; Step 3 skipped with `"prerequisite step 2 did not complete"`.
   - G.2: Verification failure marks step `isUncertain = true`, warns user that changes may have been saved, and skips downstream steps.
   - G.3: RunId CAS fencing stops execution immediately if proposal was overtaken by another process.
   - G.4: Atomic stale lock reconciliation claims proposal, verifies completed steps in DB, and asserts existing terminal status (`A.EXECUTED`), `params.executing = false`, and `runId: reconcile_*`.
   - G.5: In-process heartbeat renewal executes every 20s and cleans up timer in `finally`.

### O-03: Verification Evidence (83 / 83 Tests Passing)
- **Database Integration Suite (`tests/ai/brainCrossModuleIntegration.testdb.test.ts`):**
  - **11 / 11 passed (100%)** against real disposable MongoDB (`127.0.0.1:27183`) in 4.18s.
- **Orchestration & Unit Suites:**
  - `tests/ai/brainCrossModuleOrchestration.test.ts`: **7 / 7 passed** in 30ms.
  - `tests/ai/brainExecutionAndDependencies.test.ts`: **57 / 57 passed** in 95ms.
  - `tests/ai/brainRoutingSingleAction.test.ts`: **8 / 8 passed** in 25ms.
  - **Total Unit & Orchestration: 72 / 72 passed in 2.53s**.
- **Combined Test Surface: 83 / 83 passed**.
- **TypeScript Compiler Check (`npx tsc --noEmit`):** Clean (**0 errors**).
- **Safety Compliance:** Zero Atlas mutations, zero external LLM API costs, no destructive Git actions. All uncommitted work preserved.








