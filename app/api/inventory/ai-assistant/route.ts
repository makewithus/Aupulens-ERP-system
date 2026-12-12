import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";
import { isBrainEnabled } from "@/lib/ai/brain/catalogue";
import { getCompletedExchange, loadConversationContext, saveCompletedExchange } from "@/lib/ai/conversationContext";
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import { randomUUID } from 'crypto';
import InventoryItem from '@/models/inventory/InventoryItem';
import Batch from '@/models/inventory/Batch';
import { type ChatTurn } from '@/lib/ai/claude';
import { resolveTenantAiSettings, callClaudeForTenant } from '@/lib/ai/tenantAi';
import { safeContextJson } from '@/lib/ai/sanitizeContext';
import { AI_ASSISTANT_GUIDANCE } from '@/lib/ai/assistantGuidance';
import { guardWriteClaim, unsupportedWriteFollowUp } from '@/lib/ai/erpIntent';
import { extractAttachment } from '@/lib/ai/extractFile';
import { isMongoStorageLimitError, MONGO_STORAGE_LIMIT_MESSAGE } from '@/lib/db/mongoStorageError';
import { isDemoMode } from '@/lib/demo/config';
import { buildDemoAssistantHttpResponse } from '@/lib/demo/cannedAi';

export async function POST(request: NextRequest) {
  try {
    const session = await auth();

    if (!session || (session.user?.role !== 'inventory' && !isDemoMode())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const tenantId = (session.user as any).tenantId as string | undefined;
    if (!tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { conversationId: incomingConversationId } = body;
    // Accept both `message` and the client's `query` field.
    const message: string = body.message ?? body.query ?? "";
    if (isDemoMode()) {
      return buildDemoAssistantHttpResponse(String(message), {
        stream: Boolean(body.stream),
        conversationId: incomingConversationId || randomUUID(),
      });
    }

    // ── Attachments (PDF/DOCX/TXT → text, images → gpt-4o vision) ──────────────
    const rawAtts: Array<{ name?: string; type: string; dataUrl: string }> =
      Array.isArray(body.attachments) ? body.attachments : (body.attachment ? [body.attachment] : []);
    const imageDataUrls: string[] = [];
    const docTexts: string[] = [];
    for (const a of rawAtts.filter((x) => x?.dataUrl && x?.type).slice(0, 8)) {
      if (String(a.type).startsWith("image/")) { imageDataUrls.push(a.dataUrl); continue; }
      try {
        const base64 = a.dataUrl.includes(",") ? a.dataUrl.split(",")[1] : a.dataUrl;
        const extracted = await extractAttachment(Buffer.from(base64, "base64"), a.type, a.name || "");
        if (extracted.kind === "text" && (extracted as any).text) docTexts.push(`=== ${a.name || "document"} ===\n${(extracted as any).text}`);
      } catch { /* unreadable file — skip */ }
    }

    if (!message && imageDataUrls.length === 0 && docTexts.length === 0) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    await connectDB();

    let conversationId: string = incomingConversationId || randomUUID();
    const userId = (session.user as any).id as string;
    const requestId = typeof body.requestId === "string" && body.requestId.length <= 100 ? body.requestId : randomUUID();

    // Restore prior turns for multi-turn context
    const conversationContext = await loadConversationContext({
      tenantId, userId, role: session.user.role, module: "inventory", conversationId,
      chatId: body.chatId, history: body.history, message, requestId,
    });
    const priorTurns = conversationContext.history;
    conversationId = conversationContext.conversationId;
    const completedRetry = await getCompletedExchange({ tenantId, userId, module: "inventory", conversationId, requestId });
    if (completedRetry) return NextResponse.json({ response: completedRetry, conversationId });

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
        erp = await tryErpAssistant({ text: message, tenantId, userId, role: session.user.role, module: "inventory", conversationId, requestId, brainOnly: true });
      } catch (error) {
        const failure = safeErpError(error, requestId);
        return NextResponse.json(failure.body, { status: failure.status });
      }
      if (erp) return NextResponse.json({ response: erp.message, conversationId: erp.conversationId, actions: erp.actions });
    }

    const blocked = unsupportedWriteFollowUp(message, priorTurns);
    if (blocked) {
      await saveCompletedExchange({ tenantId, userId, conversationId, module: "inventory", message, response: blocked, requestId });
      return NextResponse.json({ response: blocked, conversationId });
    }

    const data = await fetchInventoryData(tenantId);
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

    await saveCompletedExchange({ tenantId, userId, conversationId, module: "inventory", message, response, requestId });

    return NextResponse.json({ response, conversationId });
  } catch (error) {
    if (isMongoStorageLimitError(error)) {
      console.error('[inventory-ai] MongoDB Atlas storage quota reached; request could not be completed.');
      return NextResponse.json({ error: MONGO_STORAGE_LIMIT_MESSAGE, code: 'MONGODB_STORAGE_LIMIT' }, { status: 503 });
    }
    console.error('Inventory AI Error:', error);
    return NextResponse.json({ error: 'Failed to process request' }, { status: 500 });
  }
}

async function fetchInventoryData(tenantId: string) {
  const items = await (InventoryItem as any).find({ tenantId }).lean();

  const totalItems = items.length;
  const lowStockItems = items.filter(
    (item: any) => item.quantity <= (item.reorderPoint || 10)
  );
  const outOfStock = items.filter((item: any) => item.quantity === 0);

  const totalValue = items.reduce(
    (sum: number, item: any) =>
      sum + (item.quantity || 0) * (item.unitPrice || 0),
    0
  );

  return {
    summary: {
      totalItems,
      lowStockCount: lowStockItems.length,
      outOfStockCount: outOfStock.length,
      totalValue,
    },
    lowStockItems: lowStockItems.slice(0, 10),
    recentItems: items.slice(0, 5),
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
  const docsBlock = docTexts.length
    ? `\n\nAttached document content (use it to answer):\n${docTexts.join("\n\n").slice(0, 12000)}`
    : "";
  const imgNote = imageDataUrls.length ? `\n\n(${imageDataUrls.length} image(s) are attached — read them.)` : "";
  const prompt = `You are an expert inventory AI assistant for an ERP system.

User Question: "${message || "Please read the attached file(s) and help accordingly."}"

Available Inventory Data:
${safeContextJson(data, { maxArray: 6 })}${docsBlock}${imgNote}

Instructions:
1. Answer using the provided data and any attached files. Do not invent numbers.
2. Format currency values with ₹ (Indian ERP).
3. Highlight low stock and out-of-stock items proactively.
4. Use bullet points for clarity. Be concise but complete.
5. If data is missing or insufficient, say so clearly.`;

  const opts = {
    systemPrompt: "You are a precise inventory analytics assistant. For DATA questions use only the figures given (never invent numbers); for HOW-TO questions give clear step-by-step app guidance and do NOT reference raw data. NEVER print internal database IDs (partner/customer/order IDs) or raw JSON — refer to things by their human name/number. Reply organised and concise." + AI_ASSISTANT_GUIDANCE,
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
      feature: "inventory",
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

  if (
    lowerMessage.includes('low stock') ||
    lowerMessage.includes('reorder') ||
    lowerMessage.includes('alert')
  ) {
    let response = `Low Stock Alert:\n\n• Items Low in Stock: ${data.summary.lowStockCount}\n• Out of Stock: ${data.summary.outOfStockCount}`;

    if (data.lowStockItems?.length > 0) {
      response += `\n\nItems Needing Attention:\n${data.lowStockItems
        .slice(0, 5)
        .map((item: any) => `• ${item.name || item.sku || 'Unknown'}: ${item.quantity || 0} units`)
        .join('\n')}`;
    }

    return response;
  }

  return (
    `Inventory Overview:\n\n` +
    `• Total Items: ${data.summary.totalItems}\n` +
    `• Low Stock Items: ${data.summary.lowStockCount}\n` +
    `• Out of Stock: ${data.summary.outOfStockCount}\n` +
    `• Total Inventory Value: ${formatCurrency(data.summary.totalValue)}`
  );
}

function formatCurrency(num: number) {
  return '₹' + Number(num || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}
