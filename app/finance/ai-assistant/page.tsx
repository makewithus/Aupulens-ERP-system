'use client';
import { VoiceActivity } from "@/components/ai/VoiceActivity";
import { AiUsageIndicator } from "@/components/ai/AiUsageIndicator";
import { refreshAiUsage } from "@/lib/hooks/useAiUsageSummary";
import { confirmDialog } from "@/components/providers/ConfirmRoot";

import { useState, useRef, useEffect } from 'react';
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { financeSidebarConfig } from '@/config/sidebar/finance';
import { Send, Trash2, Archive, Plus, MessageSquare, Mic, Paperclip, PanelLeft, X } from 'lucide-react';
import { useChatAttachments } from '@/lib/hooks/useChatAttachments';
import { tryAiCreateFlow } from '@/lib/ai/createFlow';
import { FlowQuickReplies } from "@/components/ai/FlowQuickReplies";
import { buildQuickReplies, stripChoiceText, type QuickReply } from "@/lib/ai/flowPresentation";
import { tryAiNavFlow } from '@/lib/ai/navFlow';
import { useAutoResizeTextarea } from '@/lib/hooks/useAutoResizeTextarea';
import { ChatAttachmentBar } from '@/components/ai/ChatAttachmentBar';
import { AiMarkdown } from '@/components/ai/AiMarkdown';
import { ShimmerSkeleton } from '@/components/ui/loading-skeletons';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { useSpeechToText } from '@/lib/hooks/useSpeechToText';
import { isDemoMode } from '@/lib/demo/config';
import { DEMO_SUGGESTED_PROMPTS } from '@/lib/demo/cannedAi';

interface AiActionProposalSummary {
  id: string;
  actionType: string;
  preview: { summary?: string; [key: string]: unknown };
  status?: 'pending' | 'confirmed' | 'rejected';
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  isLoading?: boolean;
  quickReplies?: QuickReply[];
  proposal?: AiActionProposalSummary;
}

interface ChatHistoryItem {
  _id: string;
  title: string;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
  messages: {
    role: 'user' | 'assistant';
    content: string;
    timestamp: Date;
  }[];
}

export default function FinanceAIAssistantPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const { supported: micSupported, listening, transcribing, audioLevels, toggle: toggleMic } = useSpeechToText({
    onFinalText: (t) => setInput((prev) => (prev ? `${prev} ${t}` : t)),
    onError: (m) => toast.error(m),
  });
  const { attachments, addFiles, removeAttachment, handlePaste, fileInputRef, clear: clearAttachments } = useChatAttachments({ onError: (m) => toast.error(m) });
  const [isLoading, setIsLoading] = useState(false);
  const usageRequestWasActive = useRef(false);
  useEffect(() => {
    if (!isLoading) {
      if (usageRequestWasActive.current) refreshAiUsage();
      usageRequestWasActive.current = false;
      return;
    }
    usageRequestWasActive.current = true;
    refreshAiUsage();
    const timer = window.setInterval(refreshAiUsage, 2500);
    return () => window.clearInterval(timer);
  }, [isLoading]);
  const [chatHistory, setChatHistory] = useState<ChatHistoryItem[]>([]);
  const [archivedChats, setArchivedChats] = useState<ChatHistoryItem[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [currentChatId, setCurrentChatId] = useState<string | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useAutoResizeTextarea(textareaRef, input);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/auth/finance');
    }
    // Any authenticated user (incl. admin / master-admin) may view this — the
    // old role gate bounced other roles to /auth/finance → their dashboard.
  }, [status, router, session]);

  useEffect(() => {
    // Only auto-follow when the user is already near the bottom.
    const el = scrollContainerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom) messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [messages]);

  useEffect(() => {
    if (status === 'authenticated') {
      fetchChatHistory();
    }
  }, [status]);

  const fetchChatHistory = async () => {
    try {
      setLoadingHistory(true);
      const response = await fetch('/api/finance/chat-history?includeArchived=true');
      if (response.ok) {
        const data = await response.json();
        const active = data.chats.filter((chat: ChatHistoryItem) => !chat.isArchived);
        const archived = data.chats.filter((chat: ChatHistoryItem) => chat.isArchived);
        setChatHistory(active);
        setArchivedChats(archived);
      }
    } catch (error) {
      console.error('Error fetching chat history:', error);
    } finally {
      setLoadingHistory(false);
    }
  };

  const saveCurrentChat = async () => {
    if (!currentChatId || messages.length === 0) return;
    try {
      const chatMessages = messages.map(msg => ({ role: msg.role, content: msg.content, timestamp: msg.timestamp }));
      await fetch('/api/finance/chat-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: currentChatId, messages: chatMessages }),
      });
    } catch (error) {
      console.error('Error saving chat:', error);
    }
  };

  const loadChat = (chat: ChatHistoryItem) => {
    // No success toast on load (per product decision) — only surface a failure
    // if the conversation can't be opened.
    try {
      if (!chat || !Array.isArray(chat.messages)) throw new Error('Chat not found');
      const loadedMessages: Message[] = chat.messages.map((msg, idx) => ({
        id: `${chat._id}-${idx}`,
        role: msg.role,
        content: msg.content,
        timestamp: new Date(msg.timestamp),
      }));
      setMessages(loadedMessages);
      setCurrentChatId(chat._id);
      setMobileHistoryOpen(false);
    } catch {
      toast.error('Failed to load chat', { description: 'This conversation could not be opened.' });
    }
  };

  const deleteChat = async (chatId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    if (deletingChatId) return;
    if (!await confirmDialog({ title: 'Are you sure you want to delete this chat?' })) return;

    try {
      setDeletingChatId(chatId);
      const response = await fetch(`/api/finance/chat-history?chatId=${chatId}`, { method: 'DELETE' });
      if (response.ok) {
        if (currentChatId === chatId) {
          setMessages([]);
          setCurrentChatId(null);
        }
        await fetchChatHistory();
        toast.success('Chat deleted', { description: 'Chat has been permanently deleted.' });
      } else {
        throw new Error('Failed to delete chat');
      }
    } catch (error) {
      console.error('Error deleting chat:', error);
      toast.error('Failed to delete chat. Please try again.');
    } finally {
      setDeletingChatId(null);
    }
  };

  const toggleArchive = async (chatId: string, isArchived: boolean, event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      const response = await fetch('/api/finance/chat-history/archive', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, isArchived: !isArchived }),
      });
      if (response.ok) {
        await fetchChatHistory();
        toast.success(isArchived ? 'Chat restored' : 'Chat archived', {
          description: isArchived ? 'Chat moved to recent chats' : 'Chat moved to archive',
        });
      }
    } catch (error) {
      console.error('Error toggling archive:', error);
      toast.error('Failed to update chat. Please try again.');
    }
  };

  const startNewChat = () => {
    setMessages([]);
    setCurrentChatId(null);
    setMobileHistoryOpen(false);
    textareaRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent, overrideInput?: string) => {
    e.preventDefault();
    if ((!(overrideInput ?? input).trim() && attachments.length === 0) || isLoading) return;

    const isFirstMessage = messages.length === 0;
    const sentAttachments = attachments;
    const userInputText = (overrideInput ?? input).trim() || (sentAttachments.length ? 'Please read the attached file(s) and help accordingly.' : '');
    const userMessage: Message = { id: Date.now().toString(), role: 'user', content: userInputText, timestamp: new Date() };
    const loadingMessage: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: '', timestamp: new Date(), isLoading: true };

    setMessages(prev => [...prev, userMessage, loadingMessage]);
    setInput('');
    clearAttachments();
    setIsLoading(true);

    if (isDemoMode()) {
      try {
        const res = await fetch('/api/finance/ai-assistant', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: userInputText }),
        });
        const data = await res.json().catch(() => ({}));
        const assistantMessage: Message = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: data.message || data.response || 'Demo response unavailable.',
          quickReplies: Array.isArray(data.actions)
            ? data.actions.map((a: { label: string; value: string }) => ({
                ...a,
                kind: 'action' as const,
              }))
            : undefined,
          timestamp: new Date(),
        };
        setMessages((prev) => prev.filter((m) => !m.isLoading).concat(assistantMessage));
      } catch {
        toast.error('Failed to get demo assistant response');
        setMessages((prev) => prev.filter((m) => !m.isLoading));
      } finally {
        setIsLoading(false);
      }
      return;
    }

    // AI-native create: try this FIRST. If the message is a create request —
    // for THIS module's forms or any OTHER module's — extract the fields and
    // take the user straight to the real, pre-filled form instead of just
    // describing the steps. Falls through to normal Q&A otherwise.
    try {
      const outcome = await tryAiCreateFlow({ text: userInputText, attachments: sentAttachments, history: messages.filter(m => !m.isLoading && m.content).map(m => ({ role: m.role, content: m.content })) });
      if (outcome.handled) {
        const assistantMessage: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: buildQuickReplies(outcome).length ? stripChoiceText(outcome.message) : outcome.message, quickReplies: buildQuickReplies(outcome), timestamp: new Date() };
        setMessages(prev => prev.filter(m => !m.isLoading).concat(assistantMessage));
        setIsLoading(false);
        // Persist this turn just like a normal Q&A reply, so it shows up in
        // Recent Chats and the user can pick the thread back up later.
        if (isFirstMessage) {
          const title = userInputText.slice(0, 50).toUpperCase();
          fetch('/api/finance/chat-history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, messages: [
              { role: 'user', content: userInputText, timestamp: userMessage.timestamp },
              { role: 'assistant', content: outcome.message, timestamp: assistantMessage.timestamp },
            ] }),
          }).then((r) => r.ok && r.json()).then((saved) => {
            if (saved?.chat?._id) { setCurrentChatId(saved.chat._id); fetchChatHistory(); }
          }).catch(() => {});
        } else {
          setTimeout(() => saveCurrentChat(), 500);
        }
        if (outcome.route) router.push(outcome.route);
        return;
      }
    } catch {
      /* fall through to the normal assistant on any unexpected error */
    }

    // AI navigation: "redirect to X" / "take me to X" / "open X" for ANY
    // feature in ANY module — resolved against the app's real sidebar routes,
    // never guessed. Actually navigates instead of just describing the steps.
    try {
      const navOutcome = await tryAiNavFlow({ text: userInputText });
      if (navOutcome.handled) {
        const assistantMessage: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: navOutcome.message || '', timestamp: new Date() };
        setMessages(prev => prev.filter(m => !m.isLoading).concat(assistantMessage));
        setIsLoading(false);
        if (isFirstMessage) {
          const title = userInputText.slice(0, 50).toUpperCase();
          fetch('/api/finance/chat-history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, messages: [
              { role: 'user', content: userInputText, timestamp: userMessage.timestamp },
              { role: 'assistant', content: assistantMessage.content, timestamp: assistantMessage.timestamp },
            ] }),
          }).then((r) => r.ok && r.json()).then((saved) => {
            if (saved?.chat?._id) { setCurrentChatId(saved.chat._id); fetchChatHistory(); }
          }).catch(() => {});
        } else {
          setTimeout(() => saveCurrentChat(), 500);
        }
        if (navOutcome.route) router.push(navOutcome.route);
        return;
      }
    } catch {
      /* fall through to the normal assistant on any unexpected error */
    }

    try {
      const response = await fetch('/api/finance/ai-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: userInputText, message: userInputText, attachments: sentAttachments, chatId: currentChatId, history: messages.filter(m => !m.isLoading && m.content).map(m => ({ role: m.role, content: m.content })), requestId: crypto.randomUUID() }),
      });

      const data = await response.json();

      if (!response.ok) {
        const errMsg = data?.error || data?.message || 'Server error';
        setMessages(prev => prev.filter(msg => !msg.isLoading).concat({
          // Assistant refusals (permissions, plan checks) are written for the user: show them as replies.
          id: (Date.now() + 1).toString(), role: 'assistant', content: data?.handled && data?.message ? data.message : `Error: ${errMsg}`, timestamp: new Date(),
        }));
        toast.error(String(errMsg));
        return;
      }

      const assistantMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: data.response || 'I apologize, but I encountered an error processing your request.',
        timestamp: new Date(),
        proposal: data.proposal ? { ...data.proposal, status: 'pending' } : undefined,
        quickReplies: data.actions?.map((a: { label: string; value: string }) => ({ label: a.label, value: a.value, kind: "action" as const })),
      };

      setMessages(prev => prev.filter(msg => !msg.isLoading).concat(assistantMessage));

      if (isFirstMessage) {
        const title = userInputText.slice(0, 50).toUpperCase();
        const newMessages = [
          { role: 'user' as const, content: userInputText, timestamp: userMessage.timestamp },
          { role: 'assistant' as const, content: data.response, timestamp: assistantMessage.timestamp },
        ];
        const saveResponse = await fetch('/api/finance/chat-history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, conversationId: data.conversationId, messages: newMessages }),
        });
        if (saveResponse.ok) {
          const savedData = await saveResponse.json();
          setCurrentChatId(savedData.chat._id);
          await fetchChatHistory();
        }
      } else await fetchChatHistory(); // Server owns the completed transcript.
    } catch (error) {
      console.error('Error:', error);
      setMessages(prev => prev.filter(msg => !msg.isLoading).concat({
        id: (Date.now() + 1).toString(), role: 'assistant', content: 'I apologize, but I encountered an error. Please try again.', timestamp: new Date(),
      }));
      toast.error('Failed to get response. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleProposalDecision = async (messageId: string, proposalId: string, decision: 'confirm' | 'reject') => {
    try {
      const res = await fetch(`/api/finance/accounting/ai-actions/${proposalId}/${decision}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || `Failed to ${decision} action`);

      setMessages(prev =>
        prev.map(m =>
          m.id === messageId && m.proposal
            ? { ...m, proposal: { ...m.proposal, status: decision === 'confirm' ? 'confirmed' : 'rejected' } }
            : m
        )
      );
      toast(decision === 'confirm' ? 'Action applied' : 'Action cancelled');
    } catch (error: any) {
      toast.error(error.message || `Failed to ${decision} action`);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e as any);
    }
  };

  if (status === 'loading') {
    return (
      <DashboardLayout
        sidebarConfig={financeSidebarConfig}
        dashboardTitle="finance Dashboard"
        userName="Finance User"
        userRole="finance"
        onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
        profileHref="/finance/profile"
      >
        <div className="flex h-[calc(100dvh-11rem)] min-h-[420px] min-w-0 gap-4 bg-background p-3 sm:p-4 md:h-[calc(100dvh-9.5rem)]">
          <div className="hidden w-64 shrink-0 border-r border-border pr-4 space-y-2 md:block">
            <ShimmerSkeleton className="h-10 w-full" />
            <ShimmerSkeleton className="h-16 w-full" />
            <ShimmerSkeleton className="h-16 w-full" />
            <ShimmerSkeleton className="h-16 w-full" />
          </div>
          <div className="flex-1 flex flex-col">
            <ShimmerSkeleton className="h-12 w-64 mb-4" />
            <div className="flex-1 space-y-4 mb-4">
              <ShimmerSkeleton className="h-20 w-3/4" />
              <ShimmerSkeleton className="h-20 w-3/4 ml-auto" />
              <ShimmerSkeleton className="h-20 w-3/4" />
            </div>
            <ShimmerSkeleton className="h-24 w-full" />
          </div>
        </div>
      </DashboardLayout>
    );
  }

  if (!session) return null;

  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="finance Dashboard"
      userName={session?.user?.name || 'User'}
      userRole={session?.user?.role || 'finance'}
      onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
      profileHref="/finance/profile"
    >
      <div className="relative flex h-[calc(100dvh-11rem)] min-h-[420px] min-w-0 overflow-hidden md:h-[calc(100dvh-9.5rem)]">
        {mobileHistoryOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/50 md:hidden"
            onClick={() => setMobileHistoryOpen(false)}
            aria-hidden="true"
          />
        )}

        {/* Chat History Sidebar */}
        <div
          className={`${
            mobileHistoryOpen
              ? 'fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] bg-background shadow-2xl md:static md:w-64 md:shadow-none'
              : 'hidden md:flex md:w-64'
          } shrink-0 border-r border-border md:bg-card/30 backdrop-blur-sm flex-col`}
        >
          <div className="flex items-center gap-2 border-b border-border p-3 md:p-4 flex-shrink-0">
            <Button onClick={startNewChat} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90">
              <Plus className="w-4 h-4 mr-2" />
              New Chat
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="md:hidden shrink-0"
              onClick={() => setMobileHistoryOpen(false)}
              aria-label="Close chat history"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            {/* Recent Chats */}
            <div className="p-3">
              <h3 className="text-xs font-semibold text-muted-foreground mb-2 flex items-center">
                <MessageSquare className="w-3 h-3 mr-1" />
                Recent Chats
              </h3>
              {loadingHistory ? (
                <div className="flex justify-center py-4">
                  <div className="w-4 h-4 border-2 border-muted-foreground border-t-transparent rounded-full animate-spin" />
                </div>
              ) : chatHistory.length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-4">No chat history yet</p>
              ) : (
                <div className="space-y-1">
                  {chatHistory.map((chat) => (
                    <div
                      key={chat._id}
                      onClick={() => loadChat(chat)}
                      className={`p-2 rounded-none cursor-pointer transition-all group hover:bg-muted ${
                        currentChatId === chat._id ? 'bg-muted ring-1 ring-primary/40' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-foreground truncate" title={chat.title}>{chat.title}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">{new Date(chat.createdAt).toLocaleDateString()}</p>
                        </div>
                        <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                          <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground" onClick={(e) => toggleArchive(chat._id, chat.isArchived, e)} title="Archive">
                            <Archive className="w-3 h-3" />
                          </Button>
                          <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-muted-foreground hover:text-red-400" onClick={(e) => deleteChat(chat._id, e)} disabled={deletingChatId === chat._id} title="Delete">
                            {deletingChatId === chat._id ? (
                              <div className="w-3 h-3 border-2 border-red-400 border-t-transparent rounded-full animate-spin" />
                            ) : (
                              <Trash2 className="w-3 h-3" />
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Archived Chats */}
            {archivedChats.length > 0 && (
              <div className="p-3 border-t border-border">
                <h3 className="text-xs font-semibold text-muted-foreground mb-2 flex items-center">
                  <Archive className="w-3 h-3 mr-1" />
                  Archived Chats
                </h3>
                <div className="space-y-1">
                  {archivedChats.map((chat) => (
                    <div
                      key={chat._id}
                      onClick={() => loadChat(chat)}
                      className={`p-2 rounded-none cursor-pointer transition-all group hover:bg-muted ${
                        currentChatId === chat._id ? 'bg-muted ring-1 ring-primary/40' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground truncate" title={chat.title}>{chat.title}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">{new Date(chat.createdAt).toLocaleDateString()}</p>
                        </div>
                        <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                          <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground" onClick={(e) => toggleArchive(chat._id, chat.isArchived, e)} title="Restore">
                            <MessageSquare className="w-3 h-3" />
                          </Button>
                          <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-muted-foreground hover:text-red-400" onClick={(e) => deleteChat(chat._id, e)} disabled={deletingChatId === chat._id} title="Delete">
                            {deletingChatId === chat._id ? (
                              <div className="w-3 h-3 border-2 border-red-400 border-t-transparent rounded-full animate-spin" />
                            ) : (
                              <Trash2 className="w-3 h-3" />
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Main Chat Area */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Chat Title Header */}
          <div className="flex items-center justify-between gap-2 p-3 sm:p-4 border-b border-border bg-card/50 backdrop-blur-sm flex-shrink-0">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="h-8 w-8 shrink-0 md:hidden"
                onClick={() => setMobileHistoryOpen(true)}
                aria-label="Open chat history"
              >
                <PanelLeft className="h-4 w-4" />
              </Button>
              <h2 className="truncate text-base sm:text-xl font-bold text-foreground">
                {currentChatId ? chatHistory.find(c => c._id === currentChatId)?.title || 'Finance AI Assistant' : 'Finance AI Assistant'}
              </h2>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={startNewChat}
              className="shrink-0 md:hidden"
            >
              <Plus className="w-3.5 h-3.5 mr-1" />
              New
            </Button>
          </div>

          {/* Messages Area with Scroll */}
          <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-6 space-y-4 sm:space-y-6">
            {messages.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-center">
                <div className="w-16 h-16 rounded-full bg-primary/10 text-primary flex items-center justify-center mb-4">
                  <MessageSquare className="w-8 h-8" />
                </div>
                <h2 className="text-2xl font-bold text-foreground mb-2">Finance AI Assistant</h2>
                <p className="text-muted-foreground max-w-md">
                  Ask me anything about invoices, ledgers, journal entries, payments, or financial reports.
                </p>
                {isDemoMode() && (
                  <div className="mt-6 flex flex-wrap justify-center gap-2 max-w-xl">
                    {DEMO_SUGGESTED_PROMPTS.map((item) => (
                      <Button
                        key={item.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          handleSubmit({ preventDefault() {} } as React.FormEvent, item.prompt)
                        }
                      >
                        {item.label}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              messages.map((message) => (
                <div key={message.id} className={`flex gap-4 ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  {message.role === 'assistant' && (
                    <div className="w-8 h-8 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
                      <MessageSquare className="w-4 h-4" />
                    </div>
                  )}
                  <div className={`max-w-[88%] sm:max-w-[78%] md:max-w-[70%] min-w-0 overflow-x-auto break-words rounded-lg px-3.5 py-2.5 sm:px-4 sm:py-3 ${message.role === 'user' ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground'}`}>
                    {message.isLoading ? (
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin opacity-60" />
                        <span className="text-sm">Thinking...</span>
                      </div>
                    ) : message.role === 'assistant' ? (
                      <>
                        <AiMarkdown content={message.content} />
                        {message.proposal && (
                          <div className="mt-3 border border-amber-500/40 bg-amber-500/10 rounded-lg p-3">
                            <p className="text-xs text-amber-500 font-medium mb-2">Confirmation required — this action has not been applied yet.</p>
                            {message.proposal.status === 'pending' ? (
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleProposalDecision(message.id, message.proposal!.id, 'confirm')}
                                  className="text-xs font-medium px-3 py-1.5 rounded bg-primary text-primary-foreground hover:bg-primary/90"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleProposalDecision(message.id, message.proposal!.id, 'reject')}
                                  className="text-xs font-medium px-3 py-1.5 rounded border border-border text-muted-foreground hover:bg-accent"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <p className="text-xs text-muted-foreground capitalize">{message.proposal.status}</p>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <p className="whitespace-pre-wrap text-sm leading-relaxed m-0">{message.content}</p>
                    )}
                  </div>
                  {message.role === 'user' && (
                    <div className="w-8 h-8 rounded-full bg-muted text-foreground flex items-center justify-center shrink-0">
                      <span className="text-sm font-medium">{session?.user?.name?.charAt(0).toUpperCase() || 'U'}</span>
                    </div>
                  )}
                </div>
              ))
            )}
            {(() => {
              const lastMsg = messages[messages.length - 1];
              return lastMsg && lastMsg.role === "assistant" && lastMsg.quickReplies && lastMsg.quickReplies.length > 0 ? (
                <div className="px-1 pb-2">
                  <FlowQuickReplies replies={lastMsg.quickReplies} disabled={isLoading} onPick={(v) => handleSubmit({ preventDefault() {} } as React.FormEvent, v)} />
                </div>
              ) : null;
            })()}
            <div ref={messagesEndRef} />
          </div>

          {/* Input at Bottom */}
          <div className="p-3 sm:p-4 border-t border-border bg-card/50 backdrop-blur-sm flex-shrink-0">
            <ChatAttachmentBar attachments={attachments} removeAttachment={removeAttachment} fileInputRef={fileInputRef} addFiles={addFiles} />
            <form onSubmit={handleSubmit} className="flex gap-2 items-end">
              <div className="flex-1 min-w-0 relative">
                <Textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  placeholder="Ask Anything"
                  className="min-h-[56px] sm:min-h-[60px] max-h-[200px] resize-none bg-background border-border text-foreground placeholder:text-muted-foreground pl-10 pr-10"
                />
                <Button type="button" size="sm" variant="ghost" onClick={() => fileInputRef.current?.click()} disabled={isLoading} title="Attach a document or image" className="absolute left-2 bottom-2 h-8 w-8 p-0 text-muted-foreground hover:text-foreground">
                  <Paperclip className="w-4 h-4" />
                </Button>
                {micSupported && (
                  <Button type="button" size="sm" variant="ghost" onClick={toggleMic} aria-pressed={listening} disabled={isLoading || transcribing} title={listening ? "Stop and transcribe" : transcribing ? "Transcribing…" : "Speak your message"} className={`absolute right-2 bottom-2 h-8 w-8 p-0 ${listening ? "text-red-500 animate-pulse" : transcribing ? "text-primary" : "text-muted-foreground hover:text-foreground"}`}>
                    <Mic className="w-4 h-4" />
                  </Button>
                )}
              </div>
              <Button type="submit" disabled={isLoading || (!input.trim() && attachments.length === 0)} className="h-[56px] sm:h-[60px] shrink-0 px-4 sm:px-6 bg-primary text-primary-foreground hover:bg-primary/90">
                {isLoading ? (
                  <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <Send className="w-5 h-5" />
                )}
              </Button>
            </form>
            <VoiceActivity listening={listening} transcribing={transcribing} levels={audioLevels} className="mt-2" />
            <AiUsageIndicator />
            <div className="text-xs text-muted-foreground text-center mt-2">
              AI Assistant for Finance • Powered by Aupulens
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
