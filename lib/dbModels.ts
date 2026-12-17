// Side-effect registration of the cross-referenced Mongoose models.
//
// Serverless (Vercel) bundles load only what a route imports, so a route that
// does `.populate('account_id')` on a CrmCase throws MissingSchemaError unless
// CrmAccount happened to be imported too — which is why CRM lists (Cases,
// Contracts, Contacts, Support…) showed "Failed to load" in production while
// working locally after other pages had warmed the process. connectDB() pulls
// this in so every populate target is always registered.

import "@/models/crm/AIInsight";
import "@/models/crm/Account";
import "@/models/crm/Activity";
import "@/models/crm/ApprovalPolicy";
import "@/models/crm/ApprovalRequest";
import "@/models/crm/AutomationExecution";
import "@/models/crm/AutomationRule";
import "@/models/crm/Campaign";
import "@/models/crm/Case";
import "@/models/crm/Communication";
import "@/models/crm/Contact";
import "@/models/crm/Contract";
import "@/models/crm/ConversationSummary";
import "@/models/crm/CrmAuditLog";
import "@/models/crm/CrmDocument";
import "@/models/crm/FieldVisit";
import "@/models/crm/Handoff";
import "@/models/crm/IntegrationLink";
import "@/models/crm/Lead";
import "@/models/crm/MessageTemplate";
import "@/models/crm/Notification";
import "@/models/crm/OnboardingPlan";
import "@/models/crm/Opportunity";
import "@/models/crm/Permission";
import "@/models/crm/Quote";
import "@/models/crm/Role";
import "@/models/crm/SavedView";
import "@/models/crm/Task";
import "@/models/crm/WorkflowDefinition";
import "@/models/auth/User";
import "@/models/sales/Customer";
import "@/models/inventory/Product";
import "@/models/hr/Employee";
import "@/models/hr/Department";
import "@/models/hr/SalaryStructure";
import "@/models/hr/StatutoryScheme";
import "@/models/hr/Payslip";
import "@/models/hr/LeaveBalance";
import "@/models/finance/JournalLine";
import "@/models/finance/LedgerBalance";
import "@/models/finance/PostingRule";
import "@/models/shared/DocumentAudit";
import "@/models/finance/ShadowDiff";
import "@/models/shared/DocTransitionRecord";
import "@/models/shared/Party";
import "@/models/shared/PartyRole";
import "@/models/sales/GspConfig";
import "@/models/sales/GstinCache";
import "@/models/sales/GspCallLog";
import "@/models/shared/ItemMaster";
import "@/models/shared/ItemCategory";
import "@/models/finance/Dimension";
import "@/models/finance/DimensionRule";
import "@/models/studio/Workflow";
import "@/models/studio/WorkflowRun";
import "@/models/platform/ApprovalPolicy";
import "@/models/ai/AgentTask";
import "@/models/ai/CodingMemory";
import "@/models/ai/CommandRun";
import "@/models/ai/ResolverAlias";
import "@/models/security/TenantSecuritySettings";
import "@/models/security/PrivacyRequest";
import "@/models/finance/StatementLayout";
import "@/models/finance/PaymentRun";
import "@/models/finance/AllocationSchedule";
import "@/models/finance/TaxCase";
import "@/models/inventory/Location";
import "@/models/inventory/InventoryTransfer";
import "@/models/inventory/StockLedgerMove";
import "@/models/inventory/ValuationLayer";
import "@/models/inventory/StockQuant";
import "@/models/inventory/StockReservation";
import "@/models/inventory/LandedCost";
import "@/models/purchase/PurchaseRequisition";
import "@/models/purchase/PurchaseRfq";
import "@/models/purchase/SupplierScore";
import "@/models/sales/SalesQuotation";
import "@/models/sales/SaleOrder";
import "@/models/sales/SalesInvoice";
import "@/models/sales/Subscription";
import "@/models/sales/DeliveryChallan";
import "@/models/sales/RevenueSchedule";
import "@/models/manufacturing/WorkCentre";
import "@/models/manufacturing/Bom";
import "@/models/manufacturing/Routing";
import "@/models/manufacturing/OperationReport";
import "@/models/manufacturing/Inspection";
import "@/models/crm/PartyHealth";
