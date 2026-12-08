import { DOCUMENT_STATUS, VOUCHER_STATUS } from "@/lib/constants/statuses";

function toPaise(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return 0;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) : null;
}

function getJournalLineMinorTotals(lines: any[] = []): { debitMinor: number | null; creditMinor: number | null } {
  let debitMinor = 0;
  let creditMinor = 0;
  for (const line of lines) {
    const dr = toPaise(line?.debit);
    const cr = toPaise(line?.credit);
    if (dr === null || cr === null) return { debitMinor: null, creditMinor: null };
    debitMinor += dr;
    creditMinor += cr;
  }
  return { debitMinor, creditMinor };
}

export function getJournalLineTotals(lines: any[] = []) {
  const { debitMinor, creditMinor } = getJournalLineMinorTotals(lines);
  if (debitMinor === null || creditMinor === null) {
    return lines.reduce(
      (totals, line) => ({
        debit: totals.debit + (Number(line.debit) || 0),
        credit: totals.credit + (Number(line.credit) || 0),
      }),
      { debit: 0, credit: 0 },
    );
  }
  return { debit: debitMinor / 100, credit: creditMinor / 100 };
}

export function journalLinesAreBalanced(lines: any[] = []) {
  const { debitMinor, creditMinor } = getJournalLineMinorTotals(lines);
  return debitMinor !== null && creditMinor !== null && debitMinor === creditMinor;
}

export function requiresBalancedJournal({
  status,
  voucherStatus,
}: {
  status?: string;
  voucherStatus?: string;
}) {
  return (
    status === DOCUMENT_STATUS.POSTED ||
    voucherStatus === VOUCHER_STATUS.VALIDATED ||
    voucherStatus === VOUCHER_STATUS.PENDING_APPROVAL ||
    voucherStatus === VOUCHER_STATUS.APPROVED ||
    voucherStatus === VOUCHER_STATUS.POSTED
  );
}

export function validateJournalLinesForPosting(lines: any[] = []) {
  if (lines.length < 2) {
    return "At least two journal lines are required";
  }

  const missingAccount = lines.some((line) => !line.accountId);
  if (missingAccount) {
    return "Every journal line must have an account";
  }

  const hasNegative = lines.some(
    (line) => (Number(line.debit) || 0) < 0 || (Number(line.credit) || 0) < 0,
  );
  if (hasNegative) {
    return "Negative values are not allowed for debit or credit.";
  }

  if (!journalLinesAreBalanced(lines)) {
    const totals = getJournalLineTotals(lines);
    return `Journal entry is not balanced. Debit total ${totals.debit.toFixed(
      2,
    )}, credit total ${totals.credit.toFixed(2)}`;
  }

  return null;
}
