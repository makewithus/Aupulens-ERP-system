import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import InventoryItem from '@/models/inventory/InventoryItem';
import InventoryOrder from '@/models/inventory/InventoryOrder';
import { BUSINESS_TIMEZONE, businessMonthKey, businessMonthStart } from '@/lib/accounting/reportDate';

export async function GET() {
  try {
    const session = await auth();
    
    if (!session || !session.user || (session.user.role !== 'admin' && session.user.role !== 'inventory')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
await connectDB();

    // Whole business months: from 00:00 IST on the 1st six months back; months are grouped in IST (A-07).
    const sixMonthsAgo = businessMonthStart(6);

    // These 3 aggregations are independent of each other, so run them
    // concurrently instead of as a sequential waterfall.
    const [stockData, movementsData, alertsData] = await Promise.all([
      // Get stock levels for current tenant
      InventoryItem.aggregate([
        { $match: { tenantId } },
        {
          $group: {
            _id: null,
            level: { $sum: '$quantity' }
          }
        }
      ]),

      // Get order movements for current tenant
      InventoryOrder.aggregate([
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
              year: { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
              type: '$type'
            },
            count: { $sum: 1 }
          }
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } }
      ]),

      // Get low stock alerts for current tenant
      InventoryItem.aggregate([
        { $match: { tenantId } },
        {
          $facet: {
            lowStock: [
              { $match: { $expr: { $lte: ['$quantity', '$minStockLevel'] } } },
              { $count: 'count' }
            ],
            reorder: [
              { $match: { $expr: { $lte: ['$quantity', { $multiply: ['$minStockLevel', 1.5] }] } } },
              { $count: 'count' }
            ],
            expired: [
              { $match: { expiryDate: { $lte: new Date() } } },
              { $count: 'count' }
            ]
          }
        }
      ]),
    ]);

    // Format data
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    
    // Only today's level is known (no stock history is stored), so this is one real point for the
    // current month. Copying it into past months drew a fabricated flat history (A-04).
    const currentStock = stockData[0]?.level || 0;
    const currentPeriod = businessMonthKey(0);
    const stockLevels = [{
      month: monthNames[Number(currentPeriod.slice(5, 7)) - 1],
      period: currentPeriod,
      level: currentStock > 0 ? currentStock : 0
    }];

    // Group movements by month
    const movementsMap = new Map();
    movementsData.forEach(item => {
      const key = `${item._id.year}-${item._id.month}`;
      if (!movementsMap.has(key)) {
        movementsMap.set(key, { month: monthNames[item._id.month - 1], period: `${item._id.year}-${String(item._id.month).padStart(2, '0')}`, inbound: 0, outbound: 0 });
      }
      const entry = movementsMap.get(key);
      if (item._id.type === 'purchase') {
        entry.inbound += item.count;
      } else {
        entry.outbound += item.count;
      }
    });

    const movements = Array.from(movementsMap.values());

    const alerts = [
      { type: 'Low Stock', count: alertsData[0]?.lowStock[0]?.count || 0 },
      { type: 'Reorder', count: alertsData[0]?.reorder[0]?.count || 0 },
      { type: 'Expired', count: alertsData[0]?.expired[0]?.count || 0 }
    ];

    return NextResponse.json({
      stockLevels,
      movements: movements.length > 0 ? movements : [],
      alerts
    });

  } catch (error) {
    console.error('Error fetching inventory analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch analytics' },
      { status: 500 }
    );
  }
}
