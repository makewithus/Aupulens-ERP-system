import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import SaleOrder from '@/models/sales/SaleOrder';
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { BUSINESS_TIMEZONE, businessDayStart, businessMonthStart } from "@/lib/accounting/reportDate";

export async function GET() {
  try {
    const session = await auth();
    
    if (!session || !session.user || (session.user.role !== 'admin' && session.user.role !== 'sales')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
await connectDB();

    // Whole business months: from 00:00 IST on the 1st six months back; months are grouped in IST (A-07).
    const sixMonthsAgo = businessMonthStart(6);

    // These aggregations are independent of each other, so run them concurrently
    const [ordersData, revenueData, topProducts, dailyOrdersData] = await Promise.all([
      // Aggregate orders count by month
      SaleOrder.aggregate([
        {
          $match: {
            tenantId,
            createdAt: { $gte: sixMonthsAgo }
          }
        },
        {
          $group: {
            _id: {
              month: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
              year: { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } }
            },
            count: { $sum: 1 }
          }
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } }
      ]),

      // Aggregate revenue by month
      SaleOrder.aggregate([
        {
          $match: {
            tenantId,
            createdAt: { $gte: sixMonthsAgo },
            status: { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.DRAFT] }
          }
        },
        {
          $group: {
            _id: {
              month: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
              year: { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } }
            },
            amount: { $sum: '$totals.amountTotal' }
          }
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } }
      ]),

      // Get top products
      SaleOrder.aggregate([
        {
          $match: {
            tenantId,
            createdAt: { $gte: sixMonthsAgo }
          }
        },
        { $unwind: '$orderLines' },
        {
          $group: {
            _id: '$orderLines.name',
            value: { $sum: '$orderLines.productQty' }
          }
        },
        { $sort: { value: -1 } },
        { $limit: 5 },
        {
          $project: {
            _id: 0,
            name: '$_id',
            value: 1
          }
        }
      ]),

      // Daily orders for DailyBrickBarChart (last 90 days)
      SaleOrder.aggregate([
        {
          $match: {
            tenantId,
            createdAt: { $gte: businessDayStart(89) }
          }
        },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: BUSINESS_TIMEZONE } },
            count: { $sum: 1 },
            // Value = same revenue definition as the monthly series (no draft/cancelled, missing total = 0), A-03.
            value: {
              $sum: {
                $cond: [
                  { $in: ["$status", [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.DRAFT]] },
                  0,
                  { $ifNull: ["$totals.amountTotal", 0] }
                ]
              }
            }
          }
        },
        { $sort: { _id: 1 } }
      ])
    ]);

    // Format data
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    
    // `period` (YYYY-MM, IST) is additive; `month` stays the display label.
    const period = (id: { year: number; month: number }) => `${id.year}-${String(id.month).padStart(2, '0')}`;
    const orders = ordersData.map(item => ({
      month: monthNames[item._id.month - 1],
      period: period(item._id),
      count: item.count
    }));

    // Revenue is aligned to the order months by year-month (consumers pair orders[i] with revenue[i]), A-03.
    // Every revenue month is also an order month: its orders match the looser orders filter.
    const revenueByMonth = new Map(revenueData.map(item => [`${item._id.year}-${item._id.month}`, item.amount]));
    const revenue = ordersData.map(item => ({
      month: monthNames[item._id.month - 1],
      period: period(item._id),
      amount: Math.round(revenueByMonth.get(`${item._id.year}-${item._id.month}`) || 0)
    }));

    const dailyOrders = dailyOrdersData.map(item => ({
      date: item._id,
      count: item.count,
      value: item.value
    }));

    return NextResponse.json({
      orders,
      revenue,
      topProducts,
      dailyOrders
    });

  } catch (error) {
    console.error('Error fetching sales analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch analytics' },
      { status: 500 }
    );
  }
}
