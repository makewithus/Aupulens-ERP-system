import Product from "@/models/inventory/Product";
import { DELIVERY_CHALLAN_FIELDS, pickFields } from "@/lib/api/editableFields";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import DeliveryChallan from '@/models/sales/DeliveryChallan';
import { getNextSequence } from "@/lib/sales/invoiceNumbering";
import { businessDate } from "@/lib/accounting/reportDate";

export async function GET() {
  try {
    const session = await auth();
    if (!session || (session.user.role !== 'admin' && session.user.role !== 'sales')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
await connectDB();
    const items = await DeliveryChallan.find({ tenantId }).sort({ createdAt: -1 }).lean();
    return NextResponse.json({ items });
  } catch (error) {
    console.error('Error fetching delivery challans:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session || (session.user.role !== 'admin' && session.user.role !== 'sales')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }


    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const body = pickFields(await request.json(), DELIVERY_CHALLAN_FIELDS);

    if (!body.customer || !body.deliveryAddress || !body.items || body.items.length === 0) {
      return NextResponse.json(
        { error: 'Customer, delivery address, and at least one item are required' },
        { status: 400 }
      );
    }

    await connectDB();
    const foreignRef = await rejectForeignRecords([[Product, body.items.map((i: any) => i.productId)]], tenantId);
    if (foreignRef) return foreignRef;

    // C-32: number assigned by the server when the user leaves it blank. The counter is atomic; the loop skips
    // numbers already used (typed by hand, or from the old client-side random scheme).
    if (!String(body.dcNumber ?? '').trim()) {
      const prefix = `DC-${businessDate(new Date())!.slice(0, 4)}-`;
      do {
        body.dcNumber = `${prefix}${String(await getNextSequence(tenantId, prefix)).padStart(4, '0')}`;
      } while (await DeliveryChallan.exists({ tenantId, dcNumber: body.dcNumber }));
    }

    const challan = await DeliveryChallan.create({
      ...body,
      tenantId,
      createdBy: (session.user as any).id,
    });
    
    return NextResponse.json({ challan }, { status: 201 });
  } catch (error) {
    console.error('Error creating delivery challan:', error);
    if ((error as any).code === 11000) {
      return NextResponse.json({ error: 'DC number already exists' }, { status: 409 });
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}



