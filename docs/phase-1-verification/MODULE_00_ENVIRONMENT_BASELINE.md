# Module 0: Environment & Test Baseline Report

**Module:** Module 0 — Environment and Test Baseline  
**Date:** 2026-11-13  
**Branch:** `akshit-dev` @ `a156dcb7`  
**Database Target:** MongoDB Atlas Test Cluster (`cluster0.bfb98.mongodb.net`, DB: `Aupulens-erp`)  
**Status:** **PASS**  

---

## 1. Environment & Target Verification

- **Effective Host:** `cluster0.bfb98.mongodb.net` (MongoDB Atlas Shared Test Cluster, credentials masked)
- **Effective Database:** `Aupulens-erp`
- **Default Tenant:** `default-tenant` (`ADMIN_TENANT=default-tenant`)
- **Live Payment Protection:** `ALLOW_LIVE_PAYMENTS=false` (Razorpay disabled/sandbox mode)
- **Root Domain:** `aupulens.com`

---

## 2. Test Safety Interceptor Baseline

- **Interceptor File:** `tests/setup/mongoSafety.ts`
- **Regex Guard:** `SAFE_TEST_URI = /^(mongodb:\/\/)?(localhost|127\.0\.0\.1|memory|test):[0-9]+\/aupulens_test_/`
- **Verification:** Automatically intercepts any `mongoose.connect()` inside test runs; throws an immediate exception if a non-local or Atlas database URI is supplied, preventing automated test suites from wiping or modifying the owner's database.

---

## 3. Initial Atlas Cluster Collection Baseline

Verified via `scripts/verify-atlas-baseline.ts`:
- Total Collections: 162
- Organizations: 3
- Users: 31
- Customers: 15 (6 in `default-tenant`, 9 in `qa-aupulens-ai`)
- Invoices: 353 (`salesinvoices`) + 11 legacy (`invoices`)
- Payments: 4 (2 in `default-tenant`, 2 in `qa-aupulens-ai`)
- Journal Entries: 3
- Accounts: 83
- Purchase Orders: 16
- Stock Rows: 9

---

## 4. Test Suite Execution Baseline

- Executed baseline unit test suites:
  - `tests/auth` (34/34 passed)
  - `tests/tax` (27/27 passed)
  - `tests/charts` (15/15 passed)
  - `tests/inventory/stockQuantity` (14/14 passed)
- 119 baseline tests passed with 0 failures. Zero writes to Atlas cluster.

