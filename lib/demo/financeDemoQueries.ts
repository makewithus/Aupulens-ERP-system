import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import BankStatement from "@/models/finance/BankStatement";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { DEMO_TENANT_ID } from "./config";

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface DemoAccountRow {
  accountId: string;
  code: string;
  name: string;
  statementGroup: string;
  internalGroup: string;
  amount: number; // Credit-positive for income, debit-positive for expense/asset
}

export interface DemoPnlSection {
  title: string;
  kind: "income" | "expense";
  total: number;
  accounts: DemoAccountRow[];
}

export interface DemoBankLineView {
  id: string;
  date: string;
  narration: string;
  amount: number;
  kind: "receipt" | "vendor_payment" | "unknown_credit" | "tds_short_receipt" | "other";
  bucket: "matched" | "review" | "unknown";
  matchReason: string;
}

export async function getDemoFinanceOverview(tenantId = DEMO_TENANT_ID) {
  const [accounts, accountTypes, agg, attentionItems, bankStmt, openInvoices, openBills, sriLakshmiBill] =
    await Promise.all([
      Account.find({ tenantId }).lean(),
      AccountType.find({ tenantId }).lean(),
      JournalEntry.aggregate<{
        _id: string;
        debit: number;
        credit: number;
      }>([
        { $match: { tenantId, status: DOCUMENT_STATUS.POSTED } },
        { $unwind: "$lineIds" },
        {
          $group: {
            _id: { $toString: "$lineIds.accountId" },
            debit: { $sum: "$lineIds.debit" },
            credit: { $sum: "$lineIds.credit" },
          },
        },
      ]),
      AiAttentionItem.find({ tenantId }).sort({ createdAt: 1 }).lean(),
      BankStatement.findOne({ tenantId }).lean(),
      SalesInvoice.find({
        tenantId,
        status: { $in: ["saved", "partially_paid", "overdue"] },
      })
        .populate("customerId", "header gstin address_tab sales_purchase_tab contact_details")
        .sort({ dueDate: 1 })
        .lean(),
      Invoice.find({
        tenantId,
        moveType: "in_invoice",
        paymentState: { $ne: "paid" },
      })
        .populate("vendorId", "name contactEmail state")
        .sort({ dueDate: 1 })
        .limit(25)
        .lean(),
      Invoice.findOne({
        tenantId,
        moveType: "in_invoice",
        migrationVendorSourceId: "VEN-005",
      })
        .sort({ invoiceDate: -1 })
        .lean(),
    ]);

  const typeNameById = new Map<string, string>();
  for (const t of accountTypes) {
    typeNameById.set(String(t._id), t.name);
  }

  const netById = new Map<string, { debit: number; credit: number }>();
  for (const row of agg) {
    netById.set(row._id, { debit: round2(row.debit), credit: round2(row.credit) });
  }

  const balanceByCode = new Map<string, number>();
  for (const acc of accounts) {
    const t = netById.get(String(acc._id)) || { debit: 0, credit: 0 };
    if (acc.code) {
      balanceByCode.set(acc.code, round2(t.debit - t.credit));
    }
  }

  const bankBalance = balanceByCode.get("111100") || 0;
  const receivablesTotal = balanceByCode.get("112100") || 0;
  const payablesTotal = Math.abs(balanceByCode.get("210100") || 0);
  const inventoryTotal = round2(
    (balanceByCode.get("113100") || 0) +
      (balanceByCode.get("113300") || 0) +
      (balanceByCode.get("113400") || 0),
  );

  // Classify open bank lines into matched / review / unknown
  const rawLines = (bankStmt?.lineIds || []) as Array<{
    _id: unknown;
    date: Date;
    payment_ref?: string;
    amount: number;
    isReconciled?: boolean;
  }>;
  const openBankLines: DemoBankLineView[] = [];
  for (const line of rawLines) {
    if (line.isReconciled) continue;
    const ref = line.payment_ref || "";
    const isUnknown = Math.abs(line.amount - 23600) < 0.01 && line.amount > 0;
    const isShortReceipt = /SHORT|TDS/i.test(ref);
    let bucket: DemoBankLineView["bucket"] = "matched";
    let kind: DemoBankLineView["kind"] = line.amount >= 0 ? "receipt" : "vendor_payment";
    let matchReason = line.amount >= 0 ? "Matched receipt UTR & exact invoice amount" : "Matched vendor payout ref & amount";

    if (isUnknown) {
      bucket = "unknown";
      kind = "unknown_credit";
      matchReason = "No matching invoice or remittance advice (HDFCN52611)";
    } else if (isShortReceipt || (line.amount > 0 && openBankLines.filter((x) => x.bucket === "review").length < 2)) {
      bucket = "review";
      kind = "tds_short_receipt";
      matchReason = "Customer remitted net of ~2% TDS — confirm 194C/194J deduction";
    }

    openBankLines.push({
      id: String(line._id),
      date: new Date(line.date).toISOString().slice(0, 10),
      narration: ref || "NEFT transfer",
      amount: round2(line.amount),
      kind,
      bucket,
      matchReason,
    });
  }

  const nowMs = Date.now();
  const receivableRows = openInvoices
    .map((inv: any) => {
      const paid = (inv.payments || []).reduce((s: number, p: any) => s + Number(p.amount || 0), 0);
      const outstanding = Math.max(0, round2((inv.totalAmount || 0) - paid));
      const dueMs = new Date(inv.dueDate).getTime();
      const overdueDays = Math.max(0, Math.floor((nowMs - dueMs) / 86_400_000));
      const cust = inv.customerId || {};
      return {
        id: String(inv._id),
        number: inv.number,
        customerName: cust.header?.name || "Customer",
        customerCity: cust.address_tab?.city || "",
        gstin: cust.gstin || "",
        email: cust.contact_details?.email || "",
        invoiceDate: new Date(inv.invoiceDate).toISOString().slice(0, 10),
        dueDate: new Date(inv.dueDate).toISOString().slice(0, 10),
        totalAmount: round2(inv.totalAmount || 0),
        outstanding,
        overdueDays,
        status: inv.status,
      };
    })
    .filter((row) => row.outstanding > 0.5);

  // Schedule III P&L grouped by AccountType statementGroup
  const GROUP_ORDER: Array<{ title: string; kind: "income" | "expense" }> = [
    { title: "Revenue from operations", kind: "income" },
    { title: "Other income", kind: "income" },
    { title: "Cost of materials consumed", kind: "expense" },
    { title: "Employee benefits expense", kind: "expense" },
    { title: "Finance costs", kind: "expense" },
    { title: "Depreciation and amortisation", kind: "expense" },
    { title: "Other expenses", kind: "expense" },
  ];

  const sectionMap = new Map<string, DemoPnlSection>();
  for (const g of GROUP_ORDER) {
    sectionMap.set(g.title, { title: g.title, kind: g.kind, total: 0, accounts: [] });
  }

  for (const acc of accounts) {
    if (acc.internal_group !== "income" && acc.internal_group !== "expense") continue;
    const stmtGroup =
      typeNameById.get(String(acc.accountType)) ||
      (acc.internal_group === "income" ? "Revenue from operations" : "Other expenses");
    const target =
      sectionMap.get(stmtGroup) ||
      sectionMap.get(acc.internal_group === "income" ? "Other income" : "Other expenses")!;
    const sums = netById.get(String(acc._id)) || { debit: 0, credit: 0 };
    const signed =
      target.kind === "income"
        ? round2(sums.credit - sums.debit)
        : round2(sums.debit - sums.credit);
    if (Math.abs(signed) < 0.01) continue;
    target.accounts.push({
      accountId: String(acc._id),
      code: acc.code || "",
      name: acc.name || acc.accountName || "",
      statementGroup: target.title,
      internalGroup: acc.internal_group || "",
      amount: signed,
    });
    target.total = round2(target.total + signed);
  }

  const pnlSections = GROUP_ORDER.map((g) => {
    const s = sectionMap.get(g.title)!;
    s.accounts.sort((a, b) => a.code.localeCompare(b.code));
    return s;
  });

  const totalIncome = round2(
    pnlSections.filter((s) => s.kind === "income").reduce((acc, s) => acc + s.total, 0),
  );
  const totalExpenses = round2(
    pnlSections.filter((s) => s.kind === "expense").reduce((acc, s) => acc + s.total, 0),
  );

  // Recent Sri Lakshmi bill detail
  let sriLakshmiVendor = null;
  if (sriLakshmiBill) {
    sriLakshmiVendor = await Vendor.findOne({
      tenantId,
      _id: sriLakshmiBill.vendorId,
    }).lean();
  }
  const sriLakshmiPartner = await Customer.findOne({
    tenantId,
    "customFields.vendorCode": "VEN-005",
  }).lean();

  const ven023Attention = attentionItems.find((i: any) => i.workflowId === "payment_approval");

  return {
    kpis: {
      bankBalance,
      receivablesTotal,
      payablesTotal,
      inventoryTotal,
      openInvoicesCount: receivableRows.length,
      openBillsCount: openBills.length,
      totalIncome,
      totalExpenses,
      netProfit: round2(totalIncome - totalExpenses),
    },
    attentionItems: attentionItems.map((i: any) => ({
      id: String(i._id),
      workflowId: i.workflowId,
      priority: i.priority,
      what: i.what,
      why: i.why,
      impactAmount: i.impactAmount || null,
      status: i.status,
      resolvedAt: i.resolvedAt || null,
      evidence: i.evidence || [],
    })),
    heldPayment: ven023Attention
      ? {
          attentionId: String(ven023Attention._id),
          vendorCode: "VEN-023",
          vendorName: "Coimbatore Heat Treaters LLP",
          gstin: "33AAQFC5521K1Z2",
          amount: ven023Attention.impactAmount || 480000,
          reason: ven023Attention.why,
          status: ven023Attention.status,
          resolvedAt: ven023Attention.resolvedAt || null,
        }
      : null,
    sriLakshmiBill: sriLakshmiBill
      ? {
          id: String(sriLakshmiBill._id),
          billNumber: sriLakshmiBill.name,
          vendorBillNo: (sriLakshmiBill as any).migrationOriginalBillNumber || "SRI-4704",
          vendorName: sriLakshmiVendor?.name || "Sri Lakshmi Castings",
          gstin: sriLakshmiPartner?.gstin || "33AABCC2998O1Z2",
          poReference: sriLakshmiBill.poReference || "PO/2026-27/0113",
          invoiceDate: new Date(sriLakshmiBill.invoiceDate).toISOString().slice(0, 10),
          dueDate: new Date(sriLakshmiBill.dueDate).toISOString().slice(0, 10),
          amountUntaxed: round2(sriLakshmiBill.amountUntaxed || 0),
          amountTax: round2(sriLakshmiBill.amountTax || 0),
          amountTotal: round2(sriLakshmiBill.amountTotal || 0),
          poMatchStatus: sriLakshmiBill.poMatchStatus || "matched",
          poMatchType: sriLakshmiBill.poMatchType || "3_way",
          lines: (sriLakshmiBill.invoiceLines || []).map((l: any) => ({
            name: l.name,
            taxable: round2(l.priceSubtotal || 0),
            taxRate: l.taxRate || 18,
          })),
        }
      : null,
    receivables: receivableRows,
    bankActivity: {
      statementId: bankStmt ? String(bankStmt._id) : null,
      accountName: bankStmt?.header?.name || "HDFC Bank Current A/c 50200012345678",
      openingBalance: round2(bankStmt?.header?.balance_start || 0),
      closingBalance: round2(bankStmt?.header?.balance_end_real || 0),
      totalLines: rawLines.length,
      reconciledLines: rawLines.length - openBankLines.length,
      openCount: openBankLines.length,
      matchedCount: openBankLines.filter((l) => l.bucket === "matched").length,
      reviewCount: openBankLines.filter((l) => l.bucket === "review").length,
      unknownCount: openBankLines.filter((l) => l.bucket === "unknown").length,
      openLines: openBankLines,
    },
    pnl: {
      sections: pnlSections,
      totalIncome,
      totalExpenses,
      netProfit: round2(totalIncome - totalExpenses),
    },
  };
}

