import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import Shipment from '@/models/manufacturing/Shipment';
import { SHIPMENT_TRACKING_STATUS } from '@/lib/constants/statuses';
import { BUSINESS_TIMEZONE, businessMonthStart } from '@/lib/accounting/reportDate';

export async function GET() {
  try {
    const session = await auth();
    
    if (!session || !session.user || (session.user.role !== 'admin' && session.user.role !== 'manufacturing' && session.user.role !== 'admin' && session.user.role !== 'master-admin')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
await connectDB();

    // Whole business months: from 00:00 IST on the 1st six months back; months are grouped in IST (A-07).
    const sixMonthsAgo = businessMonthStart(6);

    // Aggregate shipments by month
    const shipmentsData = await Shipment.aggregate([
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
    ]);

    // A-09: no cost series. It summed AirFreight `totalCost`, a field the model doesn't have, so it was always 0.

    // Get shipment status distribution
    const statusData = await Shipment.aggregate([
      {
        $match: {
          tenantId,
          createdAt: { $gte: sixMonthsAgo }
        }
      },
      {
        $group: {
          _id: '$status',
          value: { $sum: 1 }
        }
      },
      {
        $project: {
          _id: 0,
          name: {
            $switch: {
              branches: [
                { case: { $eq: ['$_id', SHIPMENT_TRACKING_STATUS.IN_TRANSIT] }, then: 'In Transit' },
                { case: { $eq: ['$_id', 'delivered'] }, then: 'Delivered' },
                { case: { $eq: ['$_id', 'pending'] }, then: 'Pending' },
                { case: { $eq: ['$_id', 'delayed'] }, then: 'Delayed' }
              ],
              default: '$_id'
            }
          },
          value: 1
        }
      }
    ]);

    // Format data
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    
    // `period` (YYYY-MM, IST) is additive; `month` stays the display label.
    const shipments = shipmentsData.map(item => ({
      month: monthNames[item._id.month - 1],
      period: `${item._id.year}-${String(item._id.month).padStart(2, '0')}`,
      count: item.count
    }));

    return NextResponse.json({
      shipments,
      status: statusData,
    });

  } catch (error) {
    console.error('Error fetching manufacturing analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch analytics' },
      { status: 500 }
    );
  }
}
