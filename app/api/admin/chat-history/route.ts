import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import ChatHistory from "@/models/ai/ChatHistory";

// GET - Fetch all chat history for user
export async function GET(req: NextRequest) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    await dbConnect();

    const { searchParams } = new URL(req.url);
    const includeArchived = searchParams.get("includeArchived") === "true";

    const query: any = {
      userId: session.user.id,
      tenantId,
    };
    if (!includeArchived) {
      query.isArchived = false;
    }

    const chats = await ChatHistory.find(query)
      .sort({ updatedAt: -1 })
      .select("_id conversationId title isArchived createdAt updatedAt messages")
      .lean();

    return NextResponse.json({ chats });
  } catch (error) {
    console.error("Error fetching chat history:", error);
    return NextResponse.json(
      { error: "Failed to fetch chat history" },
      { status: 500 },
    );
  }
}

// POST - Create new chat or save current chat
export async function POST(req: NextRequest) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { title, messages, chatId, conversationId } = await req.json();

    await dbConnect();

    const safeMessages = Array.isArray(messages)
      ? messages.slice(-500).filter((m: any) =>
          m && (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string" && m.content.length <= 100_000,
        ).map((m: any) => ({ role: m.role, content: m.content, timestamp: m.timestamp && Number.isFinite(Date.parse(m.timestamp)) ? new Date(m.timestamp) : new Date() }))
      : [];
    const safeTitle = typeof title === "string" && title.trim() ? title.slice(0, 120) : undefined;

    if (chatId) {
      if (!mongoose.isValidObjectId(chatId)) return NextResponse.json({ error: "Chat not found" }, { status: 404 });
      const owned = { _id: chatId, userId: session.user.id, tenantId };
      const existing: any = await ChatHistory.findOne(owned, { messages: 1 }).lean();
      if (!existing) return NextResponse.json({ error: "Chat not found" }, { status: 404 });
      const chat = await appendNewTurns(owned, existing.messages || [], safeMessages, safeTitle);
      if (!chat) return NextResponse.json({ error: "The chat changed while saving; nothing was overwritten." }, { status: 409 });
      return NextResponse.json({ chat });
    } else if (typeof conversationId === "string" && conversationId.length <= 100) {
      // Tenant and owner are part of the match, so a guessed ID cannot touch another user's conversation.
      // conversationId is unique per tenant regardless of module, so the module is not matched (that caused E11000 for sales threads).
      const owned = { tenantId, userId: session.user.id, conversationId };
      const existing: any = await ChatHistory.findOne(owned, { messages: 1 }).lean();
      if (existing) {
        const chat = await appendNewTurns(owned, existing.messages || [], safeMessages, undefined);
        if (!chat) return NextResponse.json({ error: "The chat changed while saving; nothing was overwritten." }, { status: 409 });
        return NextResponse.json({ chat });
      }
      // New thread: insert only (upsert never touches an existing document). Use the module the assistant routes save under.
      const role = String((session.user as any).role || "");
      try {
        const chat = await ChatHistory.findOneAndUpdate(
          owned,
          { $setOnInsert: { ...owned, module: ["sales", "finance", "hr", "inventory", "manufacturing", "crm"].includes(role) ? role : "admin", isArchived: false, title: safeTitle || "New Chat", messages: safeMessages, messageCount: safeMessages.length } },
          { upsert: true, new: true, runValidators: true },
        );
        return NextResponse.json({ chat });
      } catch (error: any) {
        // Same ID owned by someone else, or a concurrent insert: never fall back to overwriting.
        if (error?.code === 11000) return NextResponse.json({ error: "This conversation could not be saved." }, { status: 409 });
        throw error;
      }
    } else {
      return NextResponse.json({ error: "Conversation ID required" }, { status: 400 });
    }
  } catch (error) {
    console.error("Error saving chat:", error);
    return NextResponse.json({ error: "Failed to save chat" }, { status: 500 });
  }
}

type Turn = { role: string; content: string; timestamp?: Date };
const sameTurn = (a: Turn, b: Turn) => a.role === b.role && a.content === b.content;

/** The server transcript is authoritative (it carries request IDs used to de-duplicate retries). A browser
 * snapshot may only add turns that come after everything the server already has; an unrecognisable or stale
 * snapshot adds nothing rather than guessing. */
function turnsToAppend(saved: Turn[], live: Turn[]): Turn[] {
  if (!saved.length) return live;
  if (live.length >= saved.length && saved.every((t, i) => sameTurn(t, live[i]))) return live.slice(saved.length);
  const last = saved[saved.length - 1];
  for (let i = live.length - 1; i >= 0; i--) if (sameTurn(live[i], last)) return live.slice(i + 1);
  return [];
}

/** Append-only, compare-and-set on the transcript length so a concurrent server write is never clobbered. Null when it changed. */
async function appendNewTurns(owned: Record<string, unknown>, saved: Turn[], live: Turn[], title: string | undefined) {
  const turns = turnsToAppend(saved, live);
  if (!turns.length && !title) return ChatHistory.findOne(owned);
  return ChatHistory.findOneAndUpdate(
    { ...owned, [`messages.${saved.length}`]: { $exists: false } },
    {
      ...(turns.length ? { $push: { messages: { $each: turns } }, $inc: { messageCount: turns.length } } : {}),
      $set: { updatedAt: new Date(), ...(title ? { title } : {}) },
    },
    { new: true, runValidators: true },
  );
}

// DELETE - Delete a chat
export async function DELETE(req: NextRequest) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { searchParams } = new URL(req.url);
    const chatId = searchParams.get("chatId");

    if (!chatId) {
      return NextResponse.json({ error: "Chat ID required" }, { status: 400 });
    }

    await dbConnect();

    const result = await ChatHistory.findOneAndDelete({
      _id: chatId,
      userId: session.user.id,
      tenantId,
    });

    if (!result) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting chat:", error);
    return NextResponse.json(
      { error: "Failed to delete chat" },
      { status: 500 },
    );
  }
}
