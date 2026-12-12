import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";
import { isBrainEnabled } from "@/lib/ai/brain/catalogue";
import { getCompletedExchange, loadConversationContext, saveCompletedExchange } from "@/lib/ai/conversationContext";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { randomUUID } from "crypto";
import Employee from "@/models/hr/Employee";
import Payroll from "@/models/hr/Payroll";
import Attendance from "@/models/hr/Attendance";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Department from "@/models/hr/Department";
import { type ChatTurn } from "@/lib/ai/claude";
import { resolveTenantAiSettings, callClaudeForTenant } from "@/lib/ai/tenantAi";
import { safeContextJson } from "@/lib/ai/sanitizeContext";
import { onLeaveTodayFilter } from "@/lib/ai/brain/modules/hr";
import { excludedOperation } from "@/lib/ai/erpIntent";
import { AI_ASSISTANT_GUIDANCE } from '@/lib/ai/assistantGuidance';
import { guardWriteClaim, unsupportedWriteFollowUp } from '@/lib/ai/erpIntent';
import { processChatAttachments, attachmentsPromptBlock } from '@/lib/ai/chatAttachments';
import { isMongoStorageLimitError, MONGO_STORAGE_LIMIT_MESSAGE } from "@/lib/db/mongoStorageError";
import { isDemoMode } from "@/lib/demo/config";
import { buildDemoAssistantHttpResponse } from "@/lib/demo/cannedAi";

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session || (session.user?.role !== "hr" && session.user?.role !== "admin" && session.user?.role !== "master-admin")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantId = (session.user as any).tenantId as string | undefined;
    if (!tenantId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { conversationId: incomingConversationId } = body;
    const message: string = body.message ?? body.query ?? "";
    if (isDemoMode()) {
      return buildDemoAssistantHttpResponse(String(message), {
        stream: Boolean(body.stream),
        conversationId: incomingConversationId || randomUUID(),
      });
    }
    const { imageDataUrls, docTexts } = await processChatAttachments(body);

    if (!message && imageDataUrls.length === 0 && docTexts.length === 0) {
      return NextResponse.json({ error: "Message is required" }, { status: 400 });
    }

    await connectDB();

    let conversationId: string = incomingConversationId || randomUUID();
    const userId = (session.user as any).id as string;
    const requestId = typeof body.requestId === "string" && body.requestId.length <= 100 ? body.requestId : randomUUID();

    // Restore prior turns for multi-turn context
    const conversationContext = await loadConversationContext({
      tenantId, userId, role: session.user.role, module: "hr", conversationId,
      chatId: body.chatId, history: body.history, message, requestId,
    });
    const priorTurns = conversationContext.history;
    conversationId = conversationContext.conversationId;
    const completedRetry = await getCompletedExchange({ tenantId, userId, module: "hr", conversationId, requestId });
    if (completedRetry) return NextResponse.json({ response: completedRetry, conversationId });

    // Refused here, not only via the Brain below: this route must refuse with the Brain flag off too (B06).
    const excluded = excludedOperation(message);
    if (excluded) {
      await saveCompletedExchange({ tenantId, userId, conversationId, module: "hr", message, response: excluded.message, requestId });
      return NextResponse.json({ response: excluded.message, conversationId });
    }

    // AI Brain: active by default for all workspaces, subject to plan,
    // module entitlements, RBAC, and available AI credit limits.
    //
    // Previous implementation (preserved for future reference):
    // AI Brain availability was controlled by AI_BRAIN_ENABLED:
    // if (process.env.AI_BRAIN_ENABLED === "true" && !imageDataUrls.length && !docTexts.length) {
    //
    // Current implementation:
    if ((await isBrainEnabled(tenantId)) && !imageDataUrls.length && !docTexts.length) {
      let erp: Awaited<ReturnType<typeof tryErpAssistant>>;
      try {
        erp = await tryErpAssistant({ text: message, tenantId, userId, role: session.user.role, module: "hr", conversationId, requestId, brainOnly: true });
      } catch (error) {
        const failure = safeErpError(error, requestId);
        return NextResponse.json(failure.body, { status: failure.status });
      }
      if (erp) return NextResponse.json({ response: erp.message, conversationId: erp.conversationId, actions: erp.actions });
    }

    const blocked = unsupportedWriteFollowUp(message, priorTurns);
    if (blocked) {
      await saveCompletedExchange({ tenantId, userId, conversationId, module: "hr", message, response: blocked, requestId });
      return NextResponse.json({ response: blocked, conversationId });
    }

    const data = await fetchHRData(tenantId);
    const { tier, aiSettings } = await resolveTenantAiSettings(tenantId);
    const genResult = await generateResponse(message, data, priorTurns, tenantId, tier, aiSettings, imageDataUrls, docTexts, requestId, userId);
    // strictNullChecks is off project-wide, which breaks discriminated-union
    // narrowing on `genResult.gated` — narrowing on `"text" in genResult`
    // instead works either way (see lib/ai/claude.ts migration notes).
    if (!("text" in genResult)) {
      return NextResponse.json(
        {
          error: genResult.error,
          code: genResult.code,
          currentTier: genResult.currentTier,
          requiredAction: genResult.requiredAction,
        },
        { status: 403 }
      );
    }
    const response = guardWriteClaim(message, genResult.text);

    await saveCompletedExchange({ tenantId, userId, conversationId, module: "hr", message, response, requestId });

    return NextResponse.json({ response, conversationId });
  } catch (error) {
    if (isMongoStorageLimitError(error)) {
      console.error("[hr-ai] MongoDB Atlas storage quota reached; request could not be completed.");
      return NextResponse.json({ error: MONGO_STORAGE_LIMIT_MESSAGE, code: "MONGODB_STORAGE_LIMIT" }, { status: 503 });
    }
    console.error("HR AI Error:", error);
    return NextResponse.json({ error: "Failed to process request" }, { status: 500 });
  }
}

async function fetchHRData(tenantId: string) {
  const [employees, departments, pendingLeaves, recentPayroll, onLeaveToday] =
    await Promise.all([
      Employee.find({ tenantId }).lean(),
      Department.find({ tenantId }).lean(),
      LeaveRequest.find({ tenantId, status: "pending" }).lean(),
      Payroll.find({ tenantId }).sort({ createdAt: -1 }).limit(3).lean(),
      LeaveRequest.distinct("employeeId", onLeaveTodayFilter(tenantId)),
    ]);

  const activeEmployees = employees.filter(
    (e) => e.lifecycleStatus === "active",
  );

  return {
    summary: {
      totalEmployees: employees.length,
      activeEmployees: activeEmployees.length,
      departments: departments.length,
      pendingLeaves: pendingLeaves.length,
      employeesOnLeaveToday: onLeaveToday.length,
    },
    recentPayroll: recentPayroll.map((p: any) => ({
      code: p.payrollCode,
      period: `${p.payrollPeriod?.month}/${p.payrollPeriod?.year}`,
      status: p.status,
    })),
    lifecycleBreakdown: employees.reduce(
      (acc: Record<string, number>, e: any) => {
        acc[e.lifecycleStatus] = (acc[e.lifecycleStatus] || 0) + 1;
        return acc;
      },
      {},
    ),
  };
}

type GenerateResult =
  | { gated: false; text: string }
  | { gated: true; error: string; code: string; currentTier?: string; requiredAction?: string };

async function generateResponse(
  message: string,
  data: any,
  priorTurns: ChatTurn[],
  tenantId: string,
  tier: string,
  aiSettings: Parameters<typeof callClaudeForTenant>[2],
  imageDataUrls: string[] = [],
  docTexts: string[] = [],
  requestId?: string,
  userId?: string
): Promise<GenerateResult> {
  const prompt = `You are an expert HR AI assistant for an ERP system.

User Question: "${message || "Please read the attached file(s) and help accordingly."}"

Available HR Data:
${safeContextJson(data, { maxArray: 6 })}${attachmentsPromptBlock(imageDataUrls, docTexts)}

Instructions:
1. Answer using the provided data only. Do not invent numbers.
2. Salary, compensation, payroll amounts and bank details are excluded from the AI: if asked, say you can't show them, with no directions to find them.
3. Use bullet points for clarity. Be concise but complete.
4. If data is missing or insufficient, say so clearly.`;

  const opts = {
    systemPrompt: "You are a precise HR analytics assistant. For DATA questions use only the figures given (never invent numbers); for HOW-TO questions give clear step-by-step app guidance and do NOT reference raw data. NEVER print internal database IDs (partner/customer/order IDs) or raw JSON — refer to things by their human name/number. Reply organised and concise." + AI_ASSISTANT_GUIDANCE,
    maxTokens: 1024,
    imageDataUrls: imageDataUrls.length ? imageDataUrls : undefined,
  };

  try {
    const result = await callClaudeForTenant(tenantId, tier, aiSettings, prompt, {
      language: { rawText: message, showInterpretation: false },
      ...opts,
      history: priorTurns,
      idempotencyKey: requestId,
      userId,
      feature: "hr",
    });
    if ("text" in result) {
      return { gated: false, text: result.text };
    }
    return {
      gated: true,
      error: result.error,
      code: result.code,
      currentTier: result.currentTier,
      requiredAction: result.requiredAction,
    };
  } catch {
    return { gated: false, text: generateSimpleResponse(message, data) };
  }
}

function generateSimpleResponse(message: string, data: any): string {
  const lower = message.toLowerCase();

  if (lower.includes("payroll") || lower.includes("salary")) {
    let response = `Payroll Summary:\n\n• Active Employees: ${data.summary.activeEmployees}`;
    if (data.recentPayroll.length > 0) {
      response += `\n\nRecent Payrolls:\n${data.recentPayroll
        .map((p: any) => `• ${p.code} (${p.period}) — Status: ${p.status}`)
        .join("\n")}`;
    }
    return response;
  }

  if (lower.includes("leave") || lower.includes("absence")) {
    return `Leave Management:\n\n• Pending Leave Requests: ${data.summary.pendingLeaves}\n• Active Employees: ${data.summary.activeEmployees}`;
  }

  if (lower.includes("department")) {
    return `Department Overview:\n\n• Total Departments: ${data.summary.departments}\n• Active Employees: ${data.summary.activeEmployees}`;
  }

  let response = `HR Overview:\n\n• Total Employees: ${data.summary.totalEmployees}\n• Active Employees: ${data.summary.activeEmployees}\n• Departments: ${data.summary.departments}\n• Pending Leave Requests: ${data.summary.pendingLeaves}\n• Monthly Salary Bill: ₹${(data.summary.totalMonthlySalaryBill || 0).toLocaleString()}`;

  if (data.lifecycleBreakdown) {
    response += `\n\nEmployee Lifecycle:\n${Object.entries(data.lifecycleBreakdown)
      .map(([status, count]) => `• ${status}: ${count}`)
      .join("\n")}`;
  }

  return response;
}
