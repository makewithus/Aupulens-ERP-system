'use client';
import { VoiceActivity } from "@/components/ai/VoiceActivity";
import { AiUsageIndicator } from "@/components/ai/AiUsageIndicator";
import { refreshAiUsage } from "@/lib/hooks/useAiUsageSummary";
import { confirmDialog } from "@/components/providers/ConfirmRoot";


import { useState, useRef, useEffect } from 'react';
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { manufacturingSidebarConfig } from '@/config/sidebar/manufacturing';
import { Send, Trash2, Archive, Plus, MessageSquare, Mic, Paperclip } from 'lucide-react';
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
import { useToast } from '@/components/ui/use-toast';
import { useSpeechToText } from '@/lib/hooks/useSpeechToText';
import { Toaster } from '@/components/ui/toaster';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  isLoading?: boolean;
  quickReplies?: QuickReply[];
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

export default function ManufacturingAIAssistant() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { toast } = useToast();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const { attachments, addFiles, removeAttachment, handlePaste, fileInputRef, clear: clearAttachments } = useChatAttachments({ onError: (m) => toast({ title: 'Attachment', description: m }) });
  const { supported: micSupported, listening, transcribing, audioLevels, toggle: toggleMic } = useSpeechToText({
    onFinalText: (t) => setInput((prev) => (prev ? `${prev} ${t}` : t)),
    onError: (m) => toast({ title: 'Microphone', description: m }),
  });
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
  const [showMobileHistory, setShowMobileHistory] = useState(false);
  const [currentChatId, setCurrentChatId] = useState<string | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<any>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const [currentTask, setCurrentTask] = useState<any>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useAutoResizeTextarea(textareaRef, input);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/auth/manufacturing');
    }
    // Any authenticated user (incl. admin / master-admin) may view this — the
    // old role gate bounced other roles to /auth/manufacturing → their dashboard.
  }, [status, router, session]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    if (status === 'authenticated') {
      fetchChatHistory();
    }
  }, [status]);

  const fetchChatHistory = async () => {
    try {
      setLoadingHistory(true);
      const response = await fetch('/api/manufacturing/chat-history?includeArchived=true');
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
      const chatMessages = messages.map(msg => ({
        role: msg.role,
        content: msg.content,
        timestamp: msg.timestamp
      }));

      await fetch('/api/manufacturing/chat-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: currentChatId,
          messages: chatMessages
        })
      });
    } catch (error) {
      console.error('Error saving chat:', error);
    }
  };

  const loadChat = (chat: ChatHistoryItem) => {
    // No success toast on load — only surface a failure if it can't be opened.
    try {
      if (!chat || !Array.isArray(chat.messages)) throw new Error('Chat not found');
      const loadedMessages: Message[] = chat.messages.map((msg, idx) => ({
        id: `${chat._id}-${idx}`,
        role: msg.role,
        content: msg.content,
        timestamp: new Date(msg.timestamp)
      }));
      setMessages(loadedMessages);
      setCurrentChatId(chat._id);
      setShowMobileHistory(false);
    } catch {
      toast({ title: 'Failed to load chat', description: 'This conversation could not be opened.' });
    }
  };

  const deleteChat = async (chatId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    
    if (deletingChatId) return;
    
    if (!await confirmDialog({ title: 'Are you sure you want to delete this chat?' })) {
      return;
    }

    try {
      setDeletingChatId(chatId);
      const response = await fetch(`/api/manufacturing/chat-history?chatId=${chatId}`, {
        method: 'DELETE'
      });

      if (response.ok) {
        if (currentChatId === chatId) {
          setMessages([]);
          setCurrentChatId(null);
        }
        await fetchChatHistory();
        toast({
          title: 'Chat deleted',
          description: 'Chat has been permanently deleted.'
        });
      } else {
        throw new Error('Failed to delete chat');
      }
    } catch (error) {
      console.error('Error deleting chat:', error);
      toast({
        title: 'Error',
        description: 'Failed to delete chat. Please try again.',
        variant: 'destructive'
      });
    } finally {
      setDeletingChatId(null);
    }
  };

  const toggleArchive = async (chatId: string, isArchived: boolean, event: React.MouseEvent) => {
    event.stopPropagation();
    
    try {
      const response = await fetch('/api/manufacturing/chat-history/archive', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, isArchived: !isArchived })
      });

      if (response.ok) {
        await fetchChatHistory();
        toast({
          title: isArchived ? 'Chat restored' : 'Chat archived',
          description: isArchived ? 'Chat moved to recent chats' : 'Chat moved to archive'
        });
      }
    } catch (error) {
      console.error('Error toggling archive:', error);
      toast({
        title: 'Error',
        description: 'Failed to update chat. Please try again.',
        variant: 'destructive'
      });
    }
  };

  const startNewChat = () => {
    setMessages([]);
    setCurrentChatId(null);
    setShowMobileHistory(false);
    textareaRef.current?.focus();
    toast({
      title: 'New chat started',
      description: 'Start a fresh conversation'
    });
  };

  const handleSubmit = async (e: React.FormEvent, overrideInput?: string) => {
    e.preventDefault();
    if ((!(overrideInput ?? input).trim() && attachments.length === 0) || isLoading) return;

    const isFirstMessage = messages.length === 0;
    const sentAttachments = attachments;
    const userInputText = (overrideInput ?? input).trim() || (sentAttachments.length ? 'Please read the attached file(s) and help accordingly.' : '');
    const userMessage: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: userInputText,
      timestamp: new Date()
    };

    const loadingMessage: Message = {
      id: (Date.now() + 1).toString(),
      role: 'assistant',
      content: '',
      timestamp: new Date(),
      isLoading: true
    };

    setMessages(prev => [...prev, userMessage, loadingMessage]);
    setInput('');
    clearAttachments();
    setIsLoading(true);

    // AI-native create: try this FIRST. If the message is a create request —
    // for THIS module's forms or any OTHER module's (e.g. "create an
    // employee" while sitting in the Manufacturing assistant) — extract the
    // fields and take the user straight to the real, pre-filled form instead
    // of just describing the steps. Falls through to the normal Q&A assistant
    // below when the message isn't a create request at all.
    try {
      const outcome = await tryAiCreateFlow({ text: userInputText, attachments: sentAttachments });
      if (outcome.handled) {
        const assistantMessage: Message = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: buildQuickReplies(outcome).length ? stripChoiceText(outcome.message) : outcome.message, quickReplies: buildQuickReplies(outcome),
          timestamp: new Date(),
        };
        setMessages(prev => prev.filter(msg => !msg.isLoading).concat(assistantMessage));
        setIsLoading(false);
        // Persist this turn just like a normal Q&A reply, so it shows up in
        // Recent Chats and the user can pick the thread back up later.
        if (isFirstMessage) {
          const title = userInputText.slice(0, 50).toUpperCase();
          fetch('/api/manufacturing/chat-history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title,
              messages: [
                { role: 'user', content: userInputText, timestamp: userMessage.timestamp },
                { role: 'assistant', content: outcome.message, timestamp: assistantMessage.timestamp },
              ],
            }),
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
        const assistantMessage: Message = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: navOutcome.message || '',
          timestamp: new Date(),
        };
        setMessages(prev => prev.filter(msg => !msg.isLoading).concat(assistantMessage));
        setIsLoading(false);
        if (isFirstMessage) {
          const title = userInputText.slice(0, 50).toUpperCase();
          fetch('/api/manufacturing/chat-history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title,
              messages: [
                { role: 'user', content: userInputText, timestamp: userMessage.timestamp },
                { role: 'assistant', content: assistantMessage.content, timestamp: assistantMessage.timestamp },
              ],
            }),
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
      // A typed message is NEVER auto-interpreted as a confirmation. Executing
      // a data mutation requires an explicit click on the Confirm button below
      // (handleConfirmAction) — typing "yes" no longer triggers execution, so an
      // ambiguous reply like "yes, but change the qty" can't silently run.
      const response = await fetch('/api/manufacturing/ai-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: userInputText,
          chatId: currentChatId,
          history: messages.filter(m => !m.isLoading && m.content).map(m => ({ role: m.role, content: m.content })),
          attachments: sentAttachments,
          confirmAction: false,
          actionData: null,
          currentTask: currentTask,
          cancelAction: false,
          requestId: crypto.randomUUID(),
        })
      });

      const data = await response.json();

      // Handle pending action for confirmation
      if (data.pendingAction) {
        setPendingAction(data.pendingAction);
        setIsConfirming(true);
      } else {
        // Clear pending action if user confirmed, cancelled, or action was completed
        setPendingAction(null);
        setIsConfirming(false);
      }

      // Handle current task context for continuations
      if (data.taskIntent && data.taskIntent !== 'none') {
        setCurrentTask({
          intent: data.taskIntent,
          providedData: data.providedData || {},
          missingFields: data.missingFields || [],
          requiresConfirmation: data.requiresConfirmation || false
        });
      } else if (!data.pendingAction && !data.success) {
        // Clear task context if not continuing a task and not a successful execution
        setCurrentTask(null);
      }

      const assistantMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: data.response || (data?.handled && data?.message) || 'I apologize, but I encountered an error processing your request.',
        timestamp: new Date(),
        quickReplies: data.actions?.map((a: { label: string; value: string }) => ({ label: a.label, value: a.value, kind: "action" as const })),
      };

      setMessages(prev => prev.filter(msg => !msg.isLoading).concat(assistantMessage));

      if (isFirstMessage) {
        const title = userInputText.slice(0, 50).toUpperCase();
        const newMessages = [
          {
            role: 'user' as const,
            content: userInputText,
            timestamp: userMessage.timestamp
          },
          {
            role: 'assistant' as const,
            content: data.response,
            timestamp: assistantMessage.timestamp
          }
        ];

        const saveResponse = await fetch('/api/manufacturing/chat-history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            conversationId: data.conversationId,
            messages: newMessages
          })
        });

        if (saveResponse.ok) {
          const savedData = await saveResponse.json();
          setCurrentChatId(savedData.chat._id);
          await fetchChatHistory();
          toast({
            title: 'Chat saved',
            description: 'New conversation started and saved.'
          });
        }
      } else await fetchChatHistory(); // Server persisted this exchange.
    } catch (error) {
      console.error('Error:', error);
      setMessages(prev => prev.filter(msg => !msg.isLoading).concat({
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: 'I apologize, but I encountered an error. Please try again.',
        timestamp: new Date()
      }));
      toast({
        title: 'Error',
        description: 'Failed to get response. Please try again.',
        variant: 'destructive'
      });
    } finally {
      setIsLoading(false);
    }
  };

  // Explicit confirm/cancel of a pending action — the ONLY way to execute a
  // data mutation from the assistant (replaces the old keyword matching on the
  // typed message). Triggered by the Confirm / Cancel buttons rendered below
  // the assistant's confirmation prompt.
  const resolvePendingAction = async (confirm: boolean) => {
    if (!pendingAction || isLoading) return;
    setIsLoading(true);
    setMessages(prev => [...prev, {
      id: (Date.now() + 2).toString(),
      role: 'assistant',
      content: '',
      timestamp: new Date(),
      isLoading: true,
    }]);

    try {
      const response = await fetch('/api/manufacturing/ai-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: confirm ? 'Confirm action' : 'Cancel action',
          confirmAction: confirm,
          actionData: confirm ? pendingAction : null,
          cancelAction: !confirm,
          currentTask,
        }),
      });
      const data = await response.json();

      // Either path clears the pending action — it has now been resolved.
      setPendingAction(null);
      setIsConfirming(false);
      if (!data.pendingAction) setCurrentTask(null);

      setMessages(prev => prev.filter(msg => !msg.isLoading).concat({
        id: (Date.now() + 3).toString(),
        role: 'assistant',
        content: data.response || (confirm ? 'Action completed.' : 'Action cancelled.'),
        timestamp: new Date(),
      }));

      // Persist the updated conversation.
      if (currentChatId) await saveCurrentChat();
    } catch (error) {
      console.error('Error resolving action:', error);
      setMessages(prev => prev.filter(msg => !msg.isLoading).concat({
        id: (Date.now() + 3).toString(),
        role: 'assistant',
        content: 'I apologize, but I encountered an error resolving that action. Please try again.',
        timestamp: new Date(),
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleConfirmAction = () => resolvePendingAction(true);
  const handleCancelAction = () => resolvePendingAction(false);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e as any);
    }
  };

  if (status === 'loading') {
    return (
      <DashboardLayout
        sidebarConfig={manufacturingSidebarConfig}
        dashboardTitle="manufacturing Dashboard"
        userName="Manufacturing User"
        userRole="manufacturing"
        onSignOut={() => signOut({ callbackUrl: '/auth/manufacturing' })}
        profileHref="/manufacturing/profile"
      >
        <div className="flex h-[calc(100vh-8rem)] gap-4 bg-gradient-to-br from-gray-950 via-black to-gray-900 p-4">
          <div className="w-64 border-r border-border pr-4 space-y-2">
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
      sidebarConfig={manufacturingSidebarConfig}
      dashboardTitle="manufacturing Dashboard"
      userName={session?.user?.name || 'User'}
      userRole={session?.user?.role || 'manufacturing'}
      onSignOut={() => signOut({ callbackUrl: '/auth/manufacturing' })}
      profileHref="/manufacturing/profile"
    >
      <Toaster />
      <div className="flex h-[calc(100vh-8rem)] relative overflow-hidden">
        {/* Mobile History Backdrop */}
        {showMobileHistory && (
          <div
            className="fixed inset-0 z-20 bg-black/50 md:hidden"
            onClick={() => setShowMobileHistory(false)}
          />
        )}

        {/* Chat History Sidebar */}
        <div className={`${showMobileHistory ? 'flex fixed inset-y-0 left-0 z-30 w-72 shadow-2xl' : 'hidden'} md:flex md:static md:w-64 border-r border-border bg-background md:bg-background/30 backdrop-blur-sm flex-col flex-shrink-0 transition-all`}>
          <div className="p-4 border-b border-border flex-shrink-0 flex items-center justify-between gap-2">
            <Button 
              onClick={startNewChat}
              className="flex-1 bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              <Plus className="w-4 h-4 mr-2" />
              New Chat
            </Button>
            {showMobileHistory && (
              <Button
                variant="ghost"
                size="sm"
                className="md:hidden h-9 px-2"
                onClick={() => setShowMobileHistory(false)}
              >
                ✕
              </Button>
            )}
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
                  <div className="w-4 h-4 border-2 border-border border-t-transparent rounded-full animate-spin" />
                </div>
              ) : chatHistory.length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-4">No chat history yet</p>
              ) : (
                <div className="space-y-1">
                  {chatHistory.map((chat) => (
                    <div
                      key={chat._id}
                      onClick={() => loadChat(chat)}
                      className={`p-2 rounded-none cursor-pointer transition-all group hover:bg-accent/50 ${
                        currentChatId === chat._id ? 'bg-accent/70 ring-1 ring-blue-500/50' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-foreground truncate" title={chat.title}>
                            {chat.title}
                          </p>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {new Date(chat.createdAt).toLocaleDateString()}
                          </p>
                        </div>
                        <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0 text-muted-foreground hover:text-blue-400"
                            onClick={(e) => toggleArchive(chat._id, chat.isArchived, e)}
                            title="Archive"
                          >
                            <Archive className="w-3 h-3" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0 text-muted-foreground hover:text-red-400"
                            onClick={(e) => deleteChat(chat._id, e)}
                            disabled={deletingChatId === chat._id}
                            title="Delete"
                          >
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
                      className={`p-2 rounded-none cursor-pointer transition-all group hover:bg-accent/50 ${
                        currentChatId === chat._id ? 'bg-accent/70 ring-1 ring-blue-500/50' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground truncate" title={chat.title}>
                            {chat.title}
                          </p>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {new Date(chat.createdAt).toLocaleDateString()}
                          </p>
                        </div>
                        <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0 text-muted-foreground hover:text-blue-400"
                            onClick={(e) => toggleArchive(chat._id, chat.isArchived, e)}
                            title="Restore"
                          >
                            <MessageSquare className="w-3 h-3" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0 text-muted-foreground hover:text-red-400"
                            onClick={(e) => deleteChat(chat._id, e)}
                            disabled={deletingChatId === chat._id}
                            title="Delete"
                          >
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
        <div className="flex-1 flex flex-col min-w-0">
          {/* Chat Title Header */}
          <div className="p-3 sm:p-4 border-b border-border bg-background/50 backdrop-blur-sm flex-shrink-0 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Button
                variant="outline"
                size="sm"
                className="md:hidden h-8 px-2 text-xs shrink-0"
                onClick={() => setShowMobileHistory((v) => !v)}
              >
                <MessageSquare className="h-3.5 w-3.5 mr-1" />
                History
              </Button>
              <h2 className="text-base sm:text-xl font-bold text-foreground truncate">
                {currentChatId ? chatHistory.find(c => c._id === currentChatId)?.title || 'Manufacturing AI Assistant' : 'Manufacturing AI Assistant'}
              </h2>
            </div>
            <Button
              size="sm"
              onClick={startNewChat}
              className="md:hidden bg-primary hover:bg-primary/90 text-primary-foreground h-8 px-2 text-xs shrink-0"
            >
              <Plus className="w-3.5 h-3.5 mr-1" />
              New
            </Button>
          </div>

          {/* Messages Area with Scroll */}
          <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4 sm:space-y-6">
            {messages.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-center">
                <div className="w-16 h-16 rounded-full bg-primary/10 text-primary flex items-center justify-center mb-4">
                  <MessageSquare className="w-8 h-8" />
                </div>
                <h2 className="text-xl sm:text-2xl font-bold text-foreground mb-2">Manufacturing AI Assistant</h2>
                <p className="text-muted-foreground text-sm max-w-md">
                  Ask me anything about shipments, freight, customs clearance, tracking, or logistics reports.
                </p>
              </div>
            ) : (
              messages.map((message) => (
                <div
                  key={message.id}
                  className={`flex gap-2 sm:gap-4 ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  {message.role === 'assistant' && (
                    <div className="w-8 h-8 rounded-full bg-primary flex items-center justify-center flex-shrink-0">
                      <MessageSquare className="w-4 h-4" />
                    </div>
                  )}
                  <div
                    className={`max-w-[85%] sm:max-w-[75%] rounded-lg px-3 sm:px-4 py-2 sm:py-3 ${
                      message.role === 'user'
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-foreground'
                    }`}
                  >
                    {message.isLoading ? (
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 border-2 border-border border-t-transparent rounded-full animate-spin" />
                        <span className="text-sm">Thinking...</span>
                      </div>
                    ) : message.role === 'assistant' ? (
                      <AiMarkdown content={message.content} />
                    ) : (
                      <p className="whitespace-pre-wrap text-sm leading-relaxed m-0">{message.content}</p>
                    )}
                  </div>
                  {message.role === 'user' && (
                    <div className="w-8 h-8 rounded-full bg-accent flex items-center justify-center flex-shrink-0">
                      <span className="text-sm font-medium text-foreground">
                        {session?.user?.name?.charAt(0).toUpperCase() || 'U'}
                      </span>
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

          {/* Explicit confirm gate — a data mutation only runs on a button click,
              never by typing "yes". */}
          {isConfirming && pendingAction && (
            <div className="px-4 py-3 border-t border-amber-700/40 bg-amber-950/30 flex-shrink-0">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <p className="text-sm text-amber-200">
                  This will make a change to your data. Confirm to proceed?
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    onClick={handleConfirmAction}
                    disabled={isLoading}
                    className="h-9 px-4 bg-emerald-700 hover:bg-emerald-600 text-white"
                  >
                    Confirm
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleCancelAction}
                    disabled={isLoading}
                    className="h-9 px-4 border-border text-foreground hover:bg-accent"
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Input at Bottom */}
          <div className="p-3 sm:p-4 border-t border-border bg-background/50 backdrop-blur-sm flex-shrink-0">
            <ChatAttachmentBar attachments={attachments} removeAttachment={removeAttachment} fileInputRef={fileInputRef} addFiles={addFiles} />
            <form onSubmit={handleSubmit} className="flex gap-2 items-end">
              <div className="flex-1 relative min-w-0">
                <Textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  placeholder="Ask me about shipments, freight, customs clearance, tracking, logistics..."
                  className="min-h-[60px] max-h-[200px] resize-none bg-card/50 border-border text-foreground placeholder:text-muted-foreground pl-10 pr-10 text-sm"
                  disabled={isLoading}
                />
                <Button type="button" size="sm" variant="ghost" onClick={() => fileInputRef.current?.click()} disabled={isLoading} title="Attach a document or image" className="absolute left-2 bottom-2 h-8 w-8 p-0 text-muted-foreground hover:text-foreground">
                  <Paperclip className="w-4 h-4" />
                </Button>
                {micSupported && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={toggleMic} aria-pressed={listening}
                    disabled={isLoading || transcribing}
                    title={listening ? "Stop and transcribe" : transcribing ? "Transcribing…" : "Speak your message"}
                    className={`absolute right-2 bottom-2 h-8 w-8 p-0 ${listening ? "text-red-400 animate-pulse" : transcribing ? "text-blue-400" : "text-muted-foreground hover:text-foreground"}`}
                  >
                    <Mic className="w-4 h-4" />
                  </Button>
                )}
              </div>
              <Button 
                type="submit"
                disabled={isLoading || (!input.trim() && attachments.length === 0)}
                className="h-[60px] px-3 sm:px-6 bg-primary hover:bg-primary/90 text-primary-foreground shrink-0"
              >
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
              AI Assistant for Manufacturing • Powered by Aupulens
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
