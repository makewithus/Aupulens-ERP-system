export interface FinanceMetricPoint {
  month?: string;
  period?: string;
  amount?: number;
}

export interface SalesOrderPoint {
  month?: string;
  period?: string;
  count?: number;
}

export interface SalesRevenuePoint {
  month?: string;
  period?: string;
  amount?: number;
}

export interface AdminFinanceChartPoint {
  time: string;
  revenue: number;
  expenses: number;
  profit: number;
}

export interface AdminSalesChartPoint {
  time: string;
  orders: number;
  revenue: number;
}

const MONTH_INDEX: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const ISO_PERIOD_RE = /^(\d{4})-(\d{2})$/;

function resolvePeriodKey(item: { period?: string; month?: string }): string {
  return String(item.period ?? item.month ?? '').trim();
}

function comparePeriodKeys(a: string, b: string): number {
  if (ISO_PERIOD_RE.test(a) && ISO_PERIOD_RE.test(b)) {
    return a.localeCompare(b);
  }
  const idxA = MONTH_INDEX[a.slice(0, 3)];
  const idxB = MONTH_INDEX[b.slice(0, 3)];
  if (idxA !== undefined && idxB !== undefined) {
    return idxA - idxB;
  }
  return a.localeCompare(b);
}

/**
 * Collect ordered period/month keys across both datasets, expanding continuous YYYY-MM
 * gaps so missing months remain explicit at zero without shifting adjacent data.
 */
function buildAlignedKeys(
  primary: ReadonlyArray<{ period?: string; month?: string }>,
  secondary: ReadonlyArray<{ period?: string; month?: string }>,
): string[] {
  const keySet = new Set<string>();
  for (const item of primary) {
    const k = resolvePeriodKey(item);
    if (k) keySet.add(k);
  }
  for (const item of secondary) {
    const k = resolvePeriodKey(item);
    if (k) keySet.add(k);
  }

  const keys = Array.from(keySet);
  if (keys.length === 0) return [];
  keys.sort(comparePeriodKeys);

  const isoKeys = keys.filter((k) => ISO_PERIOD_RE.test(k));
  if (isoKeys.length === keys.length && isoKeys.length >= 2) {
    const startMatch = ISO_PERIOD_RE.exec(isoKeys[0]);
    const endMatch = ISO_PERIOD_RE.exec(isoKeys[isoKeys.length - 1]);
    if (startMatch && endMatch) {
      const startYear = Number(startMatch[1]);
      const startMonth = Number(startMatch[2]) - 1;
      const endYear = Number(endMatch[1]);
      const endMonth = Number(endMatch[2]) - 1;
      const totalMonths = (endYear - startYear) * 12 + (endMonth - startMonth) + 1;
      if (totalMonths > 0 && totalMonths <= 60) {
        const expanded: string[] = [];
        for (let i = 0; i < totalMonths; i++) {
          const total = startYear * 12 + startMonth + i;
          const y = Math.floor(total / 12);
          const m = (total % 12) + 1;
          expanded.push(`${y}-${String(m).padStart(2, '0')}`);
        }
        return expanded;
      }
    }
  }

  return keys;
}

/** Pair monthly revenue and expenses by actual period/month key with explicit 0s for missing months. */
export function buildAdminFinanceChartData(
  revenue: ReadonlyArray<FinanceMetricPoint> = [],
  expenses: ReadonlyArray<FinanceMetricPoint> = [],
): AdminFinanceChartPoint[] {
  const revenueByKey = new Map<string, number>();
  const expensesByKey = new Map<string, number>();

  for (const item of revenue) {
    const key = resolvePeriodKey(item);
    if (key) revenueByKey.set(key, Number(item.amount) || 0);
  }
  for (const item of expenses) {
    const key = resolvePeriodKey(item);
    if (key) expensesByKey.set(key, Number(item.amount) || 0);
  }

  return buildAlignedKeys(revenue, expenses).map((key) => {
    const rev = revenueByKey.get(key) ?? 0;
    const exp = expensesByKey.get(key) ?? 0;
    return {
      time: key,
      revenue: rev,
      expenses: exp,
      profit: rev - exp,
    };
  });
}

/** Pair monthly orders and sales revenue by actual period/month key with explicit 0s for missing months. */
export function buildAdminSalesChartData(
  orders: ReadonlyArray<SalesOrderPoint> = [],
  revenue: ReadonlyArray<SalesRevenuePoint> = [],
): AdminSalesChartPoint[] {
  const ordersByKey = new Map<string, number>();
  const revenueByKey = new Map<string, number>();

  for (const item of orders) {
    const key = resolvePeriodKey(item);
    if (key) ordersByKey.set(key, Number(item.count) || 0);
  }
  for (const item of revenue) {
    const key = resolvePeriodKey(item);
    if (key) revenueByKey.set(key, Number(item.amount) || 0);
  }

  return buildAlignedKeys(orders, revenue).map((key) => ({
    time: key,
    orders: ordersByKey.get(key) ?? 0,
    revenue: revenueByKey.get(key) ?? 0,
  }));
}

