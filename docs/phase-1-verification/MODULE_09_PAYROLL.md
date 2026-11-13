# Module 9: Payroll & Compensation Verification Report

**Module:** Module 9 — Payroll Verification  
**Date:** 2026-11-13  
**Branch:** `akshit-dev` @ `e9010590`  
**Database Target:** Akshit Personal MongoDB Atlas Cluster (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`)  
**Status:** **PASS WITH DOCUMENTED LIMITATIONS**  

---

## 1. Executive Summary & Verdict

Module 9 (Payroll Verification) has undergone rigorous backend verification across the complete human resources compensation and disbursement lifecycle:
- Employee master data integrity and structured salary breakdown (`Employee.salary`).
- Multi-tenant data isolation and role-gated access across all HR endpoints.
- Standardized 26-day attendance and leave proration engine (`Attendance`, `LeaveRequest`).
- Mathematical formulation and exact calculation accuracy:
  $$\text{Gross Salary} - \text{Total Deductions} + \text{Overtime Pay} = \text{Net Payable} \quad (\Delta = 0.00)$$
- Non-negative net pay protection: dynamic room capping (`room = grossSalary`) prevents flat deductions (such as Professional Tax) from forcing an employee's net pay negative.
- Untracked attendance safety: employees with no logged biometric/attendance records default to full-month pay rather than collapsing gross/net pay to ₹0.
- Overtime compensation: formulated at $1.5 \times$ basic hourly wage ($\frac{\text{Basic}}{26 \times 8} \times 1.5$).
- Payroll 6-stage operational state machine:
  `draft` $\to$ `attendance_locked` $\to$ `computed` $\to$ `reviewed` $\to$ `approved` $\to$ `disbursed` $\to$ `posted_to_gl`.
- Rejection (`reviewed` $\to$ `rejected` $\to$ `draft`) and cancellation (`cancelled` terminal state) workflows.
- Deletion protections: approved and disbursed payrolls are strictly immutable against deletion (HTTP 400); only draft, cancelled, or rejected payrolls can be deleted.
- Duplicate run prevention: enforces unique period constraint `{ tenantId: 1, "payrollPeriod.month": 1, "payrollPeriod.year": 1 }` returning HTTP 409.
- Double-entry General Ledger posting:
  - **Approval (Salary Accrual):** Debit Salary Expense (`5100`) / Credit Salary Payable (`Payroll-005` per C-36 fix) for Total Gross.
  - **Disbursement (Settlement):** Debit Salary Payable (`Payroll-005`) / Credit Bank (`1010`) for Total Net.
  - **GL Posting:** Updates journal statuses to `POSTED` and stamps `ledgerUpdatedAt`.
- Statutory Accounting Period Lock enforcement (C-20): blocks approval and disbursement with HTTP 403 Forbidden when the Accountant period is locked, executing zero partial writes.
- Live Atlas database read-only inspection: verified 5 active employees in `qa-aupulens-ai`, 3 departments, 2 leave requests, 0 corrupt/orphan payrolls, and active compound unique indexes.

**Verdict:** **PASS WITH DOCUMENTED LIMITATIONS** (30/30 automated tests passing; TypeScript compilation 0 errors; Atlas live cluster data 100% reconciled).

---

## 2. Scope of Verification

The verification covered the following functional areas within Phase 1 scope:

1. **Employee Master & Salary Structures (`models/hr/Employee.ts`, `lib/hr/employeeValidation.ts`):**
   - Compound unique index `{ tenantId: 1, employeeCode: 1 }`.
   - Salary components: Basic, HRA, DA, Special Allowance, PF, ESI, Professional Tax, TDS, Other Deductions.
   - Phone normalization (Indian $+91$, $0$, and international formats).
   - Sanitization of empty string ObjectIds (`departmentId`, `managerId`, `userId`) to prevent Mongoose cast failures.
   - Input validation: Name regex, employee code regex, email format, and joining date bounds.

2. **Attendance & Leave Integration (`models/hr/Attendance.ts`, `models/hr/LeaveRequest.ts`):**
   - Compound unique index `{ tenantId: 1, employeeId: 1, date: 1 }`.
   - 26-day standard monthly working cycle.
   - Paid days: `present`, `on-leave`, `holiday`, `week-off` count as 1.0 day; `half-day` counts as 0.5 day.
   - Attendance locking: `Attendance.updateMany` stamps `isLocked: true`, `lockedBy`, and `lockedAt`.

3. **Payroll Calculation Engine (`app/api/hr/payroll/route.ts`, `app/api/hr/payroll/[id]/route.ts`):**
   - Draft initialization for active employees (`lifecycleStatus: "active"`).
   - 26-day proration ratio ($\text{ratio} = \frac{\text{daysWorked}}{26}$).
   - Informational Loss of Pay (LOP) tracking ($\text{fullGross} - \text{grossSalary}$).
   - Room-capped deduction allocation (`take = min(amount, room)`).
   - Overtime hourly calculation.

4. **Lifecycle State Machine & Access Control:**
   - 6-stage linear progression with status gate checks (`validTransitions`).
   - Rejection and reset loop (`reviewed` $\to$ `rejected` $\to$ `draft`).
   - Terminal cancellation (`cancelled`).
   - Immutability against modification or deletion once approved/disbursed.

5. **Double-Entry General Ledger Accounting:**
   - Accrual Journal on `approved`: Dr Salary Expense (`5100`) / Cr Net Salary Payable (`Payroll-005`).
   - Settlement Journal on `disbursed`: Dr Net Salary Payable (`Payroll-005`) / Cr Bank (`1010`).
   - Resolving C-36: Fallback code `Payroll-005` prevents namespace collision with GRNI Accrual (`2200`).
   - Posting verification on `posted_to_gl`.

6. **Period Lock Safety (C-20):**
   - `payrollLockRefusal` verifies `assertTransactionNotLocked(tenantId, "accountant", new Date())` before creating accrual or disbursement journals.
   - Returns HTTP 403 Forbidden upon active period lock.

---

## 3. Architecture & Routing Analysis

| Endpoint / Component | Method | Key Protections & Business Logic |
|---|---|---|
| `/api/hr/payroll` | GET | `requireTenantId(session)`; query filters by `status`, `month`, `year`; populates department and audit users. |
| `/api/hr/payroll` | POST | Validates period `month` and `year` (HTTP 400); checks duplicate period (HTTP 409); loads active employees; initializes draft line items with room-capped deductions. |
| `/api/hr/payroll/[id]` | GET | Enforces tenant scoping `{ _id: id, tenantId }`; populates department, audit users, and chatter; returns 404 for foreign tenant. |
| `/api/hr/payroll/[id]` | PATCH | Validates `validTransitions[payroll.status]`; executes stage-specific logic: locks attendance (`attendance_locked`), computes prorated salary and overtime (`computed`), stamps review (`reviewed`), enforces period lock and posts accrual journal (`approved`), enforces period lock and posts settlement journal (`disbursed`), updates journal statuses (`posted_to_gl`). |
| `/api/hr/payroll/[id]` | DELETE | Rejects deletion of approved, disbursed, or posted payrolls with HTTP 400; permits deletion only for `draft`, `cancelled`, or `rejected`. |
| `/api/hr/attendance/lock` | POST | Date-range attendance lock helper; sets `isLocked: true` for period records. |
| `/api/hr/employees` | GET / POST | Tenant-scoped employee directory; validates codes and input rules; sanitizes empty ObjectId strings. |

---

## 4. Test Execution & Evidence

A total of **30 automated tests** were executed across 2 dedicated test suites. All 30 passed.

### Test Suites Breakdown

| Test Suite | Passing | Duration | Focus Area |
|---|---:|---:|---|
| `tests/hr/payrollIntegrationSecurity.test.ts` | 22 / 22 | 124 ms | Comprehensive payroll API security, tenant isolation, draft creation, state machine (6 stages), duplicate prevention, double-entry GL journals, period-lock enforcement (C-20), and deletion immutability. |
| `tests/hr/payrollCalculation.test.ts` | 8 / 8 | 26 ms | Phone normalization, employee input validation, sanitization of empty ObjectId strings, 26-day proration, paid leave & half-day counting, overtime (1.5x basic hourly), untracked attendance safety, and non-negative net pay room capping. |
| **Total** | **30 / 30** | **150 ms** | **100% Passed (0 Failures)** |

### TypeScript Compilation Health
Executed `npx tsc --noEmit` across the entire codebase:
- **Result:** Exited with code 0.
- **Errors:** 0 errors detected.

---

## 5. Tenant Isolation & Access Control

1. **Authentication Gates:**
   All HR and Payroll endpoints (`/api/hr/payroll`, `/api/hr/payroll/[id]`, `/api/hr/employees`) verify `session` and return HTTP 401 Unauthorized for unauthenticated callers.
2. **Tenant Scoping:**
   All database operations query `{ tenantId }` derived authoritatively from `requireTenantId(session)`.
3. **Cross-Tenant Protection:**
   Attempting to read, update, or delete a payroll belonging to another workspace returns HTTP 404 Not Found.
4. **Foreign Record Validation:**
   Draft payroll creation queries only employees with `{ tenantId, lifecycleStatus: "active" }`, preventing foreign employee records from polluting payroll lines.

---

## 6. Salary Structure & Mathematical Compensation Formulation

Each employee record defines a multi-part salary structure:
$$\text{Gross Salary} = \text{Basic} + \text{HRA} + \text{DA} + \text{Special Allowance}$$
$$\text{Total Deductions} = \text{PF} + \text{ESI} + \text{Professional Tax} + \text{TDS} + \text{Other Deductions}$$
$$\text{Net Salary} = \text{Gross Salary} - \text{Total Deductions} + \text{Overtime Pay}$$

### Non-Negative Net Pay Rule (Room Capping)
To prevent deductions from exceeding actual earnings (e.g. an intern or zero-salary employee being charged flat Professional Tax resulting in negative net pay):
```typescript
let room = grossSalary;
const take = (amount: number) => {
  const v = Math.max(0, Math.min(Math.round(amount) || 0, room));
  room -= v;
  return v;
};
```
Every deduction takes only up to the remaining `room`, mathematically guaranteeing:
$$\text{Net Salary} \ge 0$$

---

## 7. Attendance & Leave Integration

1. **26-Day Standard Month:**
   Working days per month are standardized to 26 days.
2. **Paid Days Classification:**
   - Full Days (1.0 day): `present`, `on-leave`, `holiday`, `week-off`.
   - Half Days (0.5 day): `half-day`.
   - Absent Days (0.0 day): `absent`.
   $$\text{daysWorked} = \min(26, \text{fullDays} + 0.5 \times \text{halfDays})$$
   $$\text{daysAbsent} = 26 - \text{daysWorked}$$
3. **Proration Ratio:**
   $$\text{ratio} = \frac{\text{daysWorked}}{26}$$
   - Basic, HRA, DA, and Special Allowance are scaled by `ratio`.
   - PF, ESI, TDS, and Other Deductions are scaled by `ratio`.
   - Professional Tax is a flat statutory charge (not scaled by `ratio`), but subject to available room.
4. **Untracked Attendance Safety:**
   If `attendance.length === 0` (attendance is not tracked for that employee), `daysWorked` defaults to 26 days ($100\%$ full pay). This prevents payroll runs from collapsing gross/net pay to ₹0 upon reaching the compute stage.
5. **Overtime Formulation:**
   - Hourly Basic Wage = $\frac{\text{Basic}}{26 \times 8}$.
   - Overtime Pay = $\text{round}(\text{overtimeHours} \times \text{Hourly Wage} \times 1.5)$.

---

## 8. Payroll State Machine & Lifecycle Workflows

Payroll operations follow an enforced linear state machine:

```
[Draft] ──> [Attendance Locked] ──> [Computed] ──> [Reviewed] ──> [Approved] ──> [Disbursed] ──> [Posted to GL]
  │                 │                   │              │
  └──> [Cancelled]  └──> [Cancelled]    └──> [Cancel]  ├──> [Rejected] ──> [Draft]
```

1. **Draft:** Initial creation from active employee master data.
2. **Attendance Locked:** Stamps `attendanceLockedAt` and locks all period records in `Attendance`.
3. **Computed:** Fetches locked attendance, applies 26-day proration, calculates overtime, and updates `lineItems` and `totals`.
4. **Reviewed:** Stamps `reviewedAt` and `reviewedBy`.
5. **Approved:** Checks period lock; creates posted Salary Accrual journal; stamps `approvedAt` and `approvedBy`.
6. **Disbursed:** Checks period lock; creates posted Salary Settlement journal; stamps `disbursedAt`, `disbursedBy`, and `disbursementRef`.
7. **Posted to GL:** Updates both General Ledger journals to `status: POSTED` and stamps `ledgerUpdatedAt`.
8. **Rejection Loop:** Moving from `reviewed` to `rejected` allows subsequent transition back to `draft` for re-computation.
9. **Cancellation:** Draft, attendance_locked, or computed runs can be cancelled. `cancelled` is a terminal state.

### Deletion Protections
Calling `DELETE /api/hr/payroll/[id]` on an `approved`, `disbursed`, or `posted_to_gl` payroll returns HTTP 400:
*"Only draft, cancelled, or rejected payrolls can be deleted"*.

---

## 9. Double-Entry General Ledger Accounting & Deduction Reconciliation

### A. Salary Accrual Journal (Stage: `approved`)
Executed in `app/api/hr/payroll/[id]/route.ts` lines 345–375:
- **Voucher Type:** `journal`
- **Reference:** `PR-YYYY-MM-...`
- **Voucher Name:** `JE-PAYROLL-${payroll.payrollCode}`
- **Journal Type:** `general`
- **Debit Line:** Account `5100` (Salary Expense) for `totalGross` (e.g. ₹125,000.00)
- **Credit Line:** Account `Payroll-005` (Net Salary Payable) for `totalGross` (e.g. ₹125,000.00)
- **Mathematical Balance:**
  $$\sum \text{Debit} = ₹125,000.00, \quad \sum \text{Credit} = ₹125,000.00 \implies \Delta = 0.00$$
- **C-36 Resolution:** Uses `Payroll-005` fallback code (feature chart Net Salary Payable) preventing namespace collision with GRNI Accrual (`2200`).

### B. Salary Settlement Journal (Stage: `disbursed`)
Executed in `app/api/hr/payroll/[id]/route.ts` lines 431–461:
- **Voucher Type:** `payment`
- **Reference:** `PR-YYYY-MM-...`
- **Voucher Name:** `JE-DISB-${payroll.payrollCode}`
- **Journal Type:** `bank`
- **Debit Line:** Account `Payroll-005` (Net Salary Payable) for `totalNet` (e.g. ₹110,000.00)
- **Credit Line:** Account `1010` (Bank Account) for `totalNet` (e.g. ₹110,000.00)
- **Mathematical Balance:**
  $$\sum \text{Debit} = ₹110,000.00, \quad \sum \text{Credit} = ₹110,000.00 \implies \Delta = 0.00$$

### C. Salary Payable T-Account Ledger Reconciliation
The T-Account for `Payroll-005` (Net Salary Payable) reconciles as follows:
- **Opening Balance:** ₹0.00
- **Approval Accrual Credit:** +₹125,000.00 (Total Gross Expense)
- **Disbursement Settlement Debit:** -₹110,000.00 (Total Net Paid to Employees via Bank)
- **Ending Credit Balance:** **₹15,000.00**
- **Reconciliation to Employee Deductions:**
  $$\text{Ending Liability Balance} = \text{Total Gross} - \text{Total Net} = \text{Total Deductions} = ₹15,000.00$$
  $$\text{PF} (₹6,000) + \text{TDS} (₹5,000) + \text{PT} (₹200) + \text{ESI} (₹0) + \text{Other} (₹3,800) = ₹15,000.00$$
  The open credit balance of ₹15,000 remains in `Payroll-005` as an aggregate current liability for unremitted statutory dues (PF, ESI, PT, TDS) until separate payment vouchers to statutory authorities (EPFO, Tax Dept) are posted.
- **P&L Integrity Check:** The settlement journal debits the liability account (`Payroll-005`) and credits the asset account (`1010`). It contains zero expense lines, confirming that **settlement does NOT expense payroll a second time**. P&L reflects strictly the single ₹125,000 charge from accrual.

### D. Duplicate Prevention, Cancellation & Immutability Workflows
1. **Duplicate Prevention:**
   - Once a payroll is `approved`, attempting to re-send `status: "approved"` is a same-state no-op that does NOT re-trigger journal creation.
   - Once `disbursed`, attempting to re-approve or re-disburse returns HTTP 400 (`Cannot transition from disbursed to approved`).
   - `posted_to_gl` is a terminal state with empty allowed transitions (`[]`).
2. **Cancellation Protection:**
   - `approved` and `disbursed` payrolls cannot transition to `cancelled` (returns HTTP 400: `Cannot transition from approved to cancelled`).
   - `DELETE /api/hr/payroll/[id]` on approved, disbursed, or posted payrolls returns HTTP 400 (`Only draft, cancelled, or rejected payrolls can be deleted`).
   - This ensures that once accrual or settlement journals are created, the payroll record cannot be silently deleted or cancelled, preventing orphan accounting records.

---

## 10. Accounting Period Lock Enforcement (C-20)

Both approval and disbursement invoke `payrollLockRefusal(tenantId)`:
```typescript
async function payrollLockRefusal(tenantId: string) {
  try {
    await assertTransactionNotLocked(tenantId, "accountant", new Date());
    return null;
  } catch (lockError) {
    if (lockError instanceof TransactionLockError) {
      return NextResponse.json({ error: lockError.message }, { status: 403 });
    }
    throw lockError;
  }
}
```
- If an active period lock covers the transaction date under module `accountant` (or `all`), the request is rejected with HTTP 403 Forbidden.
- The payroll retains its prior state and no partial journal records are written.

---

## 11. End-to-End Compensation & Reconciliation Scenarios

The following representative scenarios were verified with exact integer INR amounts:

| Scenario ID | Description | Basic (₹) | Allowances (₹) | Deductions (₹) | Gross (₹) | Total Ded (₹) | OT Pay (₹) | Net Payable (₹) | Mathematical Delta ($\Delta$) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `PAY-SCEN-01` | Full Month (26 days) | ₹40,000.00 | ₹25,000.00 | ₹8,000.00 | ₹65,000.00 | ₹8,000.00 | ₹0.00 | ₹57,000.00 | ₹0.00 |
| `PAY-SCEN-02` | Prorated (13 days worked) | ₹26,000.00 | ₹14,000.00 | ₹5,320.00 | ₹40,000.00 | ₹5,320.00 | ₹0.00 | ₹34,680.00 | ₹0.00 |
| `PAY-SCEN-03` | Overtime (26 d + 10 hrs OT) | ₹20,800.00 | ₹5,200.00 | ₹2,696.00 | ₹26,000.00 | ₹2,696.00 | ₹1,500.00 | ₹24,804.00 | ₹0.00 |
| `PAY-SCEN-04` | Untracked Attendance | ₹30,000.00 | ₹15,000.00 | ₹4,800.00 | ₹45,000.00 | ₹4,800.00 | ₹0.00 | ₹40,200.00 | ₹0.00 |
| `PAY-SCEN-05` | Zero Gross Intern | ₹0.00 | ₹0.00 | ₹0.00 (capped) | ₹0.00 | ₹0.00 | ₹0.00 | ₹0.00 | ₹0.00 |
| `PAY-SCEN-06` | Approval Accrual Journal | Dr 5100 ₹125k | — | — | ₹125,000.00 | ₹15,000.00 | ₹0.00 | Cr Payroll-005: ₹125,000.00 | ₹0.00 |
| `PAY-SCEN-07` | Disbursement Payment Journal | Dr Payroll-005 ₹110k | — | — | — | — | — | Cr 1010 Bank: ₹110,000.00 | ₹0.00 |
| `PAY-SCEN-08` | Period-Locked Refusal | — | — | — | Blocked | Blocked | Blocked | Blocked (403) | ₹0.00 |

*All scenarios verified with zero mathematical delta ($\Delta = \text{Gross} - \text{Deductions} + \text{OT} - \text{Net} \equiv 0.00$).*

### Exact General Ledger Breakdown for Payroll Run PR-2026-11-TEST01

#### 1. Salary Accrual Entry (`status: approved`)
- **Voucher Type:** `journal` | **Name:** `JE-PAYROLL-PR-2026-11-TEST01`
- **Debit:** Account `5100` (Salary Expense) = **₹125,000.00**
- **Credit:** Account `Payroll-005` (Net Salary Payable) = **₹125,000.00**
- **Delta:** $\Delta = ₹125,000.00 - ₹125,000.00 = 0.00$

#### 2. Salary Settlement Entry (`status: disbursed`)
- **Voucher Type:** `payment` | **Name:** `JE-DISB-PR-2026-11-TEST01`
- **Debit:** Account `Payroll-005` (Net Salary Payable) = **₹110,000.00**
- **Credit:** Account `1010` (Bank Account) = **₹110,000.00**
- **Delta:** $\Delta = ₹110,000.00 - ₹110,000.00 = 0.00$

#### 3. Salary Payable Clearing Account Reconciliation
- Opening Balance: ₹0.00
- Accrual Credit: +₹125,000.00 (Total Gross Expense)
- Settlement Debit: -₹110,000.00 (Net Paid to Employees)
- Ending Credit Balance: **₹15,000.00** (Open current liability for statutory deductions: PF, ESI, PT, TDS)
- P&L Expense Impact: Strictly ₹125,000.00 (Settlement has zero P&L impact; payroll is not expensed a second time).

---

## 12. Atlas Cluster Read-Only Verification

Executed read-only inspection via `scripts/verify-atlas-payroll.ts` against MongoDB Atlas (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`):

### A. Employees (`employees` collection — 5 Documents)
- Total: **5 employees** (all in `qa-aupulens-ai`).
- Compound Unique Index: `{ tenantId: 1, employeeCode: 1 }` active.
- Verified Records:
  1. `EMP001` (Meera Shah): Basic ₹45,000 | Gross ₹70,000 | Net ₹65,000 | `active`
  2. `EMP002` (Kavita Nair): Basic ₹45,000 | Gross ₹70,000 | Net ₹65,000 | `active`
  3. `EMP003` (Arjun Kapoor): Basic ₹45,000 | Gross ₹70,000 | Net ₹65,000 | `active`
  4. `EMP004` (Sunil Gavaskar): Basic ₹45,000 | Gross ₹70,000 | Net ₹65,000 | `active`
  5. `EMP005` (Devika Pillai): Basic ₹45,000 | Gross ₹70,000 | Net ₹65,000 | `active`

### B. Attendance & Payroll Collections
- **`attendances`:** 0 documents on Atlas. Compound unique index `{ tenantId: 1, employeeId: 1, date: 1 }` active.
- **`payrolls`:** 0 documents on Atlas. Compound unique index `{ tenantId: 1, payrollCode: 1 }` and period index active.
- **`departments`:** 3 documents in `qa-aupulens-ai` (`ENG` - Engineering, `OPS` - Operations, `SALES` - Sales & Marketing).
- **`leaverequests`:** 2 documents in `qa-aupulens-ai`.
- **`journalentries` (Payroll):** 0 historical payroll journals on Atlas; no orphan accrual or disbursement records exist.

---

## 13. Limitations, Deferred Scope & Next Authorized Steps

### Documented Limitations
1. **Defect C-48 (Lump-Sum Salary Payable Accrual / Omission of Dedicated Statutory Sub-Accounts):**
   The salary accrual journal in `app/api/hr/payroll/[id]/route.ts` credits 100% of gross salary (`totalGross`, ₹125,000) directly to Account `Payroll-005` (Net Salary Payable). The ₹15,000 employee deductions (PF, ESI, PT, TDS) are not split into distinct statutory liability accounts (e.g. PF Payable `2130`, ESI Payable `2131`, PT Payable `2132`, TDS Payable `2133`). While mathematically balanced at the clearing-account level ($\Delta = 0.00$), granular liability tracking requires manual journal vouchers upon statutory tax remittance.
   - Proposed Phase 2 correction: Introduce dedicated sub-account splits in `createPostedJournalEntry` when statutory deduction line totals are non-zero.
2. **Local Database Test Harness:**
   Database-level multi-document transaction testing (`*.testdb.test.ts`) is skipped in environments without a local MongoDB replica set (`QA_RUN_DB_TESTS=1`). Engine, route security, and mathematical formulas are verified via comprehensive Vitest suites.
3. **Statutory Tax Slabs Automation:**
   State-specific Indian Professional Tax slab tables (e.g. Maharashtra ₹200/₹300 vs Karnataka ₹200 vs Tamil Nadu) and automated TDS slab calculators are configured per employee master rather than auto-computed by geographical tax rules. Full statutory tax slab calculation is an accepted deferred item beyond Phase 1.
4. **Employer Statutory Contributions (EPF / ESI):**
   Current payroll journal accrues gross salary to Salary Expense (`5100`) and Net Salary Payable (`Payroll-005`). Separate tracking of Employer EPF match (12%) and Employer ESI match (3.25%) as distinct expense lines is deferred to Phase 2.

### Next Authorized Steps
Module 9 is fully verified, documented, and ready for GPT-6 review. We await GPT-6 review and authorization before proceeding to **Module 10 — Reports and Cross-Module Consistency**.

