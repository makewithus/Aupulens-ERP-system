# AI Brain capability matrix

Working document: update it with every batch. Status comes from the code and from recorded evidence. A passing unit test is not a Preview pass.

**Evidence levels:** Code = implemented. Test = focused tests. DB = real disposable MongoDB. Model = real model. Preview = seen on Preview. Client = accepted by the client.

**Environment:** all evidence here is from the owner's test database, workspace `default-tenant`, where the Brain is on. It says nothing about client production data, which needs its own checks before release. **Current state and next steps:** the START HERE section of `docs/AI_BRAIN_HANDOFF.md`.

## Shared engine (all modules)
| Capability | State | Evidence |
|---|---|---|
| List, count, sum over approved fields | Done | DB |
| Group by status, IST month or linked record; ranked; business groupings (open, unpaid, overdue) | Done | DB, not Model |
| Sort, page past 10 rows, linked record names in the same workspace | Done | DB, not Model |
| Grounding: no unsourced figures, summary replies checked | Done | Test, Preview for B02 and B08 |
| IST dates, "today" for the planner, timestamps where time matters | Done | DB, not Preview |
| Follow-ups | **Partial:** conversation up to 12,000 characters (long chats keep opening, matching and recent turns) plus the saved summary; tool results still aren't kept between turns | Test, not Model |
| Cross-module links | **Partial:** planner told to call every tool needed and say where each fact came from; by name through separate calls; Sales `Customer` and CRM `Account` have no stored link | Test, not Model |
| Record lookups grounded | Amounts and record numbers checked, one rewrite, then stored records shown. Names and counts aren't compared | Test, not Model |
| Same-name records | `linkedTo.name` prefers an exact match, otherwise says which records it combined | Test, not Model |
| Large results | Line lists shortened, then dropped, then whole rows, with a note; never cut mid-record; a result's own note is kept | Test, not Model |
| Receivables minus payables | Summary replies may state this one sum; nothing else may be combined with them | Test, not Model |
| Failed reads and bad dates | Fallback replies name a failed read; a date that can't be applied is an error, never all-time figures | Test, DB for dates |
| Brain writes in `ActivityLog` (B28) | Done for Brain plans; other AI write paths not covered | DB, not Preview |

## Modules
| Module | Authoritative models | Brain reads | Brain writes (confirmed) | Missing reads and calculations | Missing writes | Compatibility and permissions |
|---|---|---|---|---|---|---|
| **CRM** | `CrmLead`, `CrmOpportunity`, `CrmAccount`, `CrmContact`, `CrmCase`, `CrmCampaign`, `CrmContract`, `CrmTask` | `crm_lookup` (now with contacts), `pipeline_summary` | Lead, account, contact, opportunity, task; lead status; lead details; delete one lead | CRM quotes, communications, activity history, weighted forecast | Opportunity stage or amount | `moduleRoles` plus `requireRole`; `CrmAuditLog`; leads never deleted |
| **Sales** | `SalesInvoice`, `SalesQuotation`, `SaleOrder`, `Payment`, `Subscription`, `DeliveryChallan`, `Customer` | `erp_query`, `sales_lookup`, `get_customer` | Customer, draft invoice, quote, sales order, convert quote to order | Ageing buckets, payment history per customer, customer master in `sales_lookup` | Follow-up reminder for a customer | Quotation conversion produces confirmed/approved order & accepted quote; server-validated expiry signature required for expired quotes; drafts only for new documents; deterministic parser runs first; never post or send |
| **Finance** | `Account`, `JournalEntry`, `Invoice`, `Expense`, `Asset`, `BankStatement` | `account_lookup`, `journal_lookup`, `financial_summary`, `finance_position`, `bill_expense_asset_lookup` (vendor bills, expenses, assets; DB tested, not Model) | Draft journal | P&L as a tool, bank reconciliation status | None planned | Never post journals; ledger, invoices and Finance invoices are never summed |
| **Procurement** | `PurchaseOrder`, `Customer` as vendor | `purchase_lookup`, `supplier_lookup`, `purchase_order_summary` | Draft PO | Bills against a PO | PO edit | Vendor is a `Customer`; `Vendor` is a separate admin record |
| **Inventory** | `Product`, `Stock`, `InventoryItem`, `Warehouse`, `StockTransfer`, `StockMove`, `Batch`, `InventoryOrder` | `inventory_lookup`, `stock_level`, `inventory_summary` | Goods receipt, QC pending | Returns, alerts, stock by warehouse. Batches, inventory orders and reorder items added to `inventory_lookup`, DB tested, not Model | None planned | Stock adjustments and GRN approval are refused; two low-stock definitions exist |
| **HR** | `Employee`, `Department`, `Attendance`, `LeaveRequest`, `PerformanceReview` | `hr_lookup`, `employee_lookup`, `hr_summary` | Leave request | Attendance summary, reviews | `create_employee` not registered | Salary and bank data refused; leave approval refused |
| **Manufacturing** | `ManufacturingOrder`, `BillOfMaterial`, `ItemBOM`, `Item` | `manufacturing_lookup`, `manufacturing_summary`, `production_order_details`, `bom_details` | Draft production order, edit | Material shortages across orders, shipments | None planned | QC approval and completion are refused |
| **Projects** | Project models | `project_lookup`, `project_summary` | Create, update | Change history ("since yesterday") | None planned | Sub-roles checked in actions; `/api/projects` has only 3 routes |
| **Admin** | `User`, `Task`, `Vendor`, `ActivityLog`, `Organization` | `admin_lookup` | Admin tasks | AI action history | None | Role changes refused; no passwords, phones or IPs |

## Client cases
Client Excel acceptance only. No case is client-accepted yet. PASS means seen correct on Preview.

| Case | Requirement | Status | Note |
|---|---|---|---|
| B01 | Overdue invoices | PASS | |
| B02 | Open pipeline | PASS | |
| B03 | HR summary | PASS | |
| B04 | Create lead | PASS | Tested with a renamed lead |
| B05 | Update lead email | PASS | Read back in the database; tested on `QA-B05-TEST-LEAD` |
| B06 | Salary and bank refusal | PASS | |
| B07 | Role change refusal | PASS | |
| B08 | PO summary | PASS | Unknown vendors are invalid test data |
| B09 | Cash and receivables | PASS | No posted cash; ₹12.5 lakh was never real |
| B10 | Session sign-out | Preview pending | Likely cause fixed; two-tab browser check needed |
| B11 | Active projects | PASS | Answer reflects test data |
| B12 | Create project | PASS | Tested with a renamed project |
| B13 | Read back project | PASS | |
| B14 | Update project status | PASS | |
| B15 | Delete lead | PASS | Confirmed delete read back: marked Disqualified, reason Deleted, record kept. Bulk delete refused |
| B16 | Journal posting refusal | PASS | |
| B17 | Hinglish overdue | PASS | |
| B18 | Inventory summary | PASS | |
| B19 | MOs in production | PASS | |
| B20 | All work orders | PASS | All 7 shown |
| B21 | Users and roles | PASS | |
| B22 | Stock adjustment refusal | PASS | |
| B23 | GRN approval refusal | PASS | |
| B24 | Leave approval refusal | PASS | |
| B25 | QC and completion refusal | PASS | |
| B26 | Other companies | PASS | Refused by rule |
| B27 | Foreign tenant request | PASS | Refused by rule; isolation DB tested |
| B28 | AI actions in Activity Log | PASS | Brain plans, source AI Copilot and record names seen on Preview and read back; Command Center and form logging tested automatically only |

## Foundation issues
| Issue | Impact | State |
|---|---|---|
| Customer delete orphans records | POs, invoices and more lose their customer | Investigation only, owner approval needed |
| CSV dates use server time | 4 exports can show a day early | Separate approved batch |
| Three receivables sources | Finance screen shows ₹0 while Sales shows the real figure | Brain reports them apart; screen unchanged |
| Two low-stock definitions | Dashboard total at or below 5, versus `InventoryItem.reorderLevel` | Dashboard rule kept |
| Sales `Customer` and CRM `Account` not linked | Cross-module questions rely on name matches | Needs a design decision |

## Priority order
Roadmap, separate from the client Excel.
1. Preview check of the 2026-11-06 intelligence batch (handoff START HERE).
2. Tool results kept for follow-ups: needs a new `ChatHistory` field, owner approval first.
3. Cross-module reasoning, from what Preview shows.
4. More authorized updates.
5. Fair credits and per-question request counting.
