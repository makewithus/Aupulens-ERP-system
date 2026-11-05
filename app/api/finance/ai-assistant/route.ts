import { getCompletedExchange, loadConversationContext, saveCompletedExchange } from "@/lib/ai/conversationContext";
import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";
import { parseErpIntent } from "@/lib/ai/erpIntent";
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import { randomUUID } from 'crypto';
import JournalEntry from '@/models/finance/JournalEntry';
import Invoice from '@/models/finance/Invoice';
import {
  buildPostedIncomeExpenseSeries,
  buildPostedJournalReport,
} from '@/lib/accounting/reports';
import { DOCUMENT_STATUS } from '@/lib/constants/statuses';
import { type ChatTurn } from '@/lib/ai/claude';
import { resolveTenantAiSettings, callClaudeForTenant } from '@/lib/ai/tenantAi';
import { safeContextJson } from '@/lib/ai/sanitizeContext';
import { AI_ASSISTANT_GUIDANCE } from '@/lib/ai/assistantGuidance';
import { guardWriteClaim, unsupportedWriteFollowUp } from '@/lib/ai/erpIntent';
import { processChatAttachments, attachmentsPromptBlock } from '@/lib/ai/chatAttachments';
import { detectAccountingActionIntent } from '@/lib/accounting/aiIntent';
import { buildActionPreview, AiActionError } from '@/lib/accounting/aiActions';
import AiActionProposal from '@/models/ai/AiActionProposal';
import { isMongoStorageLimitError, MONGO_STORAGE_LIMIT_MESSAGE } from '@/lib/db/mongoStorageError';

export async function POST(request: NextRequest) {
  try {
    const session = await auth();

    if (!session || session.user?.role !== 'finance') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const tenantId = (session.user as any).tenantId as string | undefined;
    if (!tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { conversationId: incomingConversationId } = body;
    const message: string = body.message ?? body.query ?? "";
    const { imageDataUrls, docTexts } = await processChatAttachments(body);

    if (!message && imageDataUrls.length === 0 && docTexts.length === 0) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    await connectDB();

    let conversationId: string = incomingConversationId || randomUUID();
    const userId = (session.user as any).id as string;
    const requestId = typeof body.requestId === "string" && body.requestId.length <= 100 ? body.requestId : randomUUID();

    const conversationContext = await loadConversationContext({
      tenantId, userId, role: session.user.role, module: "finance", conversationId,
      chatId: body.chatId, history: body.history, message, requestId,
    });
    const priorTurns = conversationContext.history;
    conversationId = conversationContext.conversationId;
    const completedRetry = await getCompletedExchange({ tenantId, userId, module: "finance", conversationId, requestId });
    if (completedRetry) return NextResponse.json({ response: completedRetry, conversationId });

    // Profit/loss questions are answered from the posted ledger, not LLM prose.
    const plIntent = message ? parseErpIntent(message) : null;
    if (plIntent && typeof plIntent === "object" && "type" in plIntent && plIntent.type === "profit_loss") {
      try {
        const erp = await tryErpAssistant({ text: message, tenantId, userId, role: session.user.role, module: "finance", conversationId, requestId, toolQuery: plIntent });
        if (erp) return NextResponse.json(erp);
      } catch (error) {
        const failure = safeErpError(error, requestId);
        return NextResponse.json({ ...failure.body, response: failure.body.message, conversationId }, { status: failure.status });
      }
    }

    // AI never auto-commits financial actions: if the message matches a known
    // destructive/financial intent, propose it and require explicit user
    // confirmation via /api/finance/accounting/ai-actions/[id]/confirm instead
    // of executing it here.
    const intent = detectAccountingActionIntent(message);
    if (intent) {
      try {
        const preview = await buildActionPreview(intent.actionType, intent.params, tenantId);
        const proposal = await AiActionProposal.create({
          tenantId,
          userId,
          module: 'finance',
          actionType: intent.actionType,
          params: intent.params,
          preview,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        });

        return NextResponse.json({
          response: `${preview.summary}\n\nThis requires your confirmation before it's applied.`,
          proposal: { id: proposal._id, actionType: intent.actionType, preview },
        });
      } catch (intentError: any) {
        const msg = intentError instanceof AiActionError ? intentError.message : 'Failed to prepare that action.';
        return NextResponse.json({ response: `I couldn't prepare that action: ${msg}` });
      }
    }

    // AI brain (feature-flagged): not called at all while the brain is off, so this route behaves exactly as before.
    if (process.env.AI_BRAIN_ENABLED === "true" && !imageDataUrls.length && !docTexts.length) {
      let erp: Awaited<ReturnType<typeof tryErpAssistant>>;
      try {
        erp = await tryErpAssistant({ text: message, tenantId, userId, role: session.user.role, module: "finance", conversationId, requestId, brainOnly: true });
      } catch (error) {
        const failure = safeErpError(error, requestId);
        return NextResponse.json({ ...failure.body, response: failure.body.message, conversationId }, { status: failure.status });
      }
      if (erp) return NextResponse.json({ response: erp.message, conversationId: erp.conversationId, actions: erp.actions });
    }

    // Fetch finance-specific data
    const blocked = unsupportedWriteFollowUp(message, priorTurns);
    if (blocked) {
      await saveCompletedExchange({ tenantId, userId, conversationId, module: "finance", message, response: blocked, requestId });
      return NextResponse.json({ response: blocked, conversationId });
    }

    const data = await fetchFinanceData(tenantId);
    const { tier, aiSettings } = await resolveTenantAiSettings(tenantId);
    const genResult = await generateResponse(message, data, priorTurns, tenantId, tier, aiSettings, imageDataUrls, docTexts, requestId, userId);
    // strictNullChecks is off project-wide, which breaks discriminated-union
    // narrowing on `genResult.gated` (see lib/ai/claude.ts migration notes) —
    // narrowing on `"text" in genResult` instead works either way.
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

    await saveCompletedExchange({ tenantId, userId, conversationId, module: "finance", message, response, requestId });

    return NextResponse.json({ response, conversationId });
  } catch (error) {
    if (isMongoStorageLimitError(error)) {
      console.error('[finance-ai] MongoDB Atlas storage quota reached; request could not be completed.');
      return NextResponse.json({ error: MONGO_STORAGE_LIMIT_MESSAGE, code: 'MONGODB_STORAGE_LIMIT' }, { status: 503 });
    }
    console.error('Finance AI Error:', error);
    return NextResponse.json({ error: 'Failed to process request' }, { status: 500 });
  }
}

async function fetchFinanceData(tenantId: string) {
  const [transactions, invoices, bills, ledgerReport] = await Promise.all([
    JournalEntry.find({ tenantId, status: DOCUMENT_STATUS.POSTED })
      .sort({ 'header.date': -1 })
      .limit(20)
      .lean(),
    Invoice.find({ tenantId, moveType: 'out_invoice' })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
    Invoice.find({ tenantId, moveType: 'in_invoice' })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
    buildPostedJournalReport({ tenantId }),
  ]);

  const totalRevenue = ledgerReport.income.total;
  const totalExpenses = ledgerReport.expense.total;

  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 11, 1);

  const incomeExpenseSeries = await buildPostedIncomeExpenseSeries({
    tenantId,
    startDate: start,
    groupBy: 'month',
  });

  const monthlyRevenue = incomeExpenseSeries.map((item, index) => ({
    _id: { month: index + 1 },
    total: item.revenue,
  }));

  const monthlyExpenses = incomeExpenseSeries.map((item, index) => ({
    _id: { month: index + 1 },
    total: item.expenses,
  }));

  return {
    summary: {
      totalRevenue,
      totalExpenses,
      netIncome: totalRevenue - totalExpenses,
      transactionCount: transactions.length,
      invoiceCount: invoices.length,
      billCount: bills.length,
      accountingBasis: 'posted_journal_entries',
    },
    recentTransactions: transactions.slice(0, 5),
    recentInvoices: invoices.slice(0, 5),
    monthlyRevenue,
    monthlyExpenses,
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
  const prompt = `You are an expert finance AI assistant for an ERP system.

User Question: "${message || "Please read the attached file(s) and help accordingly."}"

Data Category: Finance
Action Type: Analysis & Insights

Available Data:
${safeContextJson(data, { maxArray: 6 })}${attachmentsPromptBlock(imageDataUrls, docTexts)}

Instructions:
1. Analyze the user's question carefully
2. Use the provided data to give accurate, specific answers
3. Format currency values with ₹ and proper thousand separators (Indian ERP)
4. Provide insights and actionable recommendations
5. Be conversational and helpful
6. If you detect forecast/prediction requests, analyze trends and provide predictions
7. If data is missing, acknowledge it and provide what's available
8. Use bullet points for clarity
9. Add business context and interpretation
10. Keep responses concise but comprehensive`;

  const opts = {
    systemPrompt:
      'You are a precise finance analytics assistant. For DATA questions use only the figures given (never invent numbers); for HOW-TO questions give clear step-by-step app guidance and do NOT reference raw data. NEVER print internal database IDs (partner/customer/order IDs) or raw JSON — refer to things by their human name/number. Reply organised and concise.' + AI_ASSISTANT_GUIDANCE,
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
      feature: "finance",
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
  const lowerMessage = message.toLowerCase();

  const isPredictive =
    lowerMessage.includes('next month') ||
    lowerMessage.includes('predict') ||
    lowerMessage.includes('forecast');

  if (isPredictive && data.monthlyRevenue?.length > 0) {
    const prediction = predictNextMonth(data.monthlyRevenue);
    return (
      `Finance forecast for next month:\n\n` +
      `• Predicted Revenue: ${formatCurrency(prediction.predicted)}\n` +
      `• Current Month: ${formatCurrency(data.summary.totalRevenue)}\n` +
      `• Expected Change: ${prediction.changePct.toFixed(1)}%\n\n` +
      `Analysis: Based on the last 12 months of data, the model projects ` +
      `${formatCurrency(prediction.predicted)} in revenue for next month.`
    );
  }

  return (
    `Finance Overview:\n\n` +
    `• Total Revenue: ${formatCurrency(data.summary.totalRevenue)}\n` +
    `• Total Expenses: ${formatCurrency(data.summary.totalExpenses)}\n` +
    `• Net Income: ${formatCurrency(data.summary.netIncome)}\n` +
    `• Transactions: ${data.summary.transactionCount}\n` +
    `• Invoices: ${data.summary.invoiceCount}\n` +
    `• Bills: ${data.summary.billCount}`
  );
}

function predictNextMonth(monthlyData: any[]) {
  const vals = monthlyData.map((m: any) => m.total || 0);
  const n = vals.length;
  if (n === 0) return { predicted: 0, changePct: 0 };

  const xs = vals.map((_, i) => i);
  const sumX = xs.reduce((a: number, b: number) => a + b, 0);
  const sumY = vals.reduce((a: number, b: number) => a + b, 0);
  const sumXY = xs.reduce((s: number, x: number, i: number) => s + x * vals[i], 0);
  const sumXX = xs.reduce((s: number, x: number) => s + x * x, 0);

  const denom = n * sumXX - sumX * sumX;
  let slope = 0;
  if (denom !== 0) slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;

  const predicted = Math.max(0, intercept + slope * n);
  const last = vals[n - 1] || 0;
  const changePct = last > 0 ? ((predicted - last) / last) * 100 : 0;

  return { predicted, changePct };
}

function formatCurrency(num: number) {
  return '₹' + Number(num || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}
