import { inrMinorExpr } from "@/lib/accounting/fxRate";
import mongoose from "mongoose";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import Expense from "@/models/finance/Expense";
import Asset from "@/models/finance/Asset";
import User from "@/models/auth/User";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { buildAgedPartnerReport, buildPostedCashFlowTotals, buildPostedJournalReport } from "@/lib/accounting/reports";
import { invoiceOutstandingExpression, issuedInvoiceFilter, unpaidInvoiceFilter } from "@/lib/sales/invoiceEligibility";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { BUSINESS_TIMEZONE, businessDate, businessDayRange, isValidDateOnly } from "@/lib/accounting/reportDate";
import { customerName, escapeRegex } from "@/lib/ai/erpQuery";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, isStepRef, type BrainModule } from "../tools";

/** Payables as `finance_position` counts them, so a bill list and the headline figure agree. */
const openBills = () => ({
  state: { $nin: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] },
  paymentState: { $in: [PAYMENT_STATE.NOT_PAID, PAYMENT_STATE.PARTIAL, PAYMENT_STATE.OVERDUE] },
});
const billBalance = { $divide: [inrMinorExpr("$amountResidual"), 100] };

/** What was really spent. The tool applies this itself: on Preview the model totalled rejected and draft claims despite being told not to. */
const spentExpenses = {
  filter: () => ({ status: { $in: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED] } }),
  disclosure: "This counts approved and posted expenses only; draft, rejected and cancelled expenses are left out.",
};

/**
 * Finance & Purchasing reads and writes, gated like /api/finance/* (finance, admin).
 */
export const finance: BrainModule = {
  module: "finance",
  write: {
    create_purchase_order: {
      action: "create_purchase_order",
      exportedProperties: ["id", "name", "status", "partnerId", "totalAmount"],
      describeDependent(args, refLabel) {
        const supplier = refLabel(args.supplierId) ?? (args.supplierName ? `"${args.supplierName}"` : "supplier (not given)");
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        const itemsDesc = lines.length
          ? `: ${lines.map((l) => `${l.qty ?? "?"} × ${l.product || (l.productId ? refLabel(l.productId) ?? l.productId : "item")}${l.unitPrice !== undefined ? ` at ₹${Number(l.unitPrice).toLocaleString("en-IN")}` : ""}`).join("; ")}`
          : "";
        return `Create a DRAFT purchase order with supplier ${supplier}${itemsDesc}. Saved as a draft; nothing is sent to the supplier or received.`;
      },
      async precheck(args, scope) {
        if (!args.supplierId && !args.supplierName) return { ask: "Which supplier is this purchase order for?" };
        if (args.supplierId && !isStepRef(args.supplierId)) {
          if (!mongoose.isValidObjectId(args.supplierId)) return { ask: "Supplier not found in your workspace." };
          const supplier = await Customer.findOne({ _id: args.supplierId, tenantId: scope.tenantId }).select("header isActive").lean<any>();
          if (!supplier) return { ask: "Supplier not found in your workspace." };
          if (supplier.isActive === false) return { ask: `Supplier "${supplier.header?.name || args.supplierId}" is marked inactive.` };
        }
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        if (!lines.length) return { ask: "Which products should the purchase order include (product, quantity and price)?" };
        const noQty = lines.filter((l) => !(Number(l?.qty) > 0)).map((l) => l?.product || "a product");
        if (noQty.length) return { ask: `How many of ${noQty.join(", ")} should be ordered?` };
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const po = await PurchaseOrder.findOne({ _id: id, tenantId }).select("status partnerId orderLines totals").lean<any>();
        if (!po || po.status !== "draft") return false;
        if (args.supplierId && mongoose.isValidObjectId(args.supplierId) && String(po.partnerId) !== String(args.supplierId)) return false;
        if (Array.isArray(args.lines) && po.orderLines?.length !== args.lines.length) return false;
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        if (lines.length > 0 && lines.every((l: any) => Number(l.unitPrice) > 0)) {
          const untaxed = lines.reduce((s: number, l: any) => s + Number(((Number(l.qty) || 0) * (Number(l.unitPrice) || 0)).toFixed(2)), 0);
          const tax = Number((untaxed * 0.18).toFixed(2));
          const expectedTotal = Number((untaxed + tax).toFixed(2));
          if (expectedTotal > 0 && Math.abs((Number(po.totals?.amountTotal) || 0) - expectedTotal) > 0.01) return false;
        }
        return true;
      },
      spec: {
        name: "create_purchase_order",
        description: "Create a DRAFT purchase order with a supplier for existing products. Pass the supplier and product names or codes exactly as the user gave them: this tool finds them itself, so no lookup is needed first. Nothing is sent to the supplier or received. Unit price defaults to the product's cost price when not given. Tax is the purchase-order module's flat 18%.",
        parameters: {
          type: "object",
          properties: {
            supplierName: text("Supplier's exact name"),
            supplierId: text(`Supplier id, if known. ${REF_NOTE}`),
            lines: {
              type: "array",
              items: { type: "object", properties: { product: text("Product name or code"), productId: text("Product id, if known"), qty: { type: "number" }, unitPrice: { type: "number", description: "Price per unit; omit to use the product's cost price" } }, required: ["qty"], additionalProperties: false },
            },
          },
          required: ["lines"], additionalProperties: false,
        },
      },
    },
    create_journal_entry: {
      action: "create_journal_entry",
      describeDependent: (args, refLabel) => {
        const ref = (Array.isArray(args.lines) ? args.lines.map((l: any) => refLabel(l.accountId) || refLabel(l.account)).find(Boolean) : undefined)
          || Object.values(args).map(refLabel).find(Boolean);
        return `Create a DRAFT journal entry${ref ? ` referencing ${ref}` : ""} (${Array.isArray(args.lines) ? args.lines.length : 0} lines). Saved as a draft; you review and post it in Finance.`;
      },
      async precheck(args, scope) {
        const lines = Array.isArray(args.lines) ? args.lines : [];
        if (lines.length < 2) return { ask: "A journal entry requires at least two lines (at least one debit and one credit). Which accounts and amounts should be included?" };
        let totalDebit = 0;
        let totalCredit = 0;
        for (const l of lines) {
          if (!l.account && !l.accountId) return { ask: "Which ledger account is this line for?" };
          const accRef = l.accountId || (typeof l.account === "string" && mongoose.isValidObjectId(l.account) && l.account.length === 24 ? l.account : undefined);
          if (accRef && !isStepRef(accRef)) {
            if (!mongoose.isValidObjectId(accRef)) return { ask: `Ledger account "${accRef}" not found in your workspace.` };
            const acc = await Account.findOne({ _id: accRef, tenantId: scope.tenantId }).select("name code isActive status").lean<any>();
            if (!acc) return { ask: `Ledger account "${accRef}" not found in your workspace.` };
            if (acc.isActive === false || acc.status === "inactive") return { ask: `Ledger account "${acc.name || acc.code || accRef}" is inactive.` };
          }
          const d = Number(l.debit) || 0;
          const c = Number(l.credit) || 0;
          if (d < 0 || c < 0) return { ask: "Debit and credit amounts cannot be negative. Please provide positive amounts." };
          if (d === 0 && c === 0) return { ask: `How much should be debited or credited for account "${l.account || l.accountId}"?` };
          if (d > 0 && c > 0) return { ask: `Account "${l.account || l.accountId}" cannot have both a debit and a credit on the same line.` };
          totalDebit += d;
          totalCredit += c;
        }
        totalDebit = Math.round(totalDebit * 100) / 100;
        totalCredit = Math.round(totalCredit * 100) / 100;
        if (Math.abs(totalDebit - totalCredit) > 0.001) {
          return { ask: `The journal entry is unbalanced: total debits (₹${totalDebit.toFixed(2)}) must equal total credits (₹${totalCredit.toFixed(2)}). Difference is ₹${Math.abs(totalDebit - totalCredit).toFixed(2)}. How would you like to balance this entry?` };
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const je = await JournalEntry.findOne({ _id: id, tenantId }).select("status lineIds totals").lean<any>();
        if (!je || je.status !== "draft" || !Array.isArray(je.lineIds) || je.lineIds.length < 2) return false;
        const lines = Array.isArray(args.lines) ? args.lines : [];
        if (lines.length && je.lineIds.length !== lines.length) return false;
        const expectedTotal = Math.round(lines.reduce((s: number, l: any) => s + (Number(l.debit) || 0), 0) * 100) / 100;
        if (expectedTotal > 0 && Math.abs((Number(je.totals?.amountTotal) || 0) - expectedTotal) > 0.01) return false;
        return true;
      },
      spec: {
        name: "create_journal_entry",
        description: "Draft a balanced double-entry journal entry with at least two lines. Every line specifies an account (by name, code or id) and either a debit or credit amount. Total debits must equal total credits. The entry is created as a DRAFT for human review; nothing is posted to the ledger until posted in Finance.",
        parameters: {
          type: "object",
          properties: {
            narration: text("Narration, memo or description for the journal entry"),
            journalType: { type: "string", enum: ["general", "cash", "bank", "sale", "purchase"], description: "Journal category, default general" },
            date: text("Entry date (YYYY-MM-DD), default today"),
            lines: {
              type: "array",
              description: "Journal lines (minimum 2). Debits must equal credits across all lines.",
              items: {
                type: "object",
                properties: {
                  account: text("Ledger account name or code"),
                  accountId: text(`Account id, if known. ${REF_NOTE}`),
                  debit: { type: "number", description: "Debit amount in INR (>= 0)" },
                  credit: { type: "number", description: "Credit amount in INR (>= 0)" },
                  label: text("Line-specific description or reference"),
                },
                required: [],
                additionalProperties: false,
              },
            },
          },
          required: ["lines"],
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    bill_expense_asset_lookup: lookupTool("bill_expense_asset_lookup", "List, count, total or break down vendor bills (money we owe suppliers), expense claims and fixed assets. For vendor_bill, status open, unpaid or overdue totals the outstanding balance, matching the payables figure in finance_position; group by supplierId for who we owe most. Expense totals and breakdowns count approved and posted expenses unless a status is given, so that is what we spent. Vendor bill and asset totals cover every status unless a status is given, so filter out drafts and rejected records when the question is about real spend. Assets show purchase value, not depreciated book value.", {
      vendor_bill: { model: Invoice, filter: { moveType: "in_invoice" }, search: ["name", "migrationOriginalBillNumber"], statusField: "state",
        statusGroups: {
          open: { filter: openBills, amount: billBalance },
          unpaid: { filter: openBills, amount: billBalance },
          overdue: { filter: (now) => ({ ...openBills(), dueDate: { $lt: now } }), amount: billBalance },
          paid: { filter: () => ({ paymentState: PAYMENT_STATE.PAID }) },
        },
        dateField: "invoiceDate", amountField: "amountTotal", foreignCurrency: true, foreignFields: ["amountResidual"], sort: { invoiceDate: -1 },
        fields: { number: "name", date: "invoiceDate", dueDate: "dueDate", total: "amountTotal", outstanding: "amountResidual", status: "state", paymentStatus: "paymentState" }, links: { supplierId: "partnerId" } },
      expense: { model: Expense, search: ["description", "category"], statusField: "status", statusGroups: { spent: spentExpenses }, totalsStatus: "spent", dateField: "expenseDate", amountField: "total", sort: { expenseDate: -1 },
        fields: { description: "description", category: "category", total: "total", tax: "taxAmount", paidBy: "paidBy", date: "expenseDate", status: "status" }, links: { employeeId: "employeeId", accountId: "accountId" } },
      asset: { model: Asset, search: ["name"], statusField: "status", dateField: "purchaseDate", amountField: "originalValue", sort: { purchaseDate: -1 },
        fields: { name: "name", purchaseDate: "purchaseDate", purchaseValue: "originalValue", salvageValue: "salvageValue", method: "method", years: "durationYears", status: "status" } },
    }, {
      supplierId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] },
      employeeId: { model: User, search: ["name"] },
      accountId: { model: Account, search: ["name", "accountName", "code"] },
    }),
    purchase_lookup: lookupTool("purchase_lookup", "List, count or total purchase orders. Each order's lines show ordered (productQty) and received (receivedQty) quantities, so pending receipts are lines where received < ordered.", {
      purchase_order: { model: PurchaseOrder, search: ["name"], statusField: "status", statusGroups: { open: { filter: () => ({ status: { $nin: ["closed", "cancelled", "rejected"] } }) } }, dateField: "dateOrder", amountField: "totals.amountTotal", sort: { dateOrder: -1 },
        fields: { number: "name", date: "dateOrder", total: "totals.amountTotal", status: "status", lines: "orderLines" }, links: { supplierId: "partnerId" } },
    }, { supplierId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] } }),
    supplier_lookup: {
      spec: {
        name: "supplier_lookup",
        description: "Find suppliers by name (any customer or company record can be a supplier), with their purchase-order count and open orders. Without a name, lists the parties purchase orders were placed with.",
        parameters: { type: "object", properties: { name: text("Supplier name, optional") }, additionalProperties: false },
      },
      async run(args, scope) {
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.name) {
          const rx = { $regex: escapeRegex(String(args.name).slice(0, 100)), $options: "i" };
          filter.$or = [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }];
        } else {
          filter._id = { $in: await PurchaseOrder.distinct("partnerId", { tenantId: scope.tenantId }) };
        }
        const suppliers = await Customer.find(filter).select("header contact_details gstin").limit(10).maxTimeMS(5000).lean<any[]>();
        const rows = await Promise.all(suppliers.map(async (s) => {
          const partnerId = new mongoose.Types.ObjectId(String(s._id));
          const [orders, open] = await Promise.all([
            PurchaseOrder.countDocuments({ tenantId: scope.tenantId, partnerId }),
            PurchaseOrder.countDocuments({ tenantId: scope.tenantId, partnerId, status: { $nin: ["closed", "cancelled", "rejected"] } }),
          ]);
          return { id: String(s._id), name: customerName(s), email: s.contact_details?.email, phone: s.contact_details?.phone, gstin: s.gstin, purchaseOrders: orders, openPurchaseOrders: open };
        }));
        return readResult("supplier", rows);
      },
    },
    account_lookup: {
      spec: {
        name: "account_lookup",
        description: "Find accounts in the Chart of Accounts by name, code or category (e.g. cash, bank, expense, revenue, asset, liability). Returns account code, name, category, and real-time posted debit, credit, and net balance.",
        parameters: {
          type: "object",
          properties: {
            name: text("Account name or code to search for"),
            category: text("Account group or type: asset, liability, equity, income, expense, cash, bank"),
          },
          additionalProperties: false,
        },
      },
      async run(args, scope) {
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.name) {
          const rx = { $regex: escapeRegex(String(args.name).slice(0, 100)), $options: "i" };
          filter.$or = [{ name: rx }, { accountName: rx }, { code: rx }, { accountCode: rx }];
        }
        if (args.category) {
          const cat = String(args.category).toLowerCase().trim();
          if (["asset", "liability", "equity", "income", "expense", "off_balance"].includes(cat)) {
            filter.internal_group = cat;
          } else {
            // Bank accounts are "asset_cash" (Bank and Cash) in this chart of accounts; there is no bank type.
            const rx = { $regex: escapeRegex(cat === "bank" ? "cash" : cat), $options: "i" };
            filter.account_type = rx; // AND with any name filter, never widening it
          }
        }
        const accounts = await Account.find(filter)
          .select("name code accountName accountCode account_type internal_group isActive status")
          .limit(10)
          .maxTimeMS(5000)
          .lean<any[]>();

        if (!accounts.length) return readResult("account", []);

        // Compute balances from posted journal entries
        const accIds = accounts.map((a) => a._id);
        const balances = await JournalEntry.aggregate([
          { $match: { tenantId: scope.tenantId, status: "posted" } },
          { $unwind: "$lineIds" },
          { $match: { "lineIds.accountId": { $in: accIds } } },
          {
            $group: {
              _id: "$lineIds.accountId",
              totalDebit: { $sum: "$lineIds.debit" },
              totalCredit: { $sum: "$lineIds.credit" },
            },
          },
        ]);
        const balMap = new Map<string, { debit: number; credit: number }>();
        for (const b of balances) {
          balMap.set(String(b._id), { debit: Math.round(b.totalDebit * 100) / 100, credit: Math.round(b.totalCredit * 100) / 100 });
        }

        const rows = accounts.map((a) => {
          const id = String(a._id);
          const b = balMap.get(id) || { debit: 0, credit: 0 };
          const group = a.internal_group || "off_balance";
          // Net balance formula matching lib/accounting/reports.ts
          const net = (group === "asset" || group === "expense") ? b.debit - b.credit : b.credit - b.debit;
          return {
            id,
            code: a.code || a.accountCode || null,
            name: a.name || a.accountName || "Unnamed Account",
            category: a.internal_group || a.account_type || "general",
            debit: b.debit,
            credit: b.credit,
            balance: Math.round(net * 100) / 100,
            status: a.status || (a.isActive ? "active" : "inactive"),
          };
        });
        return readResult("account", rows);
      },
    },
    journal_lookup: lookupTool(
      "journal_lookup",
      "List, count or total journal entries. Each entry shows its number, date, journal category, reference, and draft/posted status.",
      {
        journal_entry: {
          model: JournalEntry,
          search: ["header.name", "header.ref", "header.journalType"],
          statusField: "status",
          dateField: "header.date",
          amountField: "totals.amountTotal",
          sort: { "header.date": -1, createdAt: -1 },
          fields: {
            number: "header.name",
            date: "header.date",
            journalType: "header.journalType",
            ref: "header.ref",
            status: "status",
            voucherType: "voucherType",
            voucherStatus: "voucherStatus",
            total: "totals.amountTotal",
          },
          links: { partnerId: "lineIds.partnerId" },
        },
      },
      { partnerId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] } }
    ),
    finance_position: {
      spec: {
        name: "finance_position",
        description: "The company's money position. cash: posted ledger balance of cash and bank accounts. receivables: unpaid Sales invoices, the operational record, with the overdue part. financeInvoiceReceivables: open invoices raised in Finance, a separate record set, never add it to receivables. payables: open vendor bills. ledgerReceivables and ledgerPayables: what posted journal entries show, which differ when documents aren't posted yet; state the difference. Any field that is null means NO DATA exists, not zero: say so. Use for cash, receivables, payables and 'how much do customers owe us' or 'what is our financial position' questions.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      async run(_args, scope) {
        const tenantId = scope.tenantId, now = new Date();
        const money = (n: number) => Math.round(n * 100) / 100;
        const owed = (overdueAt?: Date) => SalesInvoice.aggregate([
          { $match: { tenantId, ...unpaidInvoiceFilter(overdueAt) } },
          { $group: { _id: null, total: { $sum: { $divide: [inrMinorExpr(invoiceOutstandingExpression), 100] } }, count: { $sum: 1 } } },
        ]).option({ maxTimeMS: 5000 });
        const live = { state: { $nin: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] } };
        const open = (moveType: string) => Invoice.aggregate([
          { $match: { tenantId, moveType, ...live, paymentState: { $in: [PAYMENT_STATE.NOT_PAID, PAYMENT_STATE.PARTIAL, PAYMENT_STATE.OVERDUE] } } },
          { $group: { _id: null, total: { $sum: billBalance }, count: { $sum: 1 } } },
        ]).option({ maxTimeMS: 5000 });
        const [cash, unpaid, overdue, issuedCount, financeOpen, bills, billCount, ledgerIn, ledgerOut] = await Promise.all([
          buildPostedCashFlowTotals({ tenantId }),
          owed(),
          owed(now),
          SalesInvoice.countDocuments({ tenantId, ...issuedInvoiceFilter() }).maxTimeMS(5000),
          open("out_invoice"),
          open("in_invoice"),
          Invoice.countDocuments({ tenantId, moveType: "in_invoice", ...live }).maxTimeMS(5000),
          buildAgedPartnerReport({ tenantId, type: "receivable", asOfDate: now }),
          buildAgedPartnerReport({ tenantId, type: "payable", asOfDate: now }),
        ]);
        const ledger = (report: Awaited<typeof ledgerIn>) => (report.validation.postedLineCount ? report.totals.total : null);
        return readResult("finance_position", [{
          id: "finance_position",
          cash: cash.inflow !== 0 || cash.outflow !== 0 ? cash.net : null,
          receivables: issuedCount ? money(unpaid[0]?.total ?? 0) : null,
          receivableInvoices: unpaid[0]?.count ?? 0,
          overdueReceivables: money(overdue[0]?.total ?? 0),
          overdueInvoices: overdue[0]?.count ?? 0,
          financeInvoiceReceivables: financeOpen[0] ? money(financeOpen[0].total) : null,
          financeInvoices: financeOpen[0]?.count ?? 0,
          ledgerReceivables: ledger(ledgerIn),
          payables: billCount ? money(bills[0]?.total ?? 0) : null,
          payableBills: bills[0]?.count ?? 0,
          ledgerPayables: ledger(ledgerOut),
          asOf: businessDate(now),
        }]);
      },
    },
    purchase_order_summary: {
      spec: {
        name: "purchase_order_summary",
        description: "Purchase order totals across all records: how many there are, their total value, a breakdown by status, and the top vendors using each order's linked supplier. A status not listed has zero orders. Orders with no linked supplier are reported as unlinked, never guessed. Use for 'how many POs', 'total PO value' or 'spend by vendor' questions; use purchase_lookup for individual orders.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      async run(_args, scope) {
        const tenantId = scope.tenantId;
        const value = { $sum: { $ifNull: ["$totals.amountTotal", 0] } };
        const [byStatus, byVendor] = await Promise.all([
          PurchaseOrder.aggregate([{ $match: { tenantId } }, { $group: { _id: "$status", count: { $sum: 1 }, value } }]).option({ maxTimeMS: 5000 }),
          PurchaseOrder.aggregate([{ $match: { tenantId } }, { $group: { _id: "$partnerId", count: { $sum: 1 }, value } }]).option({ maxTimeMS: 5000 }),
        ]);
        const partners = await Customer.find({ tenantId, _id: { $in: byVendor.map((v) => v._id).filter(Boolean) } }).select("header").maxTimeMS(5000).lean<any[]>();
        const names = new Map(partners.map((p) => [String(p._id), customerName(p)]));
        const linked = byVendor.filter((v) => names.has(String(v._id)));
        const unlinked = byVendor.filter((v) => !names.has(String(v._id)));
        return readResult("purchase_order_summary", [{
          id: "purchase_order_summary",
          totalCount: byStatus.reduce((n, s) => n + s.count, 0),
          totalValue: byStatus.reduce((n, s) => n + s.value, 0),
          statuses: byStatus.map((s) => ({ status: s._id ?? "unknown", count: s.count, value: s.value })).sort((a, b) => b.value - a.value),
          vendors: linked.map((v) => ({ vendor: names.get(String(v._id)), count: v.count, value: v.value })).sort((a, b) => b.value - a.value).slice(0, 10),
          unlinkedCount: unlinked.reduce((n, v) => n + v.count, 0),
          unlinkedValue: unlinked.reduce((n, v) => n + v.value, 0),
        }]);
      },
    },
    financial_summary: {
      spec: {
        name: "financial_summary",
        description: "Get posted general ledger health and totals: total debits, total credits, whether the ledger is in balance, number of posted entries, and category totals (assets, liabilities, equity, income, expense). Null totals mean nothing is posted for the period: say there is no data, not zero.",
        parameters: {
          type: "object",
          properties: {
            dateFrom: text("Start date YYYY-MM-DD, optional"),
            dateTo: text("End date YYYY-MM-DD, optional"),
          },
          additionalProperties: false,
        },
      },
      async run(args, scope) {
        const day = (value: unknown) => (typeof value === "string" && isValidDateOnly(value) ? value : "");
        if ([args.dateFrom, args.dateTo].some((d) => d && !day(d))) return { error: "Dates must be real days in YYYY-MM-DD form." };
        const dateTo = day(args.dateTo);
        const report = await buildPostedJournalReport({
          tenantId: scope.tenantId,
          startDate: businessDayRange(day(args.dateFrom), "")?.$gte,
          endDate: dateTo ? new Date(`${dateTo}T00:00:00.000Z`) : undefined,
          endDateTimeZone: BUSINESS_TIMEZONE,
        });
        const postedEntries = report.activity.postedEntryCount;
        const posted = <T,>(value: T) => (postedEntries ? value : null); // nothing posted is no data, not a zero total
        const money = (n: number) => posted(Math.round(n * 100) / 100);
        const row = {
          id: "financial_summary",
          debitTotal: posted(report.totals.debit),
          creditTotal: posted(report.totals.credit),
          balanced: posted(report.totals.balanced),
          postedEntries,
          latestPostedDate: businessDate(report.activity.latestPostedDate),
          assetTotal: money(report.asset.total),
          liabilityTotal: money(report.liability.total),
          equityTotal: money(report.equity.total),
          incomeTotal: money(report.income.total),
          expenseTotal: money(report.expense.total),
        };
        return readResult("financial_summary", [row]);
      },
    },
  },
};
