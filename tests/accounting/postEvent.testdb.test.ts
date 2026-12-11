/**
 * LED-03 & LED-04 (FTG pp. 38-40, 57, 60) on real local disposable MongoDB replica set (port 27183):
 * - Tests every single one of the 13 PostingError codes
 * - Idempotency (same event twice posts once; changed payload -> DUPLICATE)
 * - dryRun / preview() equality without persistence
 * - Tenant rule override over platform '*' rule
 * - Golden tests G3 (₹1,18,000 intra-state bill -> BS & INV-1..3) and G4 (194-I TDS ₹60k vs ₹25k)
 * - reverseEntry() + period lock + double-reversal rejection
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import FxRate from "@/models/finance/FxRate";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PeriodClosing from "@/models/finance/PeriodClosing";
import PostingRule from "@/models/finance/PostingRule";
import TransactionLock from "@/models/finance/TransactionLock";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import Organization from "@/models/admin/Organization";
import AccountRole from "@/models/finance/AccountRole";
import Payroll from "@/models/hr/Payroll";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { postEvent, preview, reverseEntry, type Actor, type BusinessEventInput } from "@/lib/accounting/postEvent";
import { PERIOD_CLOSING_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-led03";
const USER1 = new mongoose.Types.ObjectId().toString();
const USER2 = new mongoose.Types.ObjectId().toString();
const ACTOR1: Actor = { kind: "user", id: USER1, name: "Accountant A" };
const ACTOR2: Actor = { kind: "user", id: USER2, name: "Controller B", permissions: ["finance.close.override"] };

let expenseAcc: any;
let rentAcc: any;
let revAcc: any;
let bankAcc: any;
let groupAcc: any;
let inactiveAcc: any;
let arAcc: any;
let apAcc: any;
let vendorId: string;

const billEvent = (docId: string, overrides: Partial<BusinessEventInput> = {}): BusinessEventInput => ({
  type: "purchase.bill.approved",
  version: 1,
  docId,
  docNumber: `BILL-${docId.slice(-4)}`,
  occurredAt: new Date("2026-06-15T10:00:00Z"),
  payload: {
    docNumber: `BILL-${docId.slice(-4)}`,
    partnerId: vendorId,
    total: 118000,
    supplierState: "Maharashtra",
    placeOfSupply: "Maharashtra",
    lines: [{ accountId: String(expenseAcc._id), taxable: 100000, description: "Office laptops" }],
    taxes: [
      { kind: "CGST", amount: 9000, itcEligible: true, rate: 9, base: 100000 },
      { kind: "SGST", amount: 9000, itcEligible: true, rate: 9, base: 100000 },
    ],
  },
  ...overrides,
});

describe.skipIf(!run)("LED-03 & LED-04 postEvent, preview, reverseEntry and G1-G4", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Account.init(), AccountRole.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init(),
      PostingRule.init(), PeriodClosing.init(), TransactionLock.init(), FiscalYearClose.init(), Organization.init(), Payroll.init(),
    ]);

    await Organization.create({ name: T, subdomain: T, ownerUserId: USER1, settings: { ledger: { v2: { reports: true } } } });
    await applyStartingChart({ tenantId: T, createdBy: USER1, rows: inStartingChart(["trading"]) });
    await seedPackAccountRoles(T, { userId: USER1 });

    expenseAcc = await Account.findOne({ tenantId: T, code: "610520", isActive: { $ne: false } }).lean() || await Account.findOne({ tenantId: T, code: "610310", isActive: { $ne: false } }).lean();
    rentAcc = await Account.findOne({ tenantId: T, code: "610310", isActive: { $ne: false } }).lean() || expenseAcc;
    revAcc = await Account.findOne({ tenantId: T, code: "410310", isActive: { $ne: false } }).lean() || await Account.findOne({ tenantId: T, accountClass: "revenue", isActive: { $ne: false } }).lean();
    bankAcc = await Account.findOne({ tenantId: T, code: "110210", isActive: { $ne: false } }).lean();
    arAcc = await Account.findOne({ tenantId: T, code: "112110", isActive: { $ne: false } }).lean();
    apAcc = await Account.findOne({ tenantId: T, code: "210110", isActive: { $ne: false } }).lean();
    expect(expenseAcc && revAcc && bankAcc && arAcc && apAcc).toBeTruthy();

    groupAcc = await Account.create({ tenantId: T, code: "610000", accountCode: "610000", name: "Expense Header", accountName: "Expense Header", accountClass: "group", isPosting: false });
    inactiveAcc = await Account.create({ tenantId: T, code: "610998", accountCode: "610998", name: "Old Inactive", accountName: "Old Inactive", accountClass: "other_expense", isActive: false, status: "inactive" });
    vendorId = String((await Customer.create({ tenantId: T, header: { name: "Ledger Vendor", displayName: "Ledger Vendor", is_company: true }, createdBy: USER1 }))._id);
  }, 60_000);

  afterEach(async () => {
    await JournalEntry.deleteMany({ tenantId: T });
    await JournalLine.deleteMany({ tenantId: T });
    await LedgerBalance.deleteMany({ tenantId: T });
    await PeriodClosing.deleteMany({ tenantId: T });
    await TransactionLock.deleteMany({ tenantId: T });
    await FiscalYearClose.deleteMany({ tenantId: T });
    await PostingRule.deleteMany({ tenantId: T });
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("enforces all 13 PostingError codes", async () => {
    // 1. PAYLOAD_INVALID (zod failure with at path)
    const pInvalid = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b1", { payload: { partnerId: "", total: -5, lines: [] } }));
    expect(pInvalid).toMatchObject({ ok: false, code: "PAYLOAD_INVALID" });
    expect((pInvalid as any).at).toMatch(/^payload/);

    // 2. NO_RULE
    const noRule = await postEvent({ tenantId: T, actor: ACTOR1 }, { type: "unknown.event", docId: "u1", occurredAt: new Date(), payload: {} });
    expect(noRule).toMatchObject({ ok: false, code: "NO_RULE" });

    // 3. RULE_CONDITION_FALSE
    await PostingRule.create({
      tenantId: T, eventType: "custom.gated", version: 1, active: true, when: "amount > 1000", journal: "GEN",
      lines: [{ side: "D", account: { fromPayload: "a" }, amount: "amount", label: "d" }, { side: "C", account: { fromPayload: "b" }, amount: "amount", label: "c" }],
    });
    const condFalse = await postEvent({ tenantId: T, actor: ACTOR1 }, { type: "custom.gated", docId: "g1", occurredAt: new Date(), payload: { amount: 50, a: String(expenseAcc._id), b: String(bankAcc._id) } });
    expect(condFalse).toMatchObject({ ok: false, code: "RULE_CONDITION_FALSE" });

    // 4. UNBALANCED (lines taxable != total beyond ₹1 rounding)
    const unb = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b2", {
      payload: {
        partnerId: vendorId, total: 5000,
        lines: [{ accountId: String(expenseAcc._id), taxable: 1000, description: "Mismatch" }],
      },
    }));
    expect(unb).toMatchObject({ ok: false, code: "UNBALANCED" });

    // 5. ACCOUNT_NOT_FOUND (missing and inactive)
    const missingAcc = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b3", {
      payload: { partnerId: vendorId, total: 1000, lines: [{ accountId: new mongoose.Types.ObjectId().toString(), taxable: 1000 }] },
    }));
    expect(missingAcc).toMatchObject({ ok: false, code: "ACCOUNT_NOT_FOUND" });
    const inactAcc = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b3b", {
      payload: { partnerId: vendorId, total: 1000, lines: [{ accountId: String(inactiveAcc._id), taxable: 1000 }] },
    }));
    expect(inactAcc).toMatchObject({ ok: false, code: "ACCOUNT_NOT_FOUND" });

    // 6. ACCOUNT_IS_GROUP
    const grp = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b4", {
      payload: { partnerId: vendorId, total: 1000, lines: [{ accountId: String(groupAcc._id), taxable: 1000 }] },
    }));
    expect(grp).toMatchObject({ ok: false, code: "ACCOUNT_IS_GROUP" });

    // 7. CONTROL_ACCOUNT_DIRECT (manual journal cannot post straight to AR/AP/GST/TDS)
    const ctrl = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "journal.manual.posted", docId: "m1", occurredAt: new Date("2026-06-15"),
      payload: {
        lines: [
          { accountId: String(arAcc._id), debit: 500, credit: 0, partnerId: vendorId, label: "Direct AR" },
          { accountId: String(revAcc._id), debit: 0, credit: 500, label: "Rev" },
        ],
      },
    });
    expect(ctrl).toMatchObject({ ok: false, code: "CONTROL_ACCOUNT_DIRECT" });

    // 8. PERIOD_LOCKED (TransactionLock)
    await TransactionLock.create({ tenantId: T, module: "purchases", isLocked: true, lockedUpToDate: new Date("2026-06-30") });
    const locked = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b5"));
    expect(locked).toMatchObject({ ok: false, code: "PERIOD_LOCKED" });
    await TransactionLock.deleteMany({ tenantId: T });

    // 9. PERIOD_SOFT_CLOSED (refused without override, allowed + warned with finance.close.override)
    await PeriodClosing.create({ tenantId: T, name: "Jun 2026", fiscalYear: 2026, month: 6, status: PERIOD_CLOSING_STATUS.LOCKED, createdBy: USER1 });
    const softRefused = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b6"));
    expect(softRefused).toMatchObject({ ok: false, code: "PERIOD_SOFT_CLOSED" });
    const softAllowed = await postEvent({ tenantId: T, actor: ACTOR2 }, billEvent("b6"));
    expect(softAllowed).toMatchObject({ ok: true, warnings: [expect.stringMatching(/soft-closed/i)] });
    await PeriodClosing.deleteMany({ tenantId: T });
    await JournalEntry.deleteMany({ tenantId: T });
    await JournalLine.deleteMany({ tenantId: T });
    await LedgerBalance.deleteMany({ tenantId: T });

    // 10. SOD_VIOLATION (same requester and approver)
    const sod = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b7", {
      actors: { requestedBy: ACTOR1, approvedBy: ACTOR1 },
    }));
    expect(sod).toMatchObject({ ok: false, code: "SOD_VIOLATION" });

    // 11. TAX_MISMATCH (intra-state CGST != SGST or IGST on intra-state)
    const taxMismatch = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b8", {
      payload: {
        partnerId: vendorId, total: 118000, supplierState: "Maharashtra", placeOfSupply: "Maharashtra",
        lines: [{ accountId: String(expenseAcc._id), taxable: 100000 }],
        taxes: [
          { kind: "CGST", amount: 10000, itcEligible: true },
          { kind: "SGST", amount: 8000, itcEligible: true },
        ],
      },
    }));
    expect(taxMismatch).toMatchObject({ ok: false, code: "TAX_MISMATCH" });

    // 12. CURRENCY_MISSING_RATE
    const missingFx = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b9", {
      payload: {
        partnerId: vendorId, total: 100, currency: "USD",
        lines: [{ accountId: String(expenseAcc._id), taxable: 100 }],
      },
    }));
    expect(missingFx).toMatchObject({ ok: false, code: "CURRENCY_MISSING_RATE" });

    // Providing FxRate row satisfies currency check
    await FxRate.create({ tenantId: T, fromCurrency: "USD", toCurrency: "INR", rateDate: new Date("2026-06-15"), rate: 84, source: "manual" });
    const withFx = await preview({ tenantId: T, actor: ACTOR1 }, billEvent("b9", {
      payload: { partnerId: vendorId, total: 100, currency: "USD", lines: [{ accountId: String(expenseAcc._id), taxable: 100 }] },
    }));
    expect(withFx.ok).toBe(true);

    // 13. DUPLICATE (same idempotency key, DIFFERENT payload) vs idempotent repeat (same payload posts ONCE)
    const first = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b10"));
    expect(first.ok).toBe(true);
    const repeat = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b10"));
    expect(repeat).toMatchObject({ ok: true, deduped: true, entryId: (first as any).entryId });
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1);

    const dupDiff = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("b10", {
      payload: {
        partnerId: vendorId, total: 1000,
        lines: [{ accountId: String(expenseAcc._id), taxable: 1000, description: "Changed!" }],
      },
    }));
    expect(dupDiff).toMatchObject({ ok: false, code: "DUPLICATE" });
  });

  it("preview matches postEvent exactly without writing anything to the database", async () => {
    const ev = billEvent("prev-1");
    const pre = await preview({ tenantId: T, actor: ACTOR1 }, ev);
    expect(pre.ok).toBe(true);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
    expect(await JournalLine.countDocuments({ tenantId: T })).toBe(0);
    expect(await LedgerBalance.countDocuments({ tenantId: T })).toBe(0);

    const posted = await postEvent({ tenantId: T, actor: ACTOR1 }, ev);
    expect(posted.ok).toBe(true);
    if (pre.ok && posted.ok) {
      expect(posted.lines.map((l) => [String(l.accountId), l.debit, l.credit]))
        .toEqual(pre.lines.map((l) => [String(l.accountId), l.debit, l.credit]));
    }
  });

  it("Golden G3 (B3) + G4 (TDS 194-I) + reverseEntry tie out to the BS and pass INV-1..3", async () => {
    // G3: ₹1,18,000 intra-state bill -> BS reflects asset/input tax + AP liability + loss (expense)
    const g3 = await postEvent({ tenantId: T, actor: ACTOR1 }, billEvent("golden-g3"));
    expect(g3.ok).toBe(true);

    // G4: ₹60,000 rent bill under 194-I posts 10% TDS (6,000 Cr tds_payable, 54,000 Cr AP); ₹25,000 posts no TDS
    const g4Above = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "purchase.bill.approved", docId: "g4-60k", docNumber: "RENT-60", occurredAt: new Date("2026-06-20"),
      payload: {
        docNumber: "RENT-60", partnerId: vendorId, total: 60000,
        lines: [{ accountId: String(rentAcc._id), taxable: 60000, description: "June rent" }],
        tds: { section: "194I", amount: 6000, rate: 10, base: 60000, threshold: 50000 },
      },
    });
    expect(g4Above.ok).toBe(true);
    if (g4Above.ok) {
      expect(g4Above.lines).toHaveLength(3);
      const credits = g4Above.lines.map((l) => l.credit).filter((c) => c > 0).sort((a, b) => a - b);
      expect(credits).toEqual([6000, 54000]);
    }

    const g4Below = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "purchase.bill.approved", docId: "g4-25k", docNumber: "RENT-25", occurredAt: new Date("2026-06-21"),
      payload: {
        docNumber: "RENT-25", partnerId: vendorId, total: 25000,
        lines: [{ accountId: String(rentAcc._id), taxable: 25000, description: "Small warehouse rent" }],
        tds: { section: "194I", amount: 0, rate: 10, base: 25000, threshold: 50000 },
      },
    });
    expect(g4Below.ok).toBe(true);
    if (g4Below.ok) {
      expect(g4Below.lines).toHaveLength(2);
      expect(g4Below.lines.find((l) => l.credit > 0)?.credit).toBe(25000);
    }

    // Balance sheet reads ledger_balances and reflects G3 GST input credit (18,000) & AP + TDS liabilities
    const bs = await buildStatement({ tenantId: T, type: "bs", from: "2026-04-01", to: "2026-06-30" });
    expect(bs.stamp.source).toBe("ledger_store");
    expect(bs.status).toBe("OK");
    const rowMinor = (id: string) => bs.rows.find((r) => r.id === id)?.cells[0]?.amountMinor ?? null;
    expect(rowMinor("bs.total_assets")).toBe(1800000); // ₹18,000 GST input tax asset
    expect(rowMinor("bs.total_equity_and_liabilities")).toBe(1800000); // 197,000 + 6,000 liab - 185,000 loss = 18,000

    // reverseEntry reverses G3 and double reversal returns DUPLICATE
    if (g3.ok) {
      const rev = await reverseEntry({ tenantId: T, actor: ACTOR2 }, g3.entryId, "Vendor cancelled bill", new Date("2026-06-22"));
      expect(rev.ok).toBe(true);
      const rev2 = await reverseEntry({ tenantId: T, actor: ACTOR2 }, g3.entryId, "Again", new Date("2026-06-22"));
      expect(rev2).toMatchObject({ ok: false, code: "DUPLICATE" });
    }

    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  });

  it("supports tenant rule override and seed rules for sales invoice, receipts, manual and payroll", async () => {
    const rSales = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "sales.invoice.issued", docId: "si-1", docNumber: "INV-1", occurredAt: new Date("2026-06-15"),
      payload: {
        docNumber: "INV-1", partnerId: vendorId, total: 10000,
        lines: [{ accountId: String(revAcc._id), taxable: 10000, description: "Consulting" }],
      },
    });
    expect(rSales.ok).toBe(true);

    const rRec = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "sales.payment.received", docId: "rcpt-1", docNumber: "RCPT-1", occurredAt: new Date("2026-06-16"),
      payload: { docNumber: "RCPT-1", partnerId: vendorId, netReceived: 10000, allocated: 10000, unallocated: 0, depositAccountId: String(bankAcc._id) },
    });
    expect(rRec.ok).toBe(true);

    const payrollDoc = await Payroll.create({
      tenantId: T,
      payrollCode: "PAY-JUN",
      status: "reviewed",
      payrollPeriod: { month: 6, year: 2026, startDate: new Date("2026-06-01"), endDate: new Date("2026-06-30") },
      lineItems: [{ employeeId: new mongoose.Types.ObjectId(), employeeCode: "E01", employeeName: "Emp 1", grossSalary: 50000, netSalary: 44700 }],
      totals: { totalGross: 50000, totalNet: 44700 },
    });
    const rPay = await postEvent({ tenantId: T, actor: ACTOR1 }, {
      type: "hr.payroll.finalised", docId: String(payrollDoc._id), docNumber: "PAY-JUN", occurredAt: new Date("2026-06-30"),
      payload: { docNumber: "PAY-JUN", payrollRunId: String(payrollDoc._id), gross: 50000, net: 44700, statutory: 3300, tds: 2000 },
    });
    expect(rPay.ok ? { ok: true } : rPay).toEqual({ ok: true });

    // Tenant override rule beats platform '*'
    const customRule = await PostingRule.create({
      tenantId: T, eventType: "sales.invoice.issued", version: 1, active: true, journal: "SAL",
      lines: [
        { side: "D", account: { byRole: "ar_control" }, partner: "partnerId", amount: "total", label: "Override AR {{docNumber}}" },
        { side: "C", account: { fromPayload: "lines[].accountId" }, foreach: "lines", amount: "lines[].taxable", label: "Override {{lines[].description}}" },
      ],
    });
    const over = await preview({ tenantId: T, actor: ACTOR1 }, {
      type: "sales.invoice.issued", docId: "si-2", docNumber: "INV-2", occurredAt: new Date("2026-06-17"),
      payload: { docNumber: "INV-2", partnerId: vendorId, total: 5000, lines: [{ accountId: String(revAcc._id), taxable: 5000, description: "Custom" }] },
    });
    expect(over.ok).toBe(true);
    if (over.ok) {
      expect(String(over.ruleId)).toBe(String(customRule._id));
      expect(over.lines[0].label).toBe("Override AR INV-2");
    }

    expect((await checkLedgerInvariants(T)).ok).toBe(true);
  });
});

