// Double-entry check for journal vouchers. Sums in integer paise so 0.1 + 0.2 style float drift can't unbalance a voucher.
export type VoucherLine = { debit: string; credit: string };

const paise = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};

export function voucherTotals(lines: VoucherLine[]) {
  const debit = lines.reduce((s, l) => s + paise(l.debit), 0);
  const credit = lines.reduce((s, l) => s + paise(l.credit), 0);
  return { debit: debit / 100, credit: credit / 100, difference: (debit - credit) / 100, balanced: debit > 0 && debit === credit };
}
