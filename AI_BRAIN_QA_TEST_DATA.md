# Aupulens AI Brain — QA Test Data Reference

This document catalogs all verified synthetic QA entities seeded into the test database (`Aupulens-erp` on MongoDB Atlas cluster `cluster0.bfb98.mongodb.net`) for the **Aupulens AI Brain End-to-End Manual QA Test Suite**.

All QA records carry the explicit marker `AI_BRAIN_QA_2026` in their schema-supported marker fields and are indexed in [`scripts/qa-manifest.json`](file:///d:/MWU%20aupulens/aupulens-erp/scripts/qa-manifest.json).

---

## 1. Workspaces & Tenancy

| Tenant Subdomain | Display Name | Tier | Feature Flag `ai_brain` | Status / Scope |
|---|---|---|---|---|
| `qa-aupulens-ai` | Aupulens AI Brain QA Workspace | `enterprise` | `true` (Active) | Primary QA target. All 9 ERP modules enabled. |
| `qa-isolated-target` | QA Tenant Isolation Co | `starter` | `false` (Disabled) | Negative isolation boundary. Sales & CRM only. |
| `default-tenant` | Pre-existing Tenant | Pre-existing | System default | **STRICTLY PROTECTED / UNTOUCHED**. Zero QA writes. |

---

## 2. QA Accounts & RBAC Matrix

All 11 QA accounts share the common temporary password stored locally on your machine in:
`d:\MWU aupulens\aupulens-erp\.env.qa-credentials.local` (Gitignored).

| # | Email Address | Display Name | Module Role (`role`) | Designation (`userRole`) | Target Tenant | Purpose in Test Suite |
|---|---|---|---|---|---|---|
| 1 | `sales@qa-brain.demo` | QA Sales Exec | `sales` | `sales-executive` | `qa-aupulens-ai` | Sales quotes, orders, customer lookup, draft quotes |
| 2 | `crm@qa-brain.demo` | QA CRM Specialist | `crm` | `crm-executive` | `qa-aupulens-ai` | Leads, deals, accounts, CRM tasks |
| 3 | `inventory@qa-brain.demo` | QA Inventory Officer | `inventory` | `inventory-manager` | `qa-aupulens-ai` | Stock levels, warehouses, stock adjustments |
| 4 | `purchasing@qa-brain.demo` | QA Purchasing Officer | `finance` | `accountant` | `qa-aupulens-ai` | Purchase orders under `/api/finance/purchase-orders` |
| 5 | `finance@qa-brain.demo` | QA Finance Controller | `finance` | `finance-manager` | `qa-aupulens-ai` | Chart of accounts, trial balance, journal entries |
| 6 | `hr@qa-brain.demo` | QA HR Lead | `hr` | `hr-manager` | `qa-aupulens-ai` | Departments, employee profiles, leave approvals |
| 7 | `pm@qa-brain.demo` | QA Project Manager | `project` | `project-manager` | `qa-aupulens-ai` | Project portfolio, task tracking, progress updates |
| 8 | `member@qa-brain.demo` | QA Project Member | `project` | `project-member` | `qa-aupulens-ai` | Restricted project member testing |
| 9 | `mfg@qa-brain.demo` | QA Mfg Engineer | `manufacturing` | `production-manager` | `qa-aupulens-ai` | BOM inspection, MO drafting and status updates |
| 10 | `admin@qa-brain.demo` | QA Admin User | `admin` | `admin` | `qa-aupulens-ai` | Full administration, user review, admin tasks |
| 11 | `admin@qa-isolated.demo` | QA Isolation Admin | `admin` | `admin` | `qa-isolated-target` | Isolation validation (AI Brain disabled) |

---

## 3. Seeded Entities Reference Catalog (75 Entities)

### A. Sales Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe53b9a22d1ee0cdc8b7` | `header.name` | Apex Industrial Solutions Pvt Ltd | Customer (GSTIN: `27AABCU9603R1ZM`, Pune) |
| `6ae5fe53b9a22d1ee0cdc8b8` | `header.name` | Apex Engineering Works | Customer (GSTIN: `27AABCA1234D1Z2`, Mumbai) |
| `6ae5fe53b9a22d1ee0cdc8b9` | `header.name` | Kaveri Polymers Ltd | Customer (GSTIN: `29AAACK1234E1Z3`, Bengaluru) |
| `6ae5fe53b9a22d1ee0cdc8ba` | `header.name` | Zenith Medical Instruments | Customer (GSTIN: `24AABCZ5678F1Z4`, Ahmedabad) |
| `6ae5fe53b9a22d1ee0cdc8bb` | `header.name` | Dormant Retailers LLP | Customer (Inactive / Dormant, Delhi) |
| `6ae5fe53b9a22d1ee0cdc8c2` | `quoteNumber` | `QT/2026/7001` | Quotation for Apex Industrial Solutions (₹94,400, Status: `sent`) |
| `6ae5fe53b9a22d1ee0cdc8c3` | `quoteNumber` | `QT/2026/7002` | Quotation for Kaveri Polymers Ltd (₹35,400, Status: `draft`) |
| `6ae5fe54b9a22d1ee0cdc8c4` | `header.name` | `SO/2026/5001` | Confirmed Sales Order for Apex Industrial Solutions (₹1,50,000, Status: `confirmed`) |

### B. CRM Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe54b9a22d1ee0cdc8cf` | `company_name` | Vanguard Solar Technologies | CRM Account (Energy/Renewables) |
| `6ae5fe55b9a22d1ee0cdc8d0` | `deal_name` | Solar Farm Inverter Deal | Opportunity: ₹15,00,000, Stage: `Proposal Sent` |
| `6ae5fe55b9a22d1ee0cdc8d1` | `lead_name` | Rohan Deshmukh | Lead: Status `New`, Priority `High` (Vanguard Solar) |
| `6ae5fe55b9a22d1ee0cdc8d2` | `lead_name` | Priya Nambiar | Lead: Status `Attempting Contact`, Priority `Medium` (Delta Logistics) |
| `6ae5fe55b9a22d1ee0cdc8d3` | `lead_name` | Amitabh Sen | Lead: Status `Qualified`, Priority `High` (Zenith Medical) |
| `6ae5fe55b9a22d1ee0cdc8d4` | `lead_name` | Vikram Singhania | Lead: Status `Nurture`, Priority `Low` (Singhania Steels) |
| `6ae5fe55b9a22d1ee0cdc8d5` | `lead_name` | Rahul Verma | Lead: Status `Disqualified`, Priority `Low` (Verma Exports) |
| `6ae5fe55b9a22d1ee0cdc8d6` | `title` | Send updated brochure to Rohan | CRM Task: Category `Send Proposal`, Priority `Medium`, Status `Pending` |

### C. Inventory Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe52b9a22d1ee0cdc8a8` | `warehouseCode` | `WH/MAIN` | Main Central Warehouse (Capacity: 10,000) |
| `6ae5fe52b9a22d1ee0cdc8a9` | `warehouseCode` | `WH/FGH` | Finished Goods Hub (Capacity: 5,000) |
| `6ae5fe52b9a22d1ee0cdc8aa` | `sku` | `PROD-STEEL-01` | Raw Material: Industrial Steel Tube (3m) — Stock: **25 units** |
| `6ae5fe52b9a22d1ee0cdc8ab` | `sku` | `PROD-BOLT-01` | Raw Material: High-Tensile Hex Bolt M12 — Stock: **120 units** |
| `6ae5fe52b9a22d1ee0cdc8ac` | `sku` | `PROD-LENS-01` | Component: Optical Grade Mineral Lens — Stock: **0 units** (Out of Stock) |
| `6ae5fe52b9a22d1ee0cdc8ad` | `sku` | `PROD-PIN-01` | Raw Material: Brass Pivot Pin 10mm — Stock: **50 units** |
| `6ae5fe52b9a22d1ee0cdc8ae` | `sku` | `PROD-BOX-01` | Consumable: Packaging Corrugated Box — Stock: **200 units** |
| `6ae5fe52b9a22d1ee0cdc8af` | `sku` | `PROD-RING-01` | Component: Silicone O-Ring Gasket — Stock: **0 units** (Zero stock fixture) |
| `6ae5fe52b9a22d1ee0cdc8b0` | `sku` | `PROD-PLA10` | Finished Good: Pilot Lens Assembly 10x |
| `6ae5fe52b9a22d1ee0cdc8b1` | `sku` | `SERV-INSTALL` | Service: Onsite Calibration & Setup (Non-stock service item) |

### D. Purchasing Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe53b9a22d1ee0cdc8bc` | `header.name` | Bharat Metals & Alloys | Supplier / Vendor (Pune) |
| `6ae5fe53b9a22d1ee0cdc8bd` | `header.name` | Precision Fasteners India | Supplier / Vendor (Rajkot) |
| `6ae5fe53b9a22d1ee0cdc8be` | `header.name` | Global Optics Corp | Supplier / Vendor (Germany / Import) |
| `6ae5fe54b9a22d1ee0cdc8c5` | `name` | `PO/2026/9001` | Approved PO: Bharat Metals (₹45,000, 20 steel tubes + 100 bolts, Status: `approved`) |
| `6ae5fe54b9a22d1ee0cdc8c6` | `name` | `PO/2026/9002` | Draft PO: Precision Fasteners (₹12,000, 1800 hex bolts, Status: `draft`) |

### E. Finance Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe54b9a22d1ee0cdc8c7` | `code` | `1001` | Asset/Cash: HDFC Current Bank Account (Active) |
| `6ae5fe54b9a22d1ee0cdc8c8` | `code` | `2001` | Liability/Payable: Accounts Payable (Active) |
| `6ae5fe54b9a22d1ee0cdc8c9` | `code` | `3001` | Expense: Office Rental Expense (Active) |
| `6ae5fe54b9a22d1ee0cdc8ca` | `code` | `3002` | Expense: Consulting & Professional Fees (Active) |
| `6ae5fe54b9a22d1ee0cdc8cb` | `code` | `4001` | Income: Product Sales Revenue (Active) |
| `6ae5fe54b9a22d1ee0cdc8cc` | `code` | `3099` | Expense: Legacy Freight Clearing (Inactive) |
| `6ae5fe54b9a22d1ee0cdc8cd` | `header.name` | `JE/2026/0001` | Balanced JE: Dr Rent Expense `3001` ₹45,000 / Cr HDFC `1001` ₹45,000 (Status: `posted`) |
| `6ae5fe54b9a22d1ee0cdc8ce` | `header.name` | `JE/2026/0002` | Balanced JE: Dr Consulting `3002` ₹12,000 / Cr AP `2001` ₹12,000 (Status: `draft`) |

### F. Human Resources (HR) Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe55b9a22d1ee0cdc8d7` | `code` | `ENG` | Department: Engineering |
| `6ae5fe55b9a22d1ee0cdc8d8` | `code` | `OPS` | Department: Operations |
| `6ae5fe55b9a22d1ee0cdc8d9` | `code` | `SALES` | Department: Sales & Marketing |
| `6ae5fe55b9a22d1ee0cdc8da` | `employeeCode` | `EMP001` | Meera Shah — Senior Optical Engineer (ENG, Casual: 5, Sick: 7) |
| `6ae5fe55b9a22d1ee0cdc8db` | `employeeCode` | `EMP002` | Kavita Nair — Operations Lead (OPS, Casual: 1, Sick: 5) |
| `6ae5fe55b9a22d1ee0cdc8dc` | `employeeCode` | `EMP003` | Arjun Kapoor — Production Supervisor (OPS, Casual: 10, Sick: 10) |
| `6ae5fe55b9a22d1ee0cdc8dd` | `employeeCode` | `EMP004` | Sunil Gavaskar — Sales Manager (SALES, Casual: 8, Sick: 8) |
| `6ae5fe55b9a22d1ee0cdc8de` | `employeeCode` | `EMP005` | Devika Pillai — HR Executive (ENG, Casual: 6, Sick: 6) |
| `6ae5fe56b9a22d1ee0cdc8df` | `reason` | Nov 15-17 casual leave | Pending Leave Request: Meera Shah (3 days casual, Status: `pending`) |

### G. Projects Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe56b9a22d1ee0cdc8e0` | `name` | Project Alpha: Solar Tracker Deployment | Budget ₹25,00,000, Progress: **20%**, Status: `in_progress`, Priority: `high` |
| `6ae5fe56b9a22d1ee0cdc8e1` | `name` | Project Beta: Cleanroom ISO Upgrade | Budget ₹10,00,000, Progress: **65%**, Status: `in_progress`, Priority: `medium` |
| `6ae5fe56b9a22d1ee0cdc8e2` | `name` | Project Gamma: Warehouse ERP Migration | Budget ₹5,00,000, Progress: **0%**, Status: `planning`, Priority: `low` |

### H. Manufacturing Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe56b9a22d1ee0cdc8e3` | `header.reference` | `BOM-PLA10-V1` | Bill of Materials for Pilot Lens Assembly (Steel Tube × 1, Hex Bolt × 4, Mineral Lens × 2) |
| `6ae5fe56b9a22d1ee0cdc8e4` | `header.name` | `MO/2026/0001` | Manufacturing Order: 5 units of `PROD-PLA10`, Status: `draft` / Demand |

### I. Administration Module
| Document ID | Key Field | Value / Identifier | Initial Status / Details |
|---|---|---|---|
| `6ae5fe56b9a22d1ee0cdc8e5` | `title` | Review ISO-9001 audit findings | Admin Task: Priority `High`, Status: `pending`, Category: `compliance` |
| `6ae5fe56b9a22d1ee0cdc8e6` | `title` | Renew software vendor licenses | Admin Task: Priority `Medium`, Status: `in_progress`, Category: `operations` |
