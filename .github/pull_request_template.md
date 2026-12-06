## What and why

<!-- One paragraph. Link the ticket (e.g. ACC-05) and the PRD section. -->

## Controls

- Control(s) affected: <!-- e.g. SOC1 journal integrity; SOC2 CC8.1; ISO27001 A.8.15; Companies (Accounts) Rules audit trail -->
- Rules from CLAUDE.md this change does not meet, and why:

## Checklist

- [ ] Tenant scoping checked: every query filters by the session tenant id
- [ ] Audit log written for every create, update and delete of financial, master, user, role, permission or settings data
- [ ] No PII, secrets or customer data in logs or AI prompts
- [ ] Input validated (zod or allow-list) at every changed route
- [ ] Tests added (financial logic: debits = credits, tenant isolation, posted entries immutable)
- [ ] Schema change has a versioned migration with rollback (or: no schema change)
- [ ] New dependency justified (or: none added)
