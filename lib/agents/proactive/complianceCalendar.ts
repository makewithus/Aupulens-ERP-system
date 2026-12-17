import connectDB from "@/lib/db";
import ComplianceCalendarEntry, { type IComplianceCalendarEntry } from "@/models/ai/ComplianceCalendarEntry";

/**
 * PRA-02 (PRD §70.8.1): India statutory compliance calendar with holiday roll-forward rules.
 */

export interface CalendarHolidayOptions {
  holidays?: string[]; // ISO YYYY-MM-DD strings
}

function toIsoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Move a nominal due date forward past Sundays and configured bank/gazetted holidays. */
export function applyIndiaHolidayRule(nominal: Date, holidays: Set<string> = new Set()): { effective: Date; adjusted: boolean } {
  const cur = new Date(Date.UTC(nominal.getUTCFullYear(), nominal.getUTCMonth(), nominal.getUTCDate(), 12, 0, 0));
  let adjusted = false;
  for (let i = 0; i < 14; i++) {
    const isSunday = cur.getUTCDay() === 0;
    const isHoliday = holidays.has(toIsoDay(cur));
    if (!isSunday && !isHoliday) break;
    cur.setUTCDate(cur.getUTCDate() + 1);
    adjusted = true;
  }
  return { effective: cur, adjusted };
}

interface ObligationTemplate {
  key: string;
  taxType: string;
  returnType: string;
  sectionOrRule: string;
  computeForMonth: (year: number, month: number) => Array<{ periodKey: string; nominal: Date }>;
}

const INDIA_TEMPLATES: ObligationTemplate[] = [
  {
    key: "TDS_CHALLAN_281",
    taxType: "TDS",
    returnType: "Challan ITNS 281",
    sectionOrRule: "Income Tax Act — TDS deposit by 7th of next month",
    computeForMonth: (y, m) => {
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      // March TDS deposit due 30 April under IT Rules 30
      const day = m === 3 ? 30 : 7;
      return [{ periodKey: `${y}-${String(m).padStart(2, "0")}`, nominal: new Date(Date.UTC(nextYear, nextMonth - 1, day)) }];
    },
  },
  {
    key: "GSTR_1",
    taxType: "GST",
    returnType: "GSTR-1",
    sectionOrRule: "CGST Rule 59 — outward supplies by 11th of next month",
    computeForMonth: (y, m) => {
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      return [{ periodKey: `${y}-${String(m).padStart(2, "0")}`, nominal: new Date(Date.UTC(nextYear, nextMonth - 1, 11)) }];
    },
  },
  {
    key: "PF_ECR",
    taxType: "PF",
    returnType: "EPFO ECR",
    sectionOrRule: "EPF Scheme — deposit by 15th of next month",
    computeForMonth: (y, m) => {
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      return [{ periodKey: `${y}-${String(m).padStart(2, "0")}`, nominal: new Date(Date.UTC(nextYear, nextMonth - 1, 15)) }];
    },
  },
  {
    key: "ESI_CHALLAN",
    taxType: "ESI",
    returnType: "ESIC Monthly",
    sectionOrRule: "ESI Reg 31 — deposit by 15th of next month",
    computeForMonth: (y, m) => {
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      return [{ periodKey: `${y}-${String(m).padStart(2, "0")}`, nominal: new Date(Date.UTC(nextYear, nextMonth - 1, 15)) }];
    },
  },
  {
    key: "GSTR_3B",
    taxType: "GST",
    returnType: "GSTR-3B",
    sectionOrRule: "CGST Rule 61 — summary return & tax payment by 20th of next month",
    computeForMonth: (y, m) => {
      const nextMonth = m === 12 ? 1 : m + 1;
      const nextYear = m === 12 ? y + 1 : y;
      return [{ periodKey: `${y}-${String(m).padStart(2, "0")}`, nominal: new Date(Date.UTC(nextYear, nextMonth - 1, 20)) }];
    },
  },
  {
    key: "ADVANCE_TAX",
    taxType: "INCOME_TAX",
    returnType: "Advance Tax Instalment",
    sectionOrRule: "Sec 211 — due 15 Jun, 15 Sep, 15 Dec, 15 Mar",
    computeForMonth: (y, m) => {
      if (![6, 9, 12, 3].includes(m)) return [];
      const q = m === 6 ? "Q1" : m === 9 ? "Q2" : m === 12 ? "Q3" : "Q4";
      return [{ periodKey: `${y}-M${String(m).padStart(2, "0")}-${q}`, nominal: new Date(Date.UTC(y, m - 1, 15)) }];
    },
  },
  {
    key: "TDS_26Q",
    taxType: "TDS",
    returnType: "Form 26Q",
    sectionOrRule: "IT Rule 31A — quarterly non-salary TDS return",
    computeForMonth: (y, m) => {
      if (m === 6) return [{ periodKey: `${y}-Q1`, nominal: new Date(Date.UTC(y, 6, 31)) }];
      if (m === 9) return [{ periodKey: `${y}-Q2`, nominal: new Date(Date.UTC(y, 9, 31)) }];
      if (m === 12) return [{ periodKey: `${y}-Q3`, nominal: new Date(Date.UTC(y + 1, 0, 31)) }];
      if (m === 3) return [{ periodKey: `${y}-Q4`, nominal: new Date(Date.UTC(y, 4, 31)) }];
      return [];
    },
  },
  {
    key: "TDS_24Q",
    taxType: "TDS",
    returnType: "Form 24Q",
    sectionOrRule: "IT Rule 31A — quarterly salary TDS return",
    computeForMonth: (y, m) => {
      if (m === 6) return [{ periodKey: `${y}-Q1`, nominal: new Date(Date.UTC(y, 6, 31)) }];
      if (m === 9) return [{ periodKey: `${y}-Q2`, nominal: new Date(Date.UTC(y, 9, 31)) }];
      if (m === 12) return [{ periodKey: `${y}-Q3`, nominal: new Date(Date.UTC(y + 1, 0, 31)) }];
      if (m === 3) return [{ periodKey: `${y}-Q4`, nominal: new Date(Date.UTC(y, 4, 31)) }];
      return [];
    },
  },
];

export async function generateIndiaComplianceCalendar(
  tenantId: string,
  fromDate: Date,
  toDate: Date,
  options: CalendarHolidayOptions = {},
): Promise<IComplianceCalendarEntry[]> {
  await connectDB();
  const holidays = new Set(options.holidays ?? []);
  const startMonth = new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), 1));
  const endMonth = new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), 1));

  const ops: Promise<IComplianceCalendarEntry>[] = [];
  for (let cur = new Date(startMonth); cur <= endMonth; cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1))) {
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth() + 1;
    for (const tpl of INDIA_TEMPLATES) {
      for (const item of tpl.computeForMonth(y, m)) {
        const { effective, adjusted } = applyIndiaHolidayRule(item.nominal, holidays);
        ops.push(
          ComplianceCalendarEntry.findOneAndUpdate(
            { tenantId, obligationKey: tpl.key, periodKey: item.periodKey },
            {
              $setOnInsert: {
                tenantId,
                country: "IN",
                obligationKey: tpl.key,
                taxType: tpl.taxType,
                returnType: tpl.returnType,
                sectionOrRule: tpl.sectionOrRule,
                periodKey: item.periodKey,
                status: "upcoming",
              },
              $set: {
                dueDate: effective,
                nominalDueDate: item.nominal,
                holidayAdjusted: adjusted,
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          ),
        );
      }
    }
  }
  return Promise.all(ops);
}

export async function findComplianceObligationsAtRisk(
  tenantId: string,
  asOf = new Date(),
  windowDays = 3,
): Promise<IComplianceCalendarEntry[]> {
  await connectDB();
  const horizon = new Date(
    Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate() + windowDays, 23, 59, 59, 999),
  );
  return ComplianceCalendarEntry.find({
    tenantId,
    status: { $nin: ["ready", "filed"] },
    dueDate: { $lte: horizon },
  })
    .sort({ dueDate: 1 })
    .lean<IComplianceCalendarEntry[]>();
}

export async function markComplianceObligationStatus(
  tenantId: string,
  obligationKey: string,
  periodKey: string,
  status: "upcoming" | "at_risk" | "ready" | "filed" | "overdue",
  workpaperRef?: string,
) {
  await connectDB();
  const now = new Date();
  return ComplianceCalendarEntry.findOneAndUpdate(
    { tenantId, obligationKey, periodKey },
    {
      $set: {
        status,
        ...(workpaperRef ? { workpaperRef } : {}),
        ...(status === "ready" ? { readyAt: now } : {}),
        ...(status === "filed" ? { filedAt: now } : {}),
      },
    },
    { new: true },
  ).lean<IComplianceCalendarEntry | null>();
}
