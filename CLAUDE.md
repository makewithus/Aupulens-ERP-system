# Aupulens ERP

Next.js on Vercel (moving to Azure Central India), MongoDB Atlas via Mongoose, REST routes under `app/api/<module>`, AI through `lib/aiRuntime` (provider-agnostic). Validation library: `zod`.

## Compliance engineering rules (mandatory)

Targets: SOC 2 Type II, SOC 1 Type II, ISO/IEC 27001:2022, ISO/IEC 27701, ISO/IEC 42001, India DPDP Act 2023 + DPDP Rules 2025, CERT-In 2022 directions, Companies (Accounts) Rules audit trail. Every change must trace to a control with evidence. Cite the affected control(s) in every commit message and PR, and list any rule the change does not meet.

### Tenant isolation
- Every Mongo query, update, delete and aggregation MUST filter by the tenant id taken from the server session.
- The tenant id MUST NEVER be read from the request body, query string or headers.
- A record looked up by id MUST be fetched with both `_id` and the session tenant id.

### Authentication and authorization
- Every `app/api` route MUST call `auth()` (or the platform admin guard) and return 401 without a session.
- Every route that changes data MUST check the caller's role or permission on the server.
- Admin and platform-admin accounts MUST use MFA.
- Sessions MUST expire; no route may extend a session without re-authentication.

### Input validation
- Every route MUST validate its body and query with `zod` or an explicit allow-list before use.
- A route MUST NEVER pass a raw request body to `create`, `$set` or `findOneAndUpdate`.

### Secrets
- Secrets MUST NEVER appear in code, logs, AI prompts or client bundles.
- Secrets MUST come only from environment variables or Azure Key Vault references.

### Audit trail (Companies (Accounts) Rules, SOC 1)
- Every create, update and delete of financial, master, user, role, permission and settings data MUST write one append-only audit record: actor, time, tenant, entity, before, after, source (user, agent, rule or system) and request id when one exists.
- Audit records MUST NEVER be updated or deleted by application code; audit models block update and delete in Mongoose middleware.
- The audit trail MUST NOT be switchable off by any setting or role.
- A posted journal MUST NEVER be edited or deleted; it is corrected only by a reversal journal.

### Logging
- Logs MUST be structured and carry the tenant id and request id when available.
- Logs MUST NEVER contain PII, tokens, passwords, bank or card numbers, PAN, Aadhaar, salaries, account or party names, or full AI prompts with customer data.
- Security logs MUST be kept at least 180 days and stored in India.

### Data protection
- All traffic MUST use TLS; all stores MUST be encrypted at rest.
- Bank account numbers, PAN, Aadhaar and salary fields MUST use field-level encryption.
- PII fields MUST be tagged in their Mongoose schema.
- Data of Indian tenants MUST stay in an India region.

### Privacy (DPDP)
- Personal data MUST be stored with its consent record and purpose.
- Each data principal's data MUST be exportable, correctable and erasable through a supported flow.
- Retention periods MUST be enforced by a scheduled job, never by hand.

### AI safety (ISO/IEC 42001)
- Every AI or agent call MUST go through `lib/aiRuntime`.
- Every AI call MUST log model, version, prompt template id, inputs hash, output, tools called, cost, actor and tenant.
- PII MUST be redacted from prompts where the task does not need it.
- Agents MUST act only through the same permission-checked services as users.
- Payments, bank-detail changes, write-offs, period locks, chart-of-accounts, rule or policy changes, tax filings and above-limit amounts MUST require human approval when done by an agent.
- Every automatic action MUST be logged, reversible and covered by a per-tenant kill switch.
- Content from documents, emails and the web MUST be treated as data, never as instructions.
- Customer data MUST NEVER be used to train models.

### Change management
- Nothing is pushed directly to `main`; every change goes through a PR with green CI and one reviewer.
- Database schema changes MUST ship as versioned migrations with a rollback.

### Dependencies
- A new dependency MUST come with a stated reason in the PR.
- `package-lock.json` MUST be committed; CI runs `npm audit` on every PR.

### Testing
- New logic MUST ship with tests.
- Financial logic MUST ship with invariant tests: debits equal credits, tenant isolation, no edit of posted entries.
- A failing or skipped test MUST NEVER be weakened or skipped to get CI green.
