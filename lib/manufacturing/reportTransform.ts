const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export interface MonthlyShipmentPoint {
  month?: string;
  period?: string;
  count?: number;
}

function formatMonthlyPeriodLabel(point: MonthlyShipmentPoint): string {
  const period = String(point.period ?? '').trim();
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (match) {
    const monthIdx = Number(match[2]) - 1;
    if (monthIdx >= 0 && monthIdx < 12) {
      return `${MONTHS[monthIdx]} ${match[1]}`;
    }
  }
  return point.month || period || 'Unknown';
}

/** Map monthly manufacturing shipments into labeled categorical bars without daily zero-gap expansion. */
export function buildMonthlyShipmentsChartData(
  shipments: ReadonlyArray<MonthlyShipmentPoint> = [],
): Array<{ name: string; value: number }> {
  return shipments.map((s) => ({
    name: formatMonthlyPeriodLabel(s),
    value: Number(s.count) || 0,
  }));
}
