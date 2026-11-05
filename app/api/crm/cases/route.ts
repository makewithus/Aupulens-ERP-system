import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import User from "@/models/auth/User";
import CrmContact from "@/models/crm/Contact";
import CrmAccount from "@/models/crm/Account";
import { safeHandler } from "@/lib/api/safeHandler";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import CrmCase from "@/models/crm/Case";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import CrmTask from "@/models/crm/Task";
import { calculateSlaTarget } from "@/lib/crm/slaEngine";
import { logSystemActivity } from "@/lib/crm/activityLogger";
import { sanitizeEnumFields } from "@/lib/db/sanitizeEnums";

async function GET_handler(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  
  await dbConnect();
  const { searchParams } = new URL(req.url);
  const query: any = { tenantId: session.user.tenantId };

  if (searchParams.get('status')) query.status = searchParams.get('status');
  if (searchParams.get('severity')) query.severity = searchParams.get('severity');
  const search = searchParams.get('search');
  if (search) {
    const words = search.trim().split(/\s+/).map(w => w.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&"));
      query.$and = words.map(word => ({
        $or: [
          { "title": { $regex: word, $options: "i" } },
          { "case_number": { $regex: word, $options: "i" } },
          { "description": { $regex: word, $options: "i" } }
        ]
      }));
  }

  const dateFrom = searchParams.get('dateFrom');
  const dateTo = searchParams.get('dateTo');
  if (dateFrom || dateTo) {
    const range: any = {};
    if (dateFrom && !isNaN(Date.parse(dateFrom))) range.$gte = new Date(dateFrom);
    if (dateTo && !isNaN(Date.parse(dateTo))) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      range.$lte = end;
    }
    if (Object.keys(range).length > 0) query.createdAt = range;
  }

  const baseQuery = CrmCase.find(query)
    .sort({ createdAt: -1 })
    .populate('account_id', 'company_name')
    .populate('owner_id', 'name email');

  // Pagination is opt-in via `page` — omitting it keeps returning everything,
  // matching the convention used across the rest of this codebase.
  const pageParam = searchParams.get('page');
  if (!pageParam) {
    const cases = await baseQuery.lean();
    return NextResponse.json({ success: true, data: { cases, total: cases.length, page: 1, totalPages: 1 } });
  }

  const page = Math.max(1, parseInt(pageParam));
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '25')));
  const skip = (page - 1) * limit;

  const [total, cases] = await Promise.all([
    CrmCase.countDocuments(query),
    baseQuery.skip(skip).limit(limit).lean(),
  ]);

  return NextResponse.json({ success: true, data: { cases, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) } });
}

async function POST_handler(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  
  await dbConnect();
  try {
    const body = await req.json();
    const foreignRef = await rejectForeignRecords([[CrmAccount, [body.account_id]], [CrmContact, [body.contact_id]], [User, [body.owner_id]]], session.user.tenantId);
    if (foreignRef) return foreignRef;
    sanitizeEnumFields(CrmCase, body);
    body.tenantId = session.user.tenantId;
    body.createdBy = session.user.id;
    body.owner_id = body.owner_id || session.user.id;
    body.sla_target_at = calculateSlaTarget(body.severity || 'Low');
    
    const crmCase = await CrmCase.create(body);

    await CrmTask.create({
      tenantId: session.user.tenantId,
      title: `First Response: ${body.title}`,
      category: 'Resolve Issue',
      assigned_to_id: body.owner_id || session.user.id,
      due_date: body.sla_target_at,
      linked_case_id: crmCase._id,
      createdBy: session.user.id,
      status: 'Pending',
      priority: 'High'
    });

    await CrmAuditLog.create({
      tenantId: session.user.tenantId,
      user_id: session.user.id,
      action: 'created',
      record_type: 'Case',
      record_id: crmCase._id,
      timestamp: new Date()
    });

    await logSystemActivity({
      tenantId: session.user.tenantId,
      userId: session.user.id,
      type: 'Support Interaction',
      subject: `Support Case Created: ${crmCase.title}`,
      linked_case_id: crmCase._id.toString(),
      linked_account_id: crmCase.account_id?.toString()
    });

    return NextResponse.json({ success: true, data: crmCase });
  } catch (error: any) {
    console.error("Error creating case:", error);
    return NextResponse.json({ success: false, message: error.message || "Failed to create case" }, { status: 400 });
  }
}

export const GET = safeHandler(GET_handler);

export const POST = safeHandler(POST_handler);
