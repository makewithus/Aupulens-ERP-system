# AUPULENS ERP — COMPREHENSIVE SYSTEM DISCOVERY & PRODUCT ASSESSMENT
**Document Version:** 1.0.0  
**Audit Date:** November 9, 2026  
**Author:** Senior ERP Solution Architect & Product Strategy Consultant  
**Status:** Complete Forensic Discovery Audit (Read-Only)  
**Target Repository:** `aupulens-erp`

---

## 1. Executive Summary

### 1.1 System Overview
Aupulens ERP is a full-stack, multi-tenant enterprise resource planning (ERP) platform designed for mid-market and growing businesses. Built on Next.js 15 (App Router), React 18, TypeScript, and MongoDB (via Mongoose), the system is deployed both as a web application on Vercel and as a cross-platform desktop application via Electron.

The platform provides operational and financial capabilities spanning **Sales & Invoicing, CRM, Core Finance & Double-Entry Accounting, Inventory Management, Manufacturing, Human Resources, Projects, Visual Automation (Studio), Document Intelligence (OCR), and an integrated conversational AI Brain**.

### 1.2 Major Implemented Capabilities
- **True Double-Entry General Ledger:** Implemented in [`lib/accounting/posting.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/posting.ts) with strict debit-credit balancing, automated Chart of Accounts seeding ([`lib/accounting/coa-seeder.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/coa-seeder.ts)), and automated GL journal posting for sales invoices, customer payments, depreciation, and inventory movements.
- **Quote-to-Cash (Q2C) & Subscription Billing:** Complete lifecycle handling from Quotations ([`models/sales/SalesQuotation.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/SalesQuotation.ts)) to Sales Orders, Invoices, Delivery Challans, Payments, and Recurring Subscriptions with dunning rules ([`lib/sales/dunningEngine.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/sales/dunningEngine.ts)).
- **Dual-Model Inventory Architecture:** Clear segregation between commercial sales products ([`models/inventory/Product.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/Product.ts)) and physical warehouse-tracked inventory items ([`models/inventory/InventoryItem.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/InventoryItem.ts)), with Goods Received Not Invoiced (GRNI code `2200`) and COGS (`5100`) automated posting.
- **Enterprise Interactive Canvas Charting:** High-performance HTML5 2D Canvas charting in [`components/charts/TradingLineChart.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/charts/TradingLineChart.tsx) providing smooth multi-year historical exploration, mouse-wheel zoom, drag-to-pan, crosshairs with dynamic coordinate pills, timeframe presets (7D to 2Y), and Indian currency digit grouping.
- **Multi-Tenant SaaS Foundation:** Tenant isolation via `tenantId` indexed on all database models, plan entitlement resolution ([`lib/platform/entitlements/resolve.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/platform/entitlements/resolve.ts)), per-workspace feature flags, module gating in Edge middleware ([`middleware.ts`](file:///d:/MWU%20aupulens/aupulens-erp/middleware.ts)), and platform super-admin controls.
- **Integrated AI Brain with Guardrails:** Dual-engine architecture combining deterministic regex-based intent parsing ([`lib/ai/erpIntent.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/erpIntent.ts)) and model-based multi-turn planning ([`lib/ai/brain/planner.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/planner.ts)) with strict grounding validation ([`lib/ai/brain/grounding.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/grounding.ts)), tenant isolation, and mandatory confirmation for write operations.

### 1.3 Initial Strengths
1. **Modern Technology Foundation:** Next.js 15 App Router, React 18, Tailwind CSS v4, Lucide icons, Framer Motion, and React Flow provide a modern, snappy user interface far superior to traditional legacy ERPs.
2. **Indian Statutory Compliance Ready:** Native GSTIN validation ([`lib/tax/gstinValidator.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/tax/gstinValidator.ts)), 14,000+ HSN/SAC code lookup ([`lib/tax/hsnData.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/tax/hsnData.ts)), TDS/TCS calculation, GSTR-1/GSTR-3B report preparation, and e-invoicing credential models.
3. **Double-Entry Financial Integrity:** Unlike light CRM tools that masquerade as ERPs, Aupulens features automated journal postings tied to transactions with transaction-locking period controls ([`lib/accounting/transactionLock.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/transactionLock.ts)).
4. **Data Portability & Digital Twin:** Native migration suite for legacy ERP imports ([`lib/migration/`](file:///d:/MWU%20aupulens/aupulens-erp/lib/migration/)) and an interactive cash-flow delay simulator ([`lib/twin/cashflow.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/twin/cashflow.ts)).

### 1.4 Major Areas Requiring Investigation & Improvement
1. **Graph Interaction Inconsistency:** While `TradingLineChart.tsx` provides high-tier Canvas interactivity, many dashboard and module charts (e.g. `DashboardCharts.tsx`, `CanvasCharts.tsx`) use simpler canvas or static cards lacking crosshairs, pan/zoom, or timeframe toggles.
2. **Procurement Data Model Decoupling:** In [`models/finance/PurchaseOrder.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/PurchaseOrder.ts), suppliers are referenced to `Customer` (adopting Odoo's `res.partner` pattern), while an independent `models/admin/Vendor.ts` model exists. This dual-concept has created orphaned references in test seeds.
3. **Workflow Automation Execution Depth:** Aupulens Studio (`app/studio`, `models/studio/Workflow.ts`) has an attractive React Flow builder, but currently only supports 4 event triggers and basic notification/webhook actions.
4. **Multi-Step AI Autonomy:** The AI Brain currently plans single or sequential user-confirmed steps (`MAX_PLAN_STEPS = 6`). Autonomous multi-step orchestration (e.g., automatically detecting stock deficit, selecting vendor, generating PO, sending email) is not yet supported.

### 1.5 Scope and Limitations of the Audit
- **Audit Type:** 100% Read-Only static code analysis, structural schema review, and architecture inspection.
- **Constraints Respected:** Zero application code modified; zero database writes, zero external AI invocations; zero destructive git commands.
- **Limitations:** Does not replace dynamic browser testing under real production concurrency or actual third-party payment gateway callbacks (Razorpay/Stripe live credentials).

---

## 2. Application Architecture

```mermaid
graph TD
    Client[Web Browser / Electron Desktop] --> CDN[Vercel Edge Network / Middleware]
    CDN --> EdgeAuth[Edge Auth & Rate Limiting]
    CDN --> ModuleGate[Module Gating & Tier Cache]
    ModuleGate --> AppRouter[Next.js 15 App Router]
    
    subgraph Frontend Layer
        AppRouter --> Pages[Module Pages: Sales, CRM, Finance, Inventory, HR, Mfg]
        Pages --> Charts[Canvas & Recharts Engine: TradingLineChart]
        Pages --> AISidebar[AI Copilot Sidebar]
    end
    
    subgraph API & Services Layer
        AppRouter --> API[REST API Handlers: /api/*]
        API --> AIEngine[AI Brain: erpAssistant, erpIntent, planner]
        API --> AccountingEngine[Double-Entry GL Engine]
        API --> Q2CEngine[Quote-to-Cash & Subscription Engine]
        API --> TaxEngine[GST / HSN Tax Engine]
    end
    
    subgraph Database Layer
        API --> Mongoose[Mongoose ODM 8.24]
        Mongoose --> MongoDB[(MongoDB 6.21 Multi-Tenant Replica Set)]
    end
```

### 2.1 Technology Stack

| Layer | Technologies / Libraries | Code Evidence |
|---|---|---|
| **Core Framework** | Next.js 15.5.18 (App Router), React 18.3.1, TypeScript 5 | [`package.json#L99-L100`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L99-L100) |
| **Desktop Wrapper** | Electron 39.0.0, Electron-builder 26.0.12 | [`package.json#L137-L138`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L137-L138) |
| **Database** | MongoDB 6.21.0, Mongoose 8.24.0 | [`package.json#L98-L99`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L98-L99) |
| **Authentication** | NextAuth.js v5 beta (`next-auth: ^5.0.0-beta.31`), `jose: ^6.2.3`, `bcryptjs` | [`package.json#L101`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L101) |
| **State Management** | Zustand 5.0.8, React Hook Form 7.65.0, Zod 4.1.12 | [`package.json#L124`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L124) |
| **UI Components** | Tailwind CSS v4, Radix UI Primitives, Lucide React, Framer Motion 12 | [`package.json#L69-L80`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L69-L80) |
| **Visual Charts** | HTML5 2D Canvas (Custom TradingLineChart), Recharts 3.3.0, Three.js 0.185 | [`components/charts/TradingLineChart.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/charts/TradingLineChart.tsx) |
| **Workflow Graphs** | `@xyflow/react: ^12.11.2` (React Flow) | [`package.json#L83`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L83) |
| **Document Processing** | `pdf-lib`, `pdf-parse`, `exceljs`, `xlsx`, `mammoth` (DOCX), `@json2csv` | [`package.json#L90`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L90) |
| **Testing** | Vitest 4.1.8 | [`package.json#L143`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L143) |

### 2.2 Multi-Tenancy and Authorization Architecture
1. **Tenant Scoping:** All domain documents enforce `tenantId: { type: String, required: true, index: true }`. Cross-tenant queries are blocked at both the route handler and database abstraction layer.
2. **Edge Middleware Gating ([`middleware.ts#L4-L16`](file:///d:/MWU%20aupulens/aupulens-erp/middleware.ts#L4-L16)):**
   - Resolves tenant subscriptions and enabled modules via `/api/internal/org-tier`.
   - Uses an in-memory cache with stale-while-revalidate and request coalescing (`createOrgTierCache` in [`lib/middleware/orgTierCache.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/middleware/orgTierCache.ts)) to eliminate edge-to-database cold hop latency.
3. **Session Timeout & Activity Sync:** Shared across browser tabs via `localStorage` event broadcasting ([`lib/auth/sessionActivity.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/auth/sessionActivity.ts)) with an active AI stream keep-alive capped at 5 minutes ([`components/dashboard/AiSidebar.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/dashboard/AiSidebar.tsx)).
4. **Role-Based Access Control (RBAC):**
   - Core roles: `admin`, `sales`, `finance`, `inventory`, `hr`, `manufacturing`, `super_admin`.
   - Granular CRM permissions in [`lib/crm/rbac.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/crm/rbac.ts) covering view, create, edit, delete per entity (`lead.view`, `lead.delete`, etc.).

---

## 3. Complete ERP Module Inventory

| Module Code | Module Name | Business Purpose | Key Capabilities | Code Evidence Status |
|---|---|---|---|---|
| **DSH** | Dashboard & Analytics | Executive overview, operational metrics, interactive trend analysis | KPI stat cards, multi-timespan financial & order graphs, revenue breakdown | **IMPLEMENTED — CODE VERIFIED** |
| **SAL** | Sales & Invoicing | Quote-to-Cash, order fulfillment, billing, subscriptions, delivery | Quotes, sales orders, delivery challans, invoices, payments, subscriptions, e-invoicing | **IMPLEMENTED — CODE VERIFIED** |
| **CRM** | Customer Relationship Mgmt | Lead acquisition, sales pipeline, account/contact tracking, customer service | Leads, Accounts, Contacts, Opportunities, Pipeline trend analysis, Cases/SLA, Campaigns | **IMPLEMENTED — CODE VERIFIED** |
| **FIN** | Finance & Accounting | Statutory double-entry accounting, ledger, financial statements, taxes | Chart of accounts, journal entries, balance sheet, P&L, trial balance, GST, bank rec, assets | **IMPLEMENTED — CODE VERIFIED** |
| **INV** | Inventory Management | Physical warehouse stock tracking, movements, batch control, valuation | Stock levels, stock moves, goods receipts, deliveries, internal transfers, batch expiry | **IMPLEMENTED — CODE VERIFIED** |
| **PRC** | Procurement | Supplier lifecycle, purchase orders, vendor billing | Purchase orders, supplier pricing, approval flows, 3-way matching support | **IMPLEMENTED — CODE VERIFIED** |
| **MFG** | Manufacturing | Production planning, bill of materials, assembly execution | BOM, Item BOM, manufacturing orders, work orders, material reservations, QC inspection | **IMPLEMENTED — CODE VERIFIED** |
| **LOG** | Logistics & Global Trade | Shipping, customs, freight forwarding | Air freight, customs clearances, shipment tracking, freight providers, HS codes | **PARTIALLY IMPLEMENTED** |
| **HRM** | Human Resources & Payroll | Workforce administration, attendance, leave, compensation | Employee directory, attendance, leave requests, salary structure, payroll generation | **IMPLEMENTED — CODE VERIFIED** |
| **PRJ** | Project Management | Project delivery, task execution, progress monitoring | Projects, task allocation, priority, progress tracking, member assignment | **IMPLEMENTED — CODE VERIFIED** |
| **STU** | Aupulens Studio | Low-code visual workflow automation | Visual React Flow builder, manual & event triggers, webhooks, notifications | **PARTIALLY IMPLEMENTED** |
| **DOC** | Document Intelligence | Automated document extraction and OCR | PDF/DOCX text parsing, AI invoice attribute extraction, duplicate check, bill creation | **IMPLEMENTED — CODE VERIFIED** |
| **TWN** | Digital Business Twin | Financial simulation & dependency graph | Cash-flow delay simulator, node-based business entity dependency graph | **IMPLEMENTED — CODE VERIFIED** |
| **MIG** | Data Migration Engine | Legacy ERP migration (Zoho, Odoo, Tally, CSV) | Multi-entity schema mapping, duplicate resolution, AI-assisted data repair, batch import | **IMPLEMENTED — CODE VERIFIED** |
| **PLT** | SaaS Platform Administration | Multi-tenant SaaS management, plans, audit, security | Tenant provisioning, plan features, usage billing, platform audit logs, TOTP MFA | **IMPLEMENTED — CODE VERIFIED** |
| **BRA** | AI Brain & Copilot | Enterprise AI pair-programmer & operational assistant | Natural language query, multi-turn plan proposals, grounded responses, audit logging | **IMPLEMENTED — CODE VERIFIED** |

---

## 4. Detailed Module Assessments

### 4.1 Sales Management (SAL)
- **Business Purpose:** Manages end-to-end customer sales, pricing, fulfillment documentation, and recurring revenue.
- **Frontend References:**
  - Quotations: [`app/sales/quotes/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/quotes/page.tsx), [`app/sales/quotes/[id]/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/quotes/[id]/page.tsx)
  - Sales Orders: [`app/sales/sales-orders/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/sales-orders/page.tsx)
  - Invoices: [`app/sales/invoices/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/invoices/page.tsx), [`app/sales/invoices/[id]/edit/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/invoices/[id]/edit/page.tsx)
  - Subscriptions: [`app/sales/subscriptions/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/subscriptions/page.tsx)
  - Delivery Challans: [`app/sales/delivery-challans/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/sales/delivery-challans/page.tsx)
- **Backend APIs:**
  - [`app/api/sales/quotes/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/sales/quotes/route.ts), [`app/api/sales/invoices/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/sales/invoices/route.ts), [`app/api/sales/sales-orders/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/sales/sales-orders/route.ts)
  - Conversion route: [`app/api/sales/quotes/[id]/convert/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/sales/quotes/[id]/convert/route.ts)
- **Database Models:**
  - [`models/sales/SalesQuotation.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/SalesQuotation.ts), [`models/sales/SaleOrder.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/SaleOrder.ts), [`models/sales/SalesInvoice.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/SalesInvoice.ts), [`models/sales/Customer.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/Customer.ts), [`models/sales/Subscription.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/Subscription.ts)
- **Business Workflows:**
  - **Quote-to-Invoice Conversion:** Atomically converts quote to invoice, sets lock state (`isConverting`), validates calculations ([`lib/sales/invoiceMath.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/sales/invoiceMath.ts)), and posts to General Ledger ([`lib/accounting/salesInvoicePosting.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/salesInvoicePosting.ts)).
  - **Automated Dunning:** Evaluates overdue invoices, applies escalation templates, and tracks collection status ([`lib/sales/dunningEngine.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/sales/dunningEngine.ts)).
- **Current Limitations:**
  - Partial shipment / backorder split logic on Sales Orders is not fully automated; requires manual delivery challan creation.
- **Improvement Opportunities:**
  - Implement customer credit limits check prior to confirming Sales Orders.
  - Add native multi-currency exchange rate lock at the time of quotation.

---

### 4.2 CRM & Pipeline Management (CRM)
- **Business Purpose:** Lead tracking, customer lifecycle management, deal pipeline forecasting, and support cases.
- **Frontend References:**
  - Pipeline Board: [`app/crm/pipeline/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/pipeline/page.tsx)
  - Opportunities: [`app/crm/opportunities/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/opportunities/page.tsx)
  - Leads: [`app/crm/leads/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/leads/page.tsx), [`app/crm/leads/[id]/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/leads/[id]/page.tsx)
  - Support & SLA: [`app/crm/support/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/support/page.tsx), [`app/crm/support/sla/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/crm/support/sla/page.tsx)
- **Backend APIs:**
  - [`app/api/crm/leads/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/crm/leads/route.ts), [`app/api/crm/opportunities/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/crm/opportunities/route.ts), [`app/api/crm/cases/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/crm/cases/route.ts)
- **Database Models:**
  - [`models/crm/Lead.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/crm/Lead.ts), [`models/crm/Opportunity.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/crm/Opportunity.ts), [`models/crm/Account.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/crm/Account.ts), [`models/crm/Contact.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/crm/Contact.ts), [`models/crm/Case.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/crm/Case.ts)
- **Business Workflows:**
  - **Lead Conversion:** Converts Lead into Contact, Account, and Opportunity simultaneously.
  - **Pipeline Forecasting:** Aggregates weighted deal values across 9 stages (`Prospecting` through `Negotiation`) and dynamically computes pipeline trends in [`lib/crm/pipelineEngine.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/crm/pipelineEngine.ts).
- **Current Limitations:**
  - Email synchronization with external mailboxes (IMAP/Gmail/Outlook) is absent; communications must be logged manually or via webhook.
- **Improvement Opportunities:**
  - Two-way email sync and calendar integration for client meetings.
  - AI deal win-probability scoring based on historical win/loss factors.

---

### 4.3 Finance & Accounting (FIN)
- **Business Purpose:** Statutory double-entry bookkeeping, general ledger, tax accounting, and financial reporting.
- **Frontend References:**
  - Chart of Accounts: [`app/finance/accounting/chart-of-accounts/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/accounting/chart-of-accounts/page.tsx)
  - Journal Entries: [`app/finance/accounting/journal-entries/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/accounting/journal-entries/page.tsx)
  - Balance Sheet & P&L: [`app/finance/accounting/balance-sheet/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/accounting/balance-sheet/page.tsx), [`app/finance/accounting/profit-loss/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/accounting/profit-loss/page.tsx)
  - Bank Reconciliation: [`app/finance/accounting/bank-reconciliation/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/accounting/bank-reconciliation/page.tsx)
- **Backend APIs:**
  - [`app/api/accounting/accounts/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/accounting/accounts/route.ts), [`app/api/accounting/posted-journal-report/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/accounting/posted-journal-report/route.ts), [`app/api/finance/bills/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/finance/bills/route.ts)
- **Database Models:**
  - [`models/finance/Account.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/Account.ts), [`models/finance/JournalEntry.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/JournalEntry.ts), [`models/finance/Invoice.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/Invoice.ts) (Vendor Bills), [`models/finance/Asset.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/Asset.ts), [`models/finance/BankStatement.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/BankStatement.ts)
- **Business Workflows:**
  - **Strict Double-Entry Posting:** Validates that total debits equal total credits within `POSTING_EPSILON` (`0.005`) before committing any journal entry ([`lib/accounting/posting.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/posting.ts)).
  - **Transaction Locking:** Blocks any new journal entries or edits dated prior to the configured lock date ([`lib/accounting/transactionLock.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/transactionLock.ts)).
  - **Fixed Asset Straight-Line Depreciation:** Generates automated monthly depreciation journal entries ([`lib/accounting/depreciation.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/depreciation.ts)).
- **Current Limitations:**
  - Live open banking feed APIs (e.g. Plaid / Yodlee / Setu) are modeled via [`models/finance/BankFeedProvider.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/BankFeedProvider.ts), but actual live connection relies on OFX/CSV/Excel upload.
- **Improvement Opportunities:**
  - Automated recurring journal entries (e.g. prepaid expenses, rent amortization).
  - Cash flow statement generation according to AS-3 / Ind AS 7 guidelines.

---

### 4.4 Inventory Management (INV)
- **Business Purpose:** Multi-warehouse stock tracking, stock valuation, movements, reordering, and batch expiry.
- **Frontend References:**
  - Inventory Dashboard: [`app/inventory/dashboard/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/dashboard/page.tsx)
  - Analytics & Interactive Timeline: [`app/inventory/analytics/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/analytics/page.tsx)
  - Stock & Stock Moves: [`app/inventory/stock/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/stock/page.tsx), [`app/inventory/stock-moves/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/stock-moves/page.tsx)
  - Operations (Receipts, Deliveries, Returns): [`app/inventory/operations/receipts/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/operations/receipts/page.tsx)
- **Backend APIs:**
  - [`app/api/inventory/stock/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/inventory/stock/route.ts), [`app/api/inventory/summary/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/inventory/summary/route.ts), [`app/api/inventory/stock-moves/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/inventory/stock-moves/route.ts)
- **Database Models:**
  - [`models/inventory/Product.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/Product.ts), [`models/inventory/InventoryItem.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/InventoryItem.ts), [`models/inventory/Stock.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/Stock.ts), [`models/inventory/StockMove.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/StockMove.ts), [`models/inventory/Warehouse.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/Warehouse.ts), [`models/inventory/Batch.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/inventory/Batch.ts)
- **Business Workflows:**
  - **Shared Summary Metrics:** Unified metric calculation via [`lib/inventory/summaryMetrics.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/inventory/summaryMetrics.ts) ensuring dashboard cards, inventory analytics, and AI Brain report identical counts and valuation.
  - **Batch & Expiry Control:** Tracks batch number, lot number, manufacture date, expiry date, and warehouse location.
- **Current Limitations:**
  - Barcode / QR scanner mobile app interface is not packaged as a standalone handheld scanner screen.
  - Landed cost distribution (adding freight and customs into item cost) is not automated.
- **Improvement Opportunities:**
  - Landed Cost Vouchers to revalue inventory on incoming international shipments.
  - FIFO / Weighted Average automated stock valuation selection per product category.

---

### 4.5 Procurement (PRC)
- **Business Purpose:** Supplier management, purchase requisition, purchase orders, approval chains, and vendor bill matching.
- **Frontend References:**
  - Purchase Orders: [`app/finance/purchase-orders/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/purchase-orders/page.tsx)
  - Vendor Bills: [`app/finance/bills/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/finance/bills/page.tsx)
- **Backend APIs:**
  - [`app/api/finance/purchase-orders/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/finance/purchase-orders/route.ts), [`app/api/finance/bills/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/finance/bills/route.ts)
- **Database Models:**
  - [`models/finance/PurchaseOrder.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/PurchaseOrder.ts), [`models/finance/Invoice.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/Invoice.ts), [`models/admin/Vendor.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/admin/Vendor.ts)
- **Business Workflows:**
  - **PO Creation & Approval:** Supports Draft, Pending Approval, Approved, and Posted status states.
  - **Goods Receipt Coupling:** Purchase order lines track `productQty`, `receivedQty`, and `billedQty` for 3-way matching.
- **Current Limitations:**
  - Dual supplier storage: `PurchaseOrder.partnerId` references `Customer` (Odoo `res.partner` style), while `models/admin/Vendor.ts` exists independently. This creates potential confusion for admins and data migration scripts.
- **Improvement Opportunities:**
  - Unify supplier master data under a clean Partner/Vendor architecture.
  - Automated 3-way matching validation: block bill payment if `billedQty > receivedQty`.

---

### 4.6 Manufacturing & Production (MFG)
- **Business Purpose:** Discrete manufacturing, multi-level BOMs, manufacturing orders, component consumption, and production scheduling.
- **Frontend References:**
  - Manufacturing Orders: [`app/manufacturing/manufacturing/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/manufacturing/manufacturing/page.tsx)
  - BOMs: [`app/manufacturing/bom/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/manufacturing/bom/page.tsx)
  - Raw Items: [`app/manufacturing/items/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/manufacturing/items/page.tsx)
  - Logistics / Trade: [`app/manufacturing/air-freight/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/manufacturing/air-freight/page.tsx), [`app/manufacturing/customs-clearance/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/manufacturing/customs-clearance/page.tsx)
- **Backend APIs:**
  - [`app/api/manufacturing/manufacturing/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/manufacturing/manufacturing/route.ts), [`app/api/manufacturing/bom/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/manufacturing/bom/route.ts)
- **Database Models:**
  - [`models/manufacturing/ManufacturingOrder.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/manufacturing/ManufacturingOrder.ts), [`models/manufacturing/BillOfMaterial.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/manufacturing/BillOfMaterial.ts), [`models/manufacturing/ItemBOM.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/manufacturing/ItemBOM.ts), [`models/manufacturing/AirFreight.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/manufacturing/AirFreight.ts)
- **Business Workflows:**
  - **Plan-to-Produce:** Tracks demand source (sales order, forecast, manual), creates material reservation snapshots, logs material issue, and records quality inspection (passed/failed with defect rate).
- **Current Limitations:**
  - Work center capacity planning (machine hours, operator availability, OEE) is modeled in data schemas but lacks interactive Gantt-chart visual scheduling.
- **Improvement Opportunities:**
  - Visual Gantt chart for manufacturing line scheduling.
  - Subcontracting / Job-work order workflow (outward processing of raw materials to third-party vendors).

---

### 4.7 Human Resources & Payroll (HRM)
- **Business Purpose:** Employee master data, daily attendance, leave approvals, salary structure, and monthly payroll calculation.
- **Frontend References:**
  - Employees: [`app/hr/employees/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/hr/employees/page.tsx)
  - Attendance: [`app/hr/attendance/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/hr/attendance/page.tsx)
  - Leave Requests: [`app/hr/leave/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/hr/leave/page.tsx)
  - Payroll: [`app/hr/payroll/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/hr/payroll/page.tsx)
- **Backend APIs:**
  - [`app/api/hr/employees/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/hr/employees/route.ts), [`app/api/hr/leave/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/hr/leave/route.ts), [`app/api/hr/payroll/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/hr/payroll/route.ts)
- **Database Models:**
  - [`models/hr/Employee.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/hr/Employee.ts), [`models/hr/Attendance.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/hr/Attendance.ts), [`models/hr/LeaveRequest.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/hr/LeaveRequest.ts), [`models/hr/Payroll.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/hr/Payroll.ts)
- **Business Workflows:**
  - **Indian Payroll Structure:** Basic, HRA, DA, Special Allowance, PF deduction, ESI, Professional Tax (PT), and TDS withholding.
  - **Leave Management:** Entitlement balances (casual, sick, earned) decremented on manager approval.
- **Current Limitations:**
  - Employee self-service portal is within the main app role structure rather than a dedicated mobile-friendly employee kiosk.
  - Biometric device direct webhook ingestion is not pre-packaged.
- **Improvement Opportunities:**
  - Direct salary payout integration (RazorpayX / ICICI Bank automated NEFT batch file export).
  - Automated Form 16 / tax computation generation.

---

### 4.8 Projects & Task Operations (PRJ)
- **Business Purpose:** Customer and internal project tracking, milestones, task assignments, and progress.
- **Frontend References:**
  - Project List: [`app/projects/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/projects/page.tsx)
  - Project Detail: [`app/projects/[id]/page.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/app/projects/[id]/page.tsx)
- **Backend APIs:**
  - [`app/api/projects/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/projects/route.ts), [`app/api/projects/[id]/route.ts`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/projects/[id]/route.ts)
- **Database Models:**
  - [`models/shared/Project.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/shared/Project.ts), [`models/admin/Task.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/admin/Task.ts)
- **Current Limitations:**
  - Does not currently link project tasks directly to billable hours on sales invoices (time-and-materials billing).
- **Improvement Opportunities:**
  - Timesheet logging component with direct "Bill to Client" invoice generator.
  - Project milestone revenue recognition integration with Finance.

---

## 5. Cross-Module Workflows

The true power of an ERP lies in seamless data flows across modules without duplicate data entry.

```mermaid
sequenceDiagram
    autonumber
    actor Customer as Customer / Sales Rep
    participant CRM as CRM Module
    participant Sales as Sales Module
    participant Inventory as Inventory Module
    participant Finance as Finance & GL

    Customer->>CRM: Create Lead & Convert to Opportunity
    CRM->>Sales: Generate Quotation from Opportunity
    Sales->>Customer: Send Quote (Public Link / PDF)
    Customer->>Sales: Approve Quotation
    Sales->>Sales: Convert Quote to Sales Order
    Sales->>Inventory: Trigger Delivery Challan / Stock Move
    Inventory->>Inventory: Deduct Warehouse Stock
    Inventory->>Finance: Post Journal Entry (Debit COGS 5100, Credit Inventory 1300)
    Sales->>Finance: Generate Sales Invoice
    Finance->>Finance: Post Journal Entry (Debit AR 1200, Credit Revenue 4100, Credit GST 2160)
    Customer->>Finance: Record Payment (Bank / Cash)
    Finance->>Finance: Reconcile AR & Post Bank Journal Entry
```

### Verified Cross-Module Chains:
1. **Quote to Cash to GL (Verified):**
   - [`lib/sales/quoteInvoice.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/sales/quoteInvoice.ts) bridges `SalesQuotation` → `SalesInvoice` → `postSalesInvoiceJournal()` in [`lib/accounting/salesInvoicePosting.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/salesInvoicePosting.ts).
   - Generates double-entry accounting records with accurate accounts receivable, revenue, and tax liabilities.
2. **Procurement to Inventory to GL (Verified):**
   - Purchase Orders (`models/finance/PurchaseOrder.ts`) link to incoming Goods Receipts (`app/api/inventory/operations/receipts`).
   - Stock moves trigger [`lib/accounting/inventory.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/inventory.ts) posting to Inventory Asset (`1300`) and GRNI (`2200`).
3. **Document Intelligence to Accounts Payable (Verified):**
   - Ingests supplier invoice PDF via [`lib/docIntel/extractor.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/docIntel/extractor.ts), runs duplicate check ([`lib/docIntel/duplicateCheck.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/docIntel/duplicateCheck.ts)), and creates draft vendor bill via [`lib/docIntel/billCreate.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/docIntel/billCreate.ts).

---

## 6. Dashboard and Graph Assessment

### 6.1 The Benchmark: `TradingLineChart.tsx`
The client specifically noted the high quality of Aupulens' existing interactive stock graph. Static inspection reveals that this capability is implemented in [`components/charts/TradingLineChart.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/charts/TradingLineChart.tsx) (1,263 lines of production TypeScript).

#### Key Interaction Patterns of `TradingLineChart`:
1. **Direct HTML5 2D Canvas Engine:** Bypasses heavy DOM charting overhead; renders thousands of data points at 60 FPS using `devicePixelRatio` scaling.
2. **Interactive Coordinate Tracking:**
   - Dual dashed crosshairs (vertical and horizontal) track cursor position.
   - **Right-side dynamic Y-axis value pill:** Highlights the exact monetary/quantity value at the cursor height.
   - **Bottom dynamic X-axis date pill:** Highlights the exact date of the data point.
   - Halo-glow dot marker snaps to the nearest point on the line.
3. **Multi-Horizon Timeframe Controls:** Preset buttons for `7D`, `14D`, `30D`, `90D`, `180D`, `1Y`, `ALL (730D)` plus a custom day input form.
4. **Deep Interactive Zoom & Pan:**
   - **Mouse wheel zooming:** Zooms into specific weekly or daily clusters.
   - **Click & drag panning:** Allows navigating historical timelines smoothly.
5. **Top Summary Statistics Bar:** Displays current point value, absolute difference from previous period, percentage change, plus aggregated period metrics (Total, Average, Peak).
6. **Indian Financial Formatting:** Formats numbers dynamically into Crores (`Cr`), Lakhs (`L`), Thousands (`K`), and Rupee (`₹`) denominations.
7. **Theme Awareness:** Full contrast support for dark and light modes across 8 color themes (`purple`, `emerald`, `electric-blue`, `amber`, `red`, etc.).

### 6.2 Comparison with Other Graphs in Aupulens

| Graph Location | Implementation | Current Interactions | Gap vs. TradingLineChart | Recommended Enhancement |
|---|---|---|---|---|
| **Inventory Order Trends** ([`app/inventory/analytics/page.tsx#L538`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/analytics/page.tsx#L538)) | `<TradingLineChart>` | Full pan, zoom, timeframe presets, crosshairs | None (Reference implementation) | Baseline benchmark |
| **Admin Revenue Trend** ([`components/admin/DashboardCharts.tsx#L114`](file:///d:/MWU%20aupulens/aupulens-erp/components/admin/DashboardCharts.tsx#L114)) | Canvas (Custom `RevenueCanvas`) | Basic hover tooltip, fixed 6-month scale | No zoom, no pan, fixed 6-month window, no custom days input | Migrate to `TradingLineChart` with `currencyPrefix="₹"` |
| **Admin Order Activity** ([`components/admin/DashboardCharts.tsx#L106`](file:///d:/MWU%20aupulens/aupulens-erp/components/admin/DashboardCharts.tsx#L106)) | Canvas (Custom `OrdersCanvas`) | Hover bar highlight | No zoom, fixed scale, no period stats bar | Upgrade to interactive bar/line with zoom |
| **CRM Pipeline Trend** ([`components/crm/PipelineTrendChart.tsx#L627`](file:///d:/MWU%20aupulens/aupulens-erp/components/crm/PipelineTrendChart.tsx#L627)) | `<TradingLineChart>` (Overview Mode) | Full pan, zoom, timeframe presets | Detailed stage breakdown uses separate static bars | Harmonize stage toggle pills directly onto the Canvas |
| **Inventory Warehouse Utilization** ([`app/inventory/analytics/page.tsx#L463`](file:///d:/MWU%20aupulens/aupulens-erp/app/inventory/analytics/page.tsx#L463)) | `CanvasBarChart` ([`components/inventory/CanvasCharts.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/inventory/CanvasCharts.tsx)) | Segmented brick bars, hover tooltip | No timeframe filter, static bar heights | Add interactive threshold markers |
| **Finance Visualizations** ([`components/finance/FinanceVisualization.tsx`](file:///d:/MWU%20aupulens/aupulens-erp/components/finance/FinanceVisualization.tsx)) | Recharts (`ResponsiveContainer`, `LineChart`) | Standard Recharts tooltips | Inconsistent look & feel compared to custom Canvas; lacks dynamic axis pills | Standardize on `TradingLineChart` for all financial time series |

---

## 7. AI Brain Capability Assessment

### 7.1 Architecture & Guardrail Pipeline
The Aupulens AI Brain is not an unconstrained LLM chatbot. It operates through a deterministic guardrail and planning pipeline:

```mermaid
graph TD
    UserQuery[User Natural Language Query] --> Deterministic{Deterministic Intent Parser: erpIntent.ts}
    
    Deterministic -->|Restricted Action / Known Refusal| RefusalMsg[Server Refusal: B06 Salary, B16 Journals, B27 Cross-Tenant]
    Deterministic -->|Authoritative Summary Query| SumTool[Direct Tool Execution: pipeline_summary, inventory_summary]
    Deterministic -->|Complex Query / Modification| BrainCheck{isBrainEnabled & ai_brain Flag?}
    
    BrainCheck -->|No| LegacyRouter[Legacy Record Search: ai-memory-query]
    BrainCheck -->|Yes| Planner[Model-Based Planner: lib/ai/brain/planner.ts]
    
    Planner --> ToolSpecs[Filtered Tool Catalogue: moduleRoles & RBAC]
    ToolSpecs --> LLMRound[LLM Multi-Turn Tool Call: max 3 rounds]
    LLMRound --> ReadTools[Execute Read Tools: crm_lookup, sales_lookup, etc.]
    ReadTools --> LLMRound
    
    LLMRound --> Grounding[Grounding Engine: lib/ai/brain/grounding.ts]
    Grounding -->|Ungrounded Figures Detected| FallbackTool[Replace with Authoritative Tool Reply]
    Grounding -->|Grounded & Safe| FinalReply[Format Indian Rupee & Return Answer]
    
    LLMRound -->|Write Actions Proposed| PlanBuilder[Build User Plan: AiCommandProposal]
    PlanBuilder --> UserConfirm[Present Plan with 'Shall I proceed?' & Buttons]
    UserConfirm -->|Confirmed| Executor[Atomic Executor: lib/ai/brain/executor.ts]
    Executor --> AuditLog[Write ActivityLog Entry: lib/ai/brain/audit.ts]
```

### 7.2 AI Capability Matrix by ERP Module

| ERP Module | Q&A / Search | Record Lookup | Aggregations & Totals | Create Record | Update Record | Delete Record | Multi-Step Plan | Verified Code Evidence |
|---|---|---|---|---|---|---|---|---|
| **Sales** | ✅ YES | ✅ YES | ✅ YES (`sales_lookup`) | ✅ YES (`create_customer`, `create_quote`) | ⚠️ Partial (`confirm_quote`) | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/sales.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/sales.ts) |
| **CRM** | ✅ YES | ✅ YES | ✅ YES (`pipeline_summary`) | ✅ YES (`create_lead`, `create_opportunity`) | ✅ YES (`update_lead`) | ✅ YES (`remove_lead` soft-delete) | ✅ YES | [`lib/ai/brain/modules/crm.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/crm.ts) |
| **Finance** | ✅ YES | ✅ YES | ✅ YES (`finance_position`, `purchase_order_summary`) | ✅ YES (`create_purchase_order`, `create_journal_entry`) | ❌ Blocked | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/finance.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/finance.ts) |
| **Inventory** | ✅ YES | ✅ YES | ✅ YES (`inventory_summary`) | ✅ YES (`create_receipt`) | ✅ YES (`qc_receipt`) | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/inventory.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/inventory.ts) |
| **Manufacturing** | ✅ YES | ✅ YES | ✅ YES (`manufacturing_lookup`) | ✅ YES (`create_production_order`) | ❌ Blocked | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/manufacturing.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/manufacturing.ts) |
| **HR** | ✅ YES | ✅ YES | ✅ YES (`hr_summary`) | ✅ YES (`request_leave`) | ❌ Blocked | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/hr.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/hr.ts) |
| **Projects** | ✅ YES | ✅ YES | ✅ YES (`project_lookup`) | ✅ YES (`create_project`) | ✅ YES (`update_project_status`) | ❌ Blocked | ✅ YES | [`lib/ai/brain/modules/projects.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/projects.ts) |
| **Admin** | ✅ YES | ✅ YES | ✅ YES (`admin_lookup`) | ❌ Blocked | ❌ Blocked | ❌ Blocked | ❌ N/A | [`lib/ai/brain/modules/admin.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/modules/admin.ts) |

---

## 8. Reliability and Baseline Observations

### 8.1 Key Reliability Findings
1. **Timezone Harmonization (`reportDate.ts`):** Aupulens previously suffered from UTC vs IST date shifts on Vercel preview environments where midnight transactions shifted dates. This was systematically solved via [`lib/accounting/reportDate.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/accounting/reportDate.ts) enforcing IST business boundaries across AI and report queries.
2. **Double-Click Conversion Race Condition Guard:** In [`lib/sales/quoteInvoice.ts#L56-L60`](file:///d:/MWU%20aupulens/aupulens-erp/lib/sales/quoteInvoice.ts#L56-L60), an atomic `isConverting` lock prevents duplicate invoices from rapid user button clicks.
3. **Orphaned Vendor References in Test Seeds:** In [`models/finance/PurchaseOrder.ts#L45-L52`](file:///d:/MWU%20aupulens/aupulens-erp/models/finance/PurchaseOrder.ts#L45-L52), POs require `partnerId` referencing `Customer`. In historical test seeds, 8 purchase orders point to partner ObjectIds that do not exist in the customer collection, resulting in "Unknown vendor" outputs.
4. **Zero-Stock Disambiguation:** Prior AI versions reported "stock levels look healthy" when zero inventory products were recorded. Resolved in [`app/api/inventory/ai-memory-query/route.ts#L678`](file:///d:/MWU%20aupulens/aupulens-erp/app/api/inventory/ai-memory-query/route.ts#L678) and [`lib/ai/brain/summaryReplies.ts#L44`](file:///d:/MWU%20aupulens/aupulens-erp/lib/ai/brain/summaryReplies.ts#L44), clearly distinguishing empty catalogs from healthy stock.

### 8.2 Test Suite Analysis
- Repository contains **over 1,300 automated tests** in `tests/` powered by Vitest.
- Specialized test suites:
  - Real database integration tests (`*.testdb.test.ts`) testing atomic transactions and multi-tenant isolation.
  - Strict mongo safety harness ([`tests/setup/mongoSafety.ts`](file:///d:/MWU%20aupulens/aupulens-erp/tests/setup/mongoSafety.ts)) preventing accidental test execution against production databases.
  - AI Grounding test suite ([`tests/ai/brainGrounding.test.ts`](file:///d:/MWU%20aupulens/aupulens-erp/tests/ai/brainGrounding.test.ts)) asserting that ungrounded figures are automatically suppressed.

---

## 9. Product Improvement Opportunities

### Category A — Improve Existing Functionality
1. **Standardize Visual Graph Interactivity Across All Modules**
   - *Business Problem:* Non-stock graphs (Revenue, Expenses, Order Volume, Receivables) feel static and lack drill-down compared to `TradingLineChart`.
   - *Existing Capability:* `TradingLineChart.tsx` has complete canvas pan/zoom, coordinate tracking, and timeframe filtering.
   - *Proposed Improvement:* Refactor `RevenueCanvas`, `OrdersCanvas`, and Recharts components into reusable `TradingLineChart` wrappers with consistent tooltips, zoom, and period summary statistics.
   - *Complexity:* Low-Medium. *Priority:* **P1 (Immediate Quick Win)**.
2. **Harmonize Supplier Data Architecture**
   - *Business Problem:* Dual supplier models (`models/admin/Vendor.ts` vs `models/sales/Customer.ts` with `res.partner` style) cause orphaned references and developer confusion.
   - *Proposed Improvement:* Formalize the Partner model with explicit `isSupplier: true` / `isCustomer: true` discriminators and migrate existing seeds.
   - *Complexity:* Medium. *Priority:* **P2**.

### Category B — Extend Existing Modules
3. **Automated Landed Cost Calculation in Inventory**
   - *Business Problem:* International freight, customs clearance, and handling costs are recorded in Logistics ([`models/manufacturing/AirFreight.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/manufacturing/AirFreight.ts)) but not allocated to the unit valuation of imported inventory.
   - *Proposed Improvement:* Implement Landed Cost Vouchers that proportionally capitalize shipping and customs duties into the Inventory Asset account.
   - *Complexity:* Medium. *Priority:* **P2**.
4. **Enhanced Manufacturing Line Gantt Scheduling**
   - *Business Problem:* Manufacturing orders have scheduled dates and work order durations, but production planners cannot visualize machine or work center contention.
   - *Proposed Improvement:* Introduce an interactive Gantt chart schedule for Work Orders on the shop floor.
   - *Complexity:* High. *Priority:* **P3**.

### Category C — New ERP Capabilities
5. **Customer Credit Limit & Exposure Management**
   - *Business Problem:* Sales reps can confirm sales orders for clients with large overdue receivables.
   - *Proposed Improvement:* Configurable credit limit on Customer records with warning or approval block on Sales Orders when exposure exceeds limits.
   - *Complexity:* Low-Medium. *Priority:* **P1**.
6. **Point of Sale (POS) Retail Module**
   - *Business Problem:* Businesses with physical counters currently use the back-office Invoicing screen.
   - *Proposed Improvement:* Introduce an offline-capable, barcode-optimized POS interface.
   - *Complexity:* High. *Priority:* **P3 (Long-Term)**.

### Category D — AI Brain Enhancements
7. **Autonomous Multi-Step Procurement Workflows**
   - *Business Problem:* When low stock is identified, the user must manually request the AI to find vendors, create purchase orders, and verify approvals.
   - *Proposed Improvement:* Enable composite multi-step plans (e.g. "Auto-reorder low stock: check inventory threshold → identify preferred vendor → prepare draft POs → present single confirmation proposal").
   - *Complexity:* Medium-High. *Priority:* **P2**.
8. **Interactive AI Graph Querying**
   - *Business Problem:* AI assistant generates text replies; users cannot directly click from chat to highlight corresponding segments on dashboard graphs.
   - *Proposed Improvement:* Return chart deep-links and highlight coordinates in AI tool outputs.
   - *Complexity:* Low-Medium. *Priority:* **P2**.

---

## 10. Competitor Benchmark Preparation

This section establishes the objective comparative framework for the upcoming client report comparing Aupulens ERP against **Zoho ERP (Zoho One / Books / CRM / Inventory)** and **Odoo Enterprise (v17/v18)**.

### 10.1 Comparative Benchmarking Framework

| Feature Area | Aupulens ERP (Current State) | Zoho Benchmark Dimension | Odoo Benchmark Dimension |
|---|---|---|---|
| **User Experience & Performance** | Next.js 15, React 18, HTML5 Canvas 60 FPS charts, dark/light theme | Zoho One web UI (traditional web forms, multi-app iframe switching) | Odoo Web Client (OWL framework, fast kanban/list/pivot views) |
| **Double-Entry General Ledger** | Native Mongoose-based double entry, balanced journals, lock dates | Zoho Books: Strong Indian statutory accounting, automatic journals | Odoo Accounting: Gold-standard double-entry, multi-currency, dynamic reconciler |
| **Indian Statutory Compliance** | Built-in GSTIN validation, 14k HSN/SAC master, TDS/TCS, e-invoicing models | Market leader in India: seamless direct e-way bill and GST portal sync | Supported via Indian localization module, e-invoice credentials |
| **Inventory & Warehouses** | Dual product/item model, warehouse stock, batch/expiry, canvas analytics | Zoho Inventory: Multi-warehouse, composite items, shipping integrations | Odoo Inventory: Double-entry inventory, dynamic routes, drop-shipping, cross-dock |
| **Sales & CRM** | Leads, Accounts, Opportunities, Q2C conversion, dunning, subscriptions | Zoho CRM: Enterprise lead scoring, omnichannel telephony/email integration | Odoo CRM: Seamless lead-to-quotation, chatter on all records |
| **Manufacturing** | BOM, Item BOM, manufacturing orders, QC checks, logistics integration | Zoho Creator/Manufacturing: Basic assembly, third-party add-ons | Odoo MRP: Work centers, routing, maintenance, subcontracting, PLM |
| **Customization & Low-Code** | Aupulens Studio (React Flow), custom fields | Zoho Creator / Deluge scripting / Zoho Flow | Odoo Studio: Visual field/view editor, automated server actions |
| **Artificial Intelligence** | Centralized AI Brain: Grounded tool planning, ERP data Q&A, audit logs | Zia: Sales predictions, basic voice assistant, email sentiment | Odoo AI: Basic ChatGPT text generation in chatter/notes |

### 10.2 Key Evaluation Questions for Next Research Phase:
1. *Where does Aupulens have a distinct advantage?* (Answer: Integrated AI Brain with enterprise guardrails, native high-performance Canvas charts, and unified modern tech stack).
2. *Where do Zoho and Odoo hold mature enterprise depth?* (Answer: Third-party banking APIs, direct GSTN portal integration, multi-currency revaluation, mobile apps, and extensive app marketplace ecosystems).

---

## 11. Preliminary Prioritization Matrix

```mermaid
quadrantChart
    title Actionable Improvement Opportunities (Value vs. Complexity)
    x-axis Low Complexity --> High Complexity
    y-axis Low Business Value --> High Business Value
    quadrant-1 Strategic Bets
    quadrant-2 Quick Wins
    quadrant-3 Low Priority
    quadrant-4 Complex Upgrades
    "Graph Interactivity Standardization": [0.30, 0.90]
    "Customer Credit Limits": [0.25, 0.85]
    "Supplier Model Harmonization": [0.35, 0.75]
    "Multi-Step Autonomous AI Workflows": [0.65, 0.95]
    "Landed Cost Vouchers": [0.55, 0.80]
    "Visual Manufacturing Gantt": [0.75, 0.70]
    "Direct Bank API Feeds": [0.70, 0.85]
    "Point of Sale Module": [0.85, 0.60]
```

### Prioritization Summary:
- **P1 — High Value, Low/Medium Complexity (Next Sprint):**
  1. Propagate `TradingLineChart` interactive patterns (pan/zoom, crosshairs, timeframe buttons) to all core financial and operational dashboards.
  2. Implement Customer Credit Limit checks on Sales Orders to prevent uncollectible receivables.
- **P2 — High Value, Medium Complexity (Next Phase):**
  3. Harmonize supplier data model across Procurement and Admin.
  4. Enable Multi-Step Autonomous AI workflows with dependency resolution.
  5. Introduce Landed Cost Vouchers for accurate inventory valuation.
- **P3 — Strategic / Long-Term:**
  6. Manufacturing Gantt chart scheduling.
  7. Mobile-first Barcode scanning and POS module.

---

## 12. Findings Requiring Manual Verification

| Area | Nature of Finding | Reason Static Inspection is Inconclusive | Manual Verification Method |
|---|---|---|---|
| **E-Invoicing Direct Submission** | [`models/sales/EinvoiceGspCredential.ts`](file:///d:/MWU%20aupulens/aupulens-erp/models/sales/EinvoiceGspCredential.ts) | Implementation contains mock/sandbox credentials. Real portal IRP handshake requires live NIC GSP credentials. | Execute test invoice generation with sandbox GSP in preview. |
| **Online Payment Gateway Callbacks** | [`lib/integrations/registry.ts#L56`](file:///d:/MWU%20aupulens/aupulens-erp/lib/integrations/registry.ts#L56) | Inbound signature verification is unit-tested, but real webhook delivery requires public HTTPS callback URL. | Simulate live Razorpay webhook in test tenant using ngrok/Vercel URL. |
| **Electron Desktop Packaging** | [`package.json#L17-L23`](file:///d:/MWU%20aupulens/aupulens-erp/package.json#L17-L23) | Electron build scripts exist, but packaging and native OS notifications require local Electron runtime test. | Run `npm run electron:dev` in local desktop environment. |
| **Multi-Tab Session Timeout (B10)** | [`lib/auth/sessionActivity.ts`](file:///d:/MWU%20aupulens/aupulens-erp/lib/auth/sessionActivity.ts) | Logic uses `localStorage` broadcast across tabs. Verified by unit tests, but real browser behavior requires dual-tab test. | Open two browser tabs; leave one idle while working in the other. |

---

## 13. Recommended Next Steps

1. **Step 1: Client Comparison Report (Zoho & Odoo):**
   - Conduct targeted secondary research on Zoho One (Books, CRM, Inventory) and Odoo Enterprise v18.
   - Benchmark feature-by-feature against Aupulens' verified baseline.
   - Compile a polished executive PDF report for the client meeting.
2. **Step 2: Dashboard Graph Modernization Plan:**
   - Create a standardized charting specification based on `TradingLineChart.tsx`.
   - Prepare a phased implementation roadmap to upgrade Revenue, Expense, and Module dashboards.
3. **Step 3: Continuous Core ERP Reliability & Regression Testing:**
   - Execute non-destructive automated test suites across the 60 Vitest suites.
   - Verify all cross-module workflows against test databases.
4. **Step 4: AI Brain Multi-Step Workflow Design:**
   - Formulate specifications for multi-step autonomous AI execution with human-in-the-loop confirmation.

---
*Report compiled autonomously via read-only repository audit. Zero code or database modifications made.*

