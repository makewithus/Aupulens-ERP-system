import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Budget from "@/models/finance/Budget";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import Organization from "@/models/admin/Organization";
import Dimension from "@/models/finance/Dimension";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { createAllocationSchedule, executeDriverAllocation } from "@/lib/accounting/allocations";
import { approvePaymentRun, createPaymentRun, settlePaymentRunFeedback } from "@/lib/accounting/paymentRuns";
import { assessTaxCase, createTaxCase, postTaxDemandPayment, resolveTaxCaseOutcome } from "@/lib/accounting/taxCases";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { TransactionLockError } from "@/lib/accounting/transactionLock";
import type { JournalOrigin } from "@/lib/accounting/postingGuard";
import { closeFiscalYear, YearEndError } from "@/lib/accounting/yearEndClose";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { approveRunNote, finalizeStatementRun, generateStatementRun } from "@/lib/accounting/statements/statementRuns";
import { notesTemplate } from "@/lib/accounting/statements/notes";
import { buildAuditorStatutoryPack, renderAuditorPackXlsx } from "@/lib/accounting/statements/auditorPack";
import { checkLedgerInvariants, checkExtendedInvariants } from "@/lib/accounting/invariants";
import { verifyAuditChain } from "@/lib/audit/chain";
import { orchestrateCloseRun, advanceCloseRunState, decideCloseRunLock } from "@/lib/agents/proactive/closeOrchestrator";
import { BUDGET_PERIOD, BUDGET_SEGMENT, BUDGET_STATUS, DOCUMENT_STATUS } from "@/lib/constants/statuses";

/**
 * §67.15 (PRD §67 pp. 52-53) + GT-FIN-E07 / GT-FIN-E09:
 * 14-month continuous ledger verification simulation spanning FY 2025-26 (Apr 2025 - Mar 2026)
 * through year-end close and into Months 13-14 (Apr - May 2026, FY 2026-27), plus
 * §62.1.11 Auditor-Ready Statutory Pack export & verification.
 */

export interface FourteenMonthSimReport {
  tenantId: string;
  monthsSimulated: number;
  fy2526ProfitMinor: number;
  closingBsAssetsMinor: number;
  openingNextFyAssetsMinor: number;
  closingBsEqualsNextOpening: boolean;
  nextFyOpeningPlNetMinor: number;
  backdatedPostRefused: boolean;
  backdatedRefusalCode: string;
  finE01RunSettled: boolean;
  gtTax01Verified: boolean;
  gtFinE07PlantShareMinor: number;
  gtFinE07OfficeShareMinor: number;
  gtFinE09NovBudgetVarianceMinor: number;
  managementVsStatutoryTie: boolean;
  finalizedRunId: string;
  finalizedRunStatus: string;
  auditorPackSheetsCount: number;
  invariantsOk: boolean;
  extendedInvariantsOk: boolean;
  auditChainOk: boolean;
}

type SimAcctKey =
  | "bank"
  | "ar"
  | "ap"
  | "deposit"
  | "taxRefund"
  | "ppe"
  | "accumDepr"
  | "borrowing"
  | "shareCapital"
  | "retainedEarnings"
  | "ociReserve"
  | "revenue"
  | "power"
  | "rent"
  | "salary"
  | "deprExp";

const SIM_ACCOUNTS: Record<SimAcctKey, { accountClass: string; name?: RegExp }> = {
  bank: { accountClass: "bank" },
  ar: { accountClass: "trade_receivable" },
  ap: { accountClass: "trade_payable" },
  deposit: { accountClass: "deposit" },
  taxRefund: { accountClass: "tax_input" },
  ppe: { accountClass: "ppe", name: /^Computers$/i },
  accumDepr: { accountClass: "accumulated_depreciation", name: /computers/i },
  borrowing: { accountClass: "borrowing", name: /Term loans/i },
  shareCapital: { accountClass: "share_capital" },
  retainedEarnings: { accountClass: "retained_earnings" },
  ociReserve: { accountClass: "reserves" },
  revenue: { accountClass: "revenue", name: /Sale of/i },
  power: { accountClass: "other_expense", name: /Power and fuel/i },
  rent: { accountClass: "other_expense", name: /^Rent$/i },
  salary: { accountClass: "employee_cost", name: /Salaries and wages/i },
  deprExp: { accountClass: "depreciation_expense" },
};

export async function runFourteenMonthSimulation(tenantId: string): Promise<FourteenMonthSimReport> {
  const adminOid = new mongoose.Types.ObjectId();
  const cfoOid = new mongoose.Types.ObjectId();
  const adminId = String(adminOid);
  const cfoId = String(cfoOid);

  await Organization.create({
    name: "Sim 14M Manufacturing Pvt Ltd",
    subdomain: tenantId,
    ownerUserId: adminOid,
    settings: {
      country: "IN",
      timezone: "Asia/Kolkata",
      ledger: { v2: { reports: true } },
    },
  });

  await applyStartingChart({
    tenantId,
    createdBy: adminId,
    rows: inStartingChart(["manufacturing", "ind-as"]),
  });
  const ids = {} as Record<SimAcctKey, string>;
  for (const [key, spec] of Object.entries(SIM_ACCOUNTS) as Array<[SimAcctKey, { accountClass: string; name?: RegExp }]>) {
    const query: Record<string, unknown> = { tenantId, accountClass: spec.accountClass };
    if (spec.name) query.name = spec.name;
    const doc = await Account.findOne(query).select("_id").lean<{ _id?: unknown } | null>();
    if (!doc?._id) throw new Error(`Missing chart account for ${key} (${spec.accountClass})`);
    ids[key] = String(doc._id);
  }
  await setRoleAccount(tenantId, "retained_earnings", ids.retainedEarnings, { userId: adminId });
  await setRoleAccount(tenantId, "oci_reserve", ids.ociReserve, { userId: adminId });
  await setRoleAccount(tenantId, "ap_control", ids.ap, { userId: adminId });

  const [plantDim, officeDim] = await Dimension.create([
    { tenantId, kind: "department", code: "PLANT", name: "Manufacturing Plant", active: true },
    { tenantId, kind: "department", code: "OFFICE", name: "Corporate Office", active: true },
  ]);

  const customerOid = new mongoose.Types.ObjectId();
  const vendorDoc = await Customer.create({
    tenantId,
    header: { name: "State Power Utility MSME" },
    contact_details: { email: "power@utility.in", phone: "9888877770" },
    createdBy: adminId,
  });
  const vendorOid = vendorDoc._id as mongoose.Types.ObjectId;

  const post = async (
    dateStr: string,
    lines: Array<{ acct: SimAcctKey; debit?: number; credit?: number; label: string; partnerId?: mongoose.Types.ObjectId; dimensions?: Record<string, string> }>,
    ref: string,
    origin: JournalOrigin = "manual",
  ) =>
    createPostedJournalEntry({
      tenantId,
      origin,
      voucherType: "journal",
      header: { journalType: "general", date: new Date(`${dateStr}T06:30:00.000Z`), ref },
      lineIds: lines.map((l) => ({
        accountId: new mongoose.Types.ObjectId(ids[l.acct]),
        debit: l.debit ?? 0,
        credit: l.credit ?? 0,
        label: l.label,
        ...(l.partnerId ? { partnerId: l.partnerId } : {}),
        ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      })),
      createdBy: adminId,
    });

  // Month 1 (Apr 2025): Capital ₹50L + Machinery ₹12L + Term Loan ₹10L
  await post("2025-04-01", [
    { acct: "bank", debit: 5_000_000, label: "Share capital inflow" },
    { acct: "shareCapital", credit: 5_000_000, label: "Issued share capital" },
  ], "M01 Opening Capital", "opening_balance");
  await post("2025-04-10", [
    { acct: "ppe", debit: 1_200_000, label: "CNC Machinery" },
    { acct: "bank", credit: 1_200_000, label: "Machinery payment" },
  ], "M01 Capex");
  await post("2025-04-15", [
    { acct: "bank", debit: 1_000_000, label: "Term loan drawdown" },
    { acct: "borrowing", credit: 1_000_000, label: "HDFC Term Loan" },
  ], "M01 Borrowing");

  // GT-FIN-E09: Seed November budget for Power & Utilities = ₹6,50,000
  await Budget.create({
    tenantId,
    name: "FY2025-26 Operating Budget",
    fiscalYear: "Apr 2025 - Mar 2026",
    period: BUDGET_PERIOD.MONTHLY,
    status: BUDGET_STATUS.ACTIVE,
    createdBy: adminOid,
    lines: [
      {
        accountId: new mongoose.Types.ObjectId(ids.power),
        segment: BUDGET_SEGMENT.EXPENSE,
        amounts: [{ periodLabel: "Nov 2025", amount: 650_000 }],
      },
    ],
  });

  // Months 1..12 (Apr 2025 - Mar 2026) operating cadence
  const fyMonths: Array<[number, number]> = [
    [2025, 4], [2025, 5], [2025, 6], [2025, 7], [2025, 8], [2025, 9],
    [2025, 10], [2025, 11], [2025, 12], [2026, 1], [2026, 2], [2026, 3],
  ];

  let gtFinE07PlantShareMinor = 0;
  let gtFinE07OfficeShareMinor = 0;
  let finE01RunSettled = false;

  for (const [y, m] of fyMonths) {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    // Monthly sales invoice ₹10,00,000 + immediate cash collection (zero stale AR open items unless intentional)
    await post(`${ym}-12`, [
      { acct: "ar", debit: 1_000_000, label: `Customer Inv ${ym}`, partnerId: customerOid },
      { acct: "revenue", credit: 1_000_000, label: `Sales ${ym}` },
    ], `Sales ${ym}`);
    await post(`${ym}-20`, [
      { acct: "bank", debit: 1_000_000, label: `Collection ${ym}` },
      { acct: "ar", credit: 1_000_000, label: `Receipt ${ym}`, partnerId: customerOid },
    ], `Collection ${ym}`);

    // Monthly payroll ₹2,00,000
    await post(`${ym}-28`, [
      { acct: "salary", debit: 200_000, label: `Payroll ${ym}` },
      { acct: "bank", credit: 200_000, label: `Salary payout ${ym}` },
    ], `Payroll ${ym}`);

    // GT-FIN-E07 (in Oct 2025): ₹3,00,000 rent via real AllocationSchedule + executeDriverAllocation, read back from ledger statement
    if (ym === "2025-10") {
      const sched = await createAllocationSchedule(tenantId, {
        name: "Facility Rent Allocation",
        targetAccountId: ids.rent,
        offsetAccountId: ids.bank,
        driverType: "area",
        frequency: "monthly",
        targets: [
          { label: "Plant", weight: 60, dimensions: { departmentId: String(plantDim._id) } },
          { label: "Office", weight: 40, dimensions: { departmentId: String(officeDim._id) } },
        ],
        createdBy: adminId,
      });
      await executeDriverAllocation(tenantId, String(sched._id), {
        poolMinor: 30_000_000,
        date: new Date("2025-10-25T06:30:00.000Z"),
        userId: adminId,
      });
      const deptPl = await buildStatement({
        tenantId,
        type: "pl",
        from: "2025-10-01",
        to: "2025-10-31",
        columns: "total",
        breakdown: ["department"],
        view: "statutory",
      });
      const rentRow = deptPl.rows.find((r) => r.accountId === ids.rent);
      const plantIdx = deptPl.columns.findIndex((c) => c.dims?.departmentId === String(plantDim._id));
      const officeIdx = deptPl.columns.findIndex((c) => c.dims?.departmentId === String(officeDim._id));
      gtFinE07PlantShareMinor = plantIdx >= 0 ? (rentRow?.cells?.[plantIdx]?.amountMinor ?? 0) : 0;
      gtFinE07OfficeShareMinor = officeIdx >= 0 ? (rentRow?.cells?.[officeIdx]?.amountMinor ?? 0) : 0;
    }

    // GT-FIN-E09 + FIN-E01 (in Nov 2025): Power actual ₹7,00,000 booked to AP, then paid via SoD payment run
    if (ym === "2025-11") {
      await post(`${ym}-26`, [
        { acct: "power", debit: 700_000, label: "Nov Power Utility Bill", partnerId: vendorOid },
        { acct: "ap", credit: 700_000, label: "Nov Power AP", partnerId: vendorOid },
      ], "GT-FIN-E09 Power Actual");
      const bill = await Invoice.create({
        tenantId,
        name: "PWR-2025-11",
        moveType: "in_invoice",
        partnerId: vendorOid,
        payableAccountId: new mongoose.Types.ObjectId(ids.ap),
        invoiceDate: new Date("2025-11-26T00:00:00.000Z"),
        dueDate: new Date("2025-11-30T00:00:00.000Z"),
        amountTotal: 700_000,
        amountResidual: 700_000,
        state: DOCUMENT_STATUS.POSTED,
        paymentState: "not_paid",
        createdBy: adminId,
      });
      const payRun = await createPaymentRun(tenantId, {
        billIds: [String(bill._id)],
        bankAccountId: ids.bank,
        createdBy: adminId,
        bankDetailsByParty: [
          { partyId: String(vendorOid), isMsme: true, accountNumber: "445566778899", ifsc: "HDFC0001234" },
        ],
      });
      await approvePaymentRun(tenantId, String(payRun._id), cfoId, { confirmBankOverrides: true });
      const settled = await settlePaymentRunFeedback(
        tenantId,
        String(payRun._id),
        [{ billId: String(bill._id), status: "confirmed" }],
        cfoId,
        new Date("2025-11-29T06:30:00.000Z"),
      );
      finE01RunSettled = settled.status === "settled";
    }

    // Quarter-end depreciation (Jun, Sep, Dec, Mar) ₹30,000/qtr
    if ([6, 9, 12, 3].includes(m)) {
      await post(`${ym}-28`, [
        { acct: "deprExp", debit: 30_000, label: `Depreciation Q ${ym}` },
        { acct: "accumDepr", credit: 30_000, label: `Accum Depr ${ym}` },
      ], `Depreciation ${ym}`);
    }
  }

  // GT-TAX-01 (in Dec 2025): 100% contingent notice + appeal pre-deposit (BS only) + appeal win -> zero FY P&L impact
  const simTaxCase = await createTaxCase(tenantId, {
    caseNumber: "SIM-GST-SCN-01",
    authority: "GST",
    periodLabel: "FY 2025-26",
    noticeType: "scn",
    taxMinor: 100_000_00,
    interestMinor: 0,
    penaltyMinor: 0,
    userId: adminId,
  });
  await assessTaxCase(tenantId, String(simTaxCase._id), { probableTaxMinor: 0 });
  await postTaxDemandPayment(tenantId, {
    taxCaseId: String(simTaxCase._id),
    targetAccountId: ids.deposit,
    bankAccountId: ids.bank,
    amountMinor: 6_000_00,
    kind: "pre_deposit",
    date: new Date("2025-12-10T06:30:00.000Z"),
    userId: adminId,
  });
  const wonCase = await resolveTaxCaseOutcome(tenantId, String(simTaxCase._id), "won", {
    targetAccountId: ids.taxRefund,
    depositAccountId: ids.deposit,
    date: new Date("2026-01-20T06:30:00.000Z"),
    userId: adminId,
  });
  const gtTax01Verified = wonCase.taxCase.stage === "won" && wonCase.taxCase.refundReceivableMinor === 6_000_00;

  // GT-FIN-E09 verification via buildStatement PL compare: "budget"
  const novBudgetPl = await buildStatement({
    tenantId,
    type: "pl",
    from: "2025-11-01",
    to: "2025-11-30",
    columns: "total",
    view: "management",
    compare: "budget",
  });
  const powerRow = novBudgetPl.rows.find((r) => r.accountId === ids.power);
  // Actual ₹7,00,000 (70_000_000p) vs Budget ₹6,50,000 (65_000_000p) -> variance col[2] = +5_000_000p
  const actualPowerMinor = powerRow?.cells?.[0]?.amountMinor ?? 0;
  const budgetPowerMinor = powerRow?.cells?.[1]?.amountMinor ?? 0;
  const variancePowerMinor = powerRow?.cells?.[2]?.amountMinor ?? (actualPowerMinor - budgetPowerMinor);
  const gtFinE09NovBudgetVarianceMinor = Math.abs(variancePowerMinor);

  // Management vs Statutory P&L tie check for FY 2025-26 prior to year-end close
  const [statPl, mgmtPl] = await Promise.all([
    buildStatement({ tenantId, type: "pl", from: "2025-04-01", to: "2026-03-31", view: "statutory" }),
    buildStatement({ tenantId, type: "pl", from: "2025-04-01", to: "2026-03-31", view: "management" }),
  ]);
  const statProfit = statPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;
  const mgmtProfit = mgmtPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;
  const managementVsStatutoryTie = statProfit === mgmtProfit && statProfit > 0;

  // Generate & Finalize Schedule III Statutory StatementRun BEFORE closeFiscalYear (so FY P&L figures are live!)
  const tpl = notesTemplate("IN");
  const disclosures: Record<string, string> = {};
  for (const n of tpl.notes) disclosures[n.id] = `Verified ${n.title} disclosure for FY 2025-26.`;
  const questionnaire: Record<string, string> = {};
  for (const q of tpl.questionnaire) questionnaire[q.id] = "Not applicable / none identified.";
  const ratioExplanations: Record<string, string> = {};
  const div2Ratios = (tpl.ratios as unknown as Record<string, Array<{ id: string }>>)?.["IN-S3-DIV2"] ?? [];
  for (const r of div2Ratios) ratioExplanations[r.id] = "First full year of operations in simulation.";

  const runDraft = await generateStatementRun({
    tenantId,
    layoutId: "IN-S3-DIV2",
    from: "2025-04-01",
    to: "2026-03-31",
    unit: "rupees",
    userId: adminId,
    facts: {
      currentPortions: { [ids.borrowing]: 25_000_000 }, // ₹2,50,000 current maturity split
      disclosures,
      questionnaire,
      ratioExplanations,
      weightedAverageShares: 500_000,
    },
  });
  for (const note of runDraft.notes.filter((n) => n.applicable)) {
    await approveRunNote({ tenantId, runId: String(runDraft._id), noteId: note.noteId, userId: adminId });
  }
  const finalRun = await finalizeStatementRun({ tenantId, runId: String(runDraft._id), userId: adminId });

  // March 2026 year-end close orchestration + two-person lock + closeFiscalYear (profit -> Retained Earnings)
  await orchestrateCloseRun(tenantId, 2026, 3, { asOf: new Date("2026-04-05T10:00:00Z"), defaultOwnerId: adminId });
  const lockRequest = await advanceCloseRunState({
    tenantId,
    fiscalYear: 2026,
    month: 3,
    targetState: "locked",
    actor: { kind: "user", id: adminId, role: "admin" },
  });
  await decideCloseRunLock({
    tenantId,
    requestId: String(lockRequest.lockApprovalRequestId),
    actor: { kind: "user", id: cfoId, role: "admin" },
    decision: "approve",
  });
  // Ensure FY 2025-26 closed (if orchestrate didn't close via CloseRun check or fallback)
  let fy2526ProfitMinor = statProfit;
  try {
    const closeOut = await closeFiscalYear(tenantId, "2025-26", { userId: adminId, userRole: "admin" });
    fy2526ProfitMinor = closeOut.profitMinor;
  } catch (err) {
    if (!(err instanceof YearEndError && err.code === "ALREADY_CLOSED")) throw err;
  }

  // AT-29 check: back-dated posting into closed FY 2025-26 must be refused specifically as closed/locked
  let backdatedPostRefused = false;
  let backdatedRefusalCode = "";
  try {
    await post("2026-02-15", [
      { acct: "power", debit: 1000, label: "Backdated attempt" },
      { acct: "bank", credit: 1000, label: "Backdated cash" },
    ], "Illegal backdated post");
  } catch (err) {
    if (err instanceof FiscalYearClosedError || err instanceof YearEndError || err instanceof TransactionLockError) {
      backdatedPostRefused = true;
      backdatedRefusalCode = String((err as { code?: string }).code ?? err.name);
    } else {
      throw err;
    }
  }

  // Continuity check on Month 13 boundary (2026-03-31 closing BS === 2026-04-01 opening BS; FY26-27 P&L starts at 0)
  const [closingBs, openingNextBs, preAprPl] = await Promise.all([
    buildStatement({ tenantId, type: "bs", from: "2025-04-01", to: "2026-03-31", view: "statutory" }),
    buildStatement({ tenantId, type: "bs", from: "2026-04-01", to: "2026-04-01", view: "statutory" }),
    buildStatement({ tenantId, type: "pl", from: "2026-04-01", to: "2026-04-01", view: "statutory" }),
  ]);
  const closingBsAssetsMinor = closingBs.rows.find((r) => r.id === "bs.total_assets")?.cells?.[0]?.amountMinor ?? 0;
  const openingNextFyAssetsMinor = openingNextBs.rows.find((r) => r.id === "bs.total_assets")?.cells?.[0]?.amountMinor ?? 0;
  const closingBsEqualsNextOpening = closingBsAssetsMinor > 0 && closingBsAssetsMinor === openingNextFyAssetsMinor;
  const nextFyOpeningPlNetMinor = preAprPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;

  // Months 13 & 14 (Apr & May 2026, FY 2026-27) operations
  for (const [y, m] of [[2026, 4], [2026, 5]] as const) {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    await post(`${ym}-15`, [
      { acct: "bank", debit: 1_100_000, label: `New FY Sales ${ym}` },
      { acct: "revenue", credit: 1_100_000, label: `New FY Revenue ${ym}` },
    ], `Sales ${ym}`);
    await post(`${ym}-28`, [
      { acct: "salary", debit: 210_000, label: `New FY Payroll ${ym}` },
      { acct: "bank", credit: 210_000, label: `New FY Payout ${ym}` },
    ], `Payroll ${ym}`);
  }

  // §62.1.11 Auditor-Ready Statutory Pack export (XLSX + JSON) & system invariants
  const pack = await buildAuditorStatutoryPack(tenantId, String(finalRun._id));
  const packXlsx = await renderAuditorPackXlsx(pack);
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(packXlsx as any);

  const [inv, ext, chain] = await Promise.all([
    checkLedgerInvariants(tenantId),
    checkExtendedInvariants(tenantId),
    verifyAuditChain(tenantId),
  ]);

  return {
    tenantId,
    monthsSimulated: 14,
    fy2526ProfitMinor,
    closingBsAssetsMinor,
    openingNextFyAssetsMinor,
    closingBsEqualsNextOpening,
    nextFyOpeningPlNetMinor,
    backdatedPostRefused,
    backdatedRefusalCode,
    finE01RunSettled,
    gtTax01Verified,
    gtFinE07PlantShareMinor,
    gtFinE07OfficeShareMinor,
    gtFinE09NovBudgetVarianceMinor,
    managementVsStatutoryTie,
    finalizedRunId: String(finalRun._id),
    finalizedRunStatus: finalRun.status,
    auditorPackSheetsCount: wb.worksheets.length,
    invariantsOk: inv.ok,
    extendedInvariantsOk: ext.inv4.ok && ext.inv6.ok && ext.inv7.ok && ext.inv10.ok,
    auditChainOk: chain.ok,
  };
}
