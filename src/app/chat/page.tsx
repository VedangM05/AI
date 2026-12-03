"use client";

import { useState, useRef, useEffect } from "react";
import {
  BotIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ActivityIcon,
  FileTextIcon,
  HistoryIcon,
  RotateCcwIcon,
  ImageIcon,
  PlusIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  UserIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import {
  Message,
  MessageAvatar,
  MessageContent,
} from "@/components/ui/message";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type SourceCitation = {
  source: string;
  type: "text" | "image-caption";
  text: string;
  score: number;
};

type ClaimVerdict = {
  claim: string;
  status: "supported" | "unsupported" | "partially_supported";
};

type Verification = {
  groundednessScore: number;
  claims: ClaimVerdict[];
  regenerationCount: number;
};

type Trace = {
  runId: string;
  status: "running" | "ok" | "error";
  events: { node: string; ms: number; detail: Record<string, unknown> }[];
};

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  sources?: SourceCitation[];
  verification?: Verification;
  trace?: Trace;
};

type ThreadSummary = { id: string; title: string; updatedAt: number };

function ThreadList({
  threads,
  activeId,
  onSelect,
}: {
  threads: ThreadSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  if (threads.length === 0) return <p className="px-2 text-sm text-muted-foreground">No conversations yet.</p>;
  return (
    <div className="flex flex-col gap-1">
      {threads.map((t) => (
        <Button
          key={t.id}
          variant={t.id === activeId ? "secondary" : "ghost"}
          className="h-auto flex-col items-start gap-0.5 py-2 text-left"
          onClick={() => onSelect(t.id)}
        >
          <span className="line-clamp-2 w-full whitespace-normal text-sm">{t.title}</span>
          <span className="text-xs font-normal text-muted-foreground">{new Date(t.updatedAt).toLocaleString()}</span>
        </Button>
      ))}
    </div>
  );
}

// Session-recorder view: the per-node steps (and timings) behind one answer.
function RunTrace({ trace }: { trace: Trace }) {
  return (
    <Collapsible>
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="text-muted-foreground" />}>
        <ActivityIcon data-icon="inline-start" />
        Run trace ({trace.events.length} steps)
        <ChevronDownIcon data-icon="inline-end" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1.5 flex flex-col gap-1 font-mono text-xs text-muted-foreground">
          {trace.events.map((e, i) => (
            <div key={i} className="flex gap-2">
              <span className="w-16 shrink-0 font-medium text-foreground">{e.node}</span>
              <span className="w-14 shrink-0 text-right">{e.ms}ms</span>
              <span className="truncate">{JSON.stringify(e.detail)}</span>
            </div>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function GroundednessBadge({ verification }: { verification: Verification }) {
  if (verification.claims.length === 0) return null;

  const supportedCount = verification.claims.filter((c) => c.status === "supported").length;
  const fullyGrounded = supportedCount === verification.claims.length;

  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant={fullyGrounded ? "outline" : "destructive"} />}>
        {fullyGrounded ? (
          <ShieldCheckIcon data-icon="inline-start" />
        ) : (
          <ShieldAlertIcon data-icon="inline-start" />
        )}
        {supportedCount}/{verification.claims.length} claims grounded
      </TooltipTrigger>
      <TooltipContent>
        {fullyGrounded
          ? "Every claim in this answer is supported by the cited evidence."
          : `${verification.claims.length - supportedCount} claim(s) could not be verified against the evidence.`}
        {verification.regenerationCount > 0 &&
          ` (regenerated ${verification.regenerationCount}x to try to fix this)`}
      </TooltipContent>
    </Tooltip>
  );
}

const THREAD_STORAGE_KEY = "council-thread-id";
const GREETING: ChatMessage = {
  role: "assistant",
  content:
    "Hi! Ask about your documents and I'll answer only from retrieved evidence, with sources cited and every claim checked. Other questions get a general-knowledge answer, labeled as unverified. Use \"Add to knowledge base\" to ingest a PDF or image first.",
};

export default function ChatPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([GREETING]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [failedRunId, setFailedRunId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Strict mode: answer only from the documents (never from general knowledge).
  const [strict, setStrict] = useState(false);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [documents, setDocuments] = useState<{ source: string; chunks: number }[]>([]);

  const loadDocuments = async () => {
    try {
      const res = await fetch("/api/documents");
      if (res.ok) setDocuments((await res.json()).documents);
    } catch {
      // the list is a convenience; ignore failures
    }
  };

  const deleteDocument = async (source: string) => {
    await fetch(`/api/documents?source=${encodeURIComponent(source)}`, { method: "DELETE" });
    void loadDocuments();
  };

  // The server owns the actual history; localStorage is only "which thread was I in".
  const openThread = async (id: string): Promise<boolean> => {
    try {
      const res = await fetch(`/api/chat?threadId=${encodeURIComponent(id)}`);
      if (!res.ok) return false;
      const data = (await res.json()) as { messages: ChatMessage[] };
      if (data.messages.length === 0) return false;
      setMessages(data.messages);
      setThreadId(id);
      setError(null);
      setFailedRunId(null);
      localStorage.setItem(THREAD_STORAGE_KEY, id);
      return true;
    } catch {
      // Restoring history is a nicety -- fall back to the greeting silently.
      return false;
    }
  };

  useEffect(() => {
    void loadThreads();
    try {
      setStrict(localStorage.getItem("council-strict") === "1");
    } catch {
      // storage unavailable: default to off
    }
    const saved = localStorage.getItem(THREAD_STORAGE_KEY);
    if (!saved) return;
    void openThread(saved).then((ok) => ok || localStorage.removeItem(THREAD_STORAGE_KEY));
  }, []);

  const loadThreads = async () => {
    try {
      const res = await fetch("/api/chat");
      if (res.ok) setThreads(((await res.json()) as { threads: ThreadSummary[] }).threads);
    } catch {
      // list stays as-is
    }
  };

  const startNewChat = () => {
    localStorage.removeItem(THREAD_STORAGE_KEY);
    setThreadId(null);
    setMessages([GREETING]);
    setError(null);
    setFailedRunId(null);
  };

  // resumeRunId: re-run a failed answer from its last checkpoint instead of sending a new message.
  const sendMessage = async (resumeRunId?: string) => {
    if (loading || (!resumeRunId && !input.trim())) return;
    const messageText = input.trim();
    if (!resumeRunId) {
      setMessages((prev) => [...prev, { role: "user", content: messageText }]);
      setInput("");
    }
    setLoading(true);
    setError(null);
    setFailedRunId(null);

    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(resumeRunId ? { resumeRunId } : { message: messageText, threadId, strict }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: res.statusText }));
        setFailedRunId(data.runId ?? null);
        throw new Error(data.error || "Request failed");
      }

      const data = (await res.json()) as {
        reply: string;
        threadId: string;
        sources: SourceCitation[];
        verification?: Verification;
        trace?: Trace;
      };
      setThreadId(data.threadId);
      localStorage.setItem(THREAD_STORAGE_KEY, data.threadId);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: String(data.reply),
          sources: data.sources,
          verification: data.verification,
          trace: data.trace,
        },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setLoading(false);
      void loadThreads();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    e.target.style.height = "auto";
    e.target.style.height = `${Math.min(e.target.scrollHeight, 200)}px`;
  };

  const handleIngest = async () => {
    if (!uploadFile) return;
    setUploading(true);
    setUploadResult(null);
    try {
      const formData = new FormData();
      formData.append("file", uploadFile);
      // Async mode: the server returns a job id right away; poll until it finishes.
      const res = await fetch("/api/ingest?async=1", { method: "POST", body: formData });
      const started = await res.json();
      if (!res.ok) throw new Error(started.error || "Ingestion failed");
      for (;;) {
        await new Promise((r) => setTimeout(r, 1500));
        const job = await (await fetch(`/api/ingest?jobId=${started.jobId}`)).json();
        if (job.status === "error") throw new Error(job.error || "Ingestion failed");
        if (job.status === "done") {
          setUploadResult({ ok: true, message: `Ingested ${job.chunks} chunk(s) from ${job.filename}.` });
          break;
        }
      }
      void loadDocuments();
      setUploadFile(null);
    } catch (e) {
      setUploadResult({ ok: false, message: e instanceof Error ? e.message : "Ingestion failed" });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex h-screen w-full bg-background">
      {/* Thread sidebar (md+); below md the History button opens the same list in a sheet */}
      <aside className="hidden w-64 shrink-0 flex-col gap-3 border-r p-3 md:flex">
        <Button variant="outline" size="sm" onClick={startNewChat}>
          <PlusIcon data-icon="inline-start" />
          New chat
        </Button>
        <div className="-mx-1 flex-1 overflow-y-auto px-1">
          <ThreadList threads={threads} activeId={threadId} onSelect={(id) => void openThread(id)} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
      {/* Header */}
      <header className="border-b bg-background/80 backdrop-blur-sm">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
              <BotIcon />
            </div>
            <div>
              <h1 className="text-lg font-semibold text-foreground">Council of AI</h1>
              <p className="text-xs text-muted-foreground">Grounded, cited answers from your corpus</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Sheet
              open={historyOpen}
              onOpenChange={(open) => {
                setHistoryOpen(open);
                if (open) void loadThreads();
              }}
            >
              <SheetTrigger render={<Button variant="ghost" size="sm" className="md:hidden" />}>
                <HistoryIcon data-icon="inline-start" />
                History
              </SheetTrigger>
              <SheetContent side="left">
                <SheetHeader>
                  <SheetTitle>History</SheetTitle>
                  <SheetDescription>Past conversations from this browser session.</SheetDescription>
                </SheetHeader>
                <div className="overflow-y-auto px-4 pb-4">
                  <ThreadList
                    threads={threads}
                    activeId={threadId}
                    onSelect={async (id) => (await openThread(id)) && setHistoryOpen(false)}
                  />
                </div>
              </SheetContent>
            </Sheet>

            <Button variant="ghost" size="sm" className="md:hidden" onClick={startNewChat}>
              <PlusIcon data-icon="inline-start" />
              New chat
            </Button>

          <Button
            variant={strict ? "default" : "outline"}
            size="sm"
            aria-pressed={strict}
            title="Strict mode: answer only from your documents, never from general knowledge"
            onClick={() => {
              setStrict(!strict);
              try {
                localStorage.setItem("council-strict", strict ? "0" : "1");
              } catch {
                // preference just won't persist
              }
            }}
          >
            <ShieldCheckIcon data-icon="inline-start" />
            Strict
          </Button>

          <Sheet
            open={sheetOpen}
            onOpenChange={(open) => {
              setSheetOpen(open);
              if (open) void loadDocuments();
            }}
          >
            <SheetTrigger render={<Button variant="outline" size="sm" />}>
              <UploadIcon data-icon="inline-start" />
              Add to knowledge base
            </SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>Add to knowledge base</SheetTitle>
                <SheetDescription>
                  Upload a PDF or image. It will be chunked, embedded, and made searchable for future
                  questions.
                </SheetDescription>
              </SheetHeader>
              <div className="flex flex-col gap-3 px-4">
                <Input
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.webp,.gif"
                  onChange={(e) => {
                    setUploadFile(e.target.files?.[0] ?? null);
                    setUploadResult(null);
                  }}
                />
                {uploadFile && (
                  <Attachment>
                    <AttachmentMedia>
                      {uploadFile.type.startsWith("image/") ? <ImageIcon /> : <FileTextIcon />}
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle>{uploadFile.name}</AttachmentTitle>
                      <AttachmentDescription>
                        {(uploadFile.size / 1024).toFixed(1)} KB
                      </AttachmentDescription>
                    </AttachmentContent>
                  </Attachment>
                )}
                {uploadResult && (
                  <Alert variant={uploadResult.ok ? "default" : "destructive"}>
                    <AlertDescription>{uploadResult.message}</AlertDescription>
                  </Alert>
                )}
                <div className="mt-2 flex max-h-64 flex-col gap-1 overflow-y-auto">
                  <p className="text-xs font-medium text-muted-foreground">
                    In the knowledge base ({documents.length})
                  </p>
                  {documents.map((d) => (
                    <div key={d.source} className="flex items-center justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate">
                        {d.source} <span className="text-muted-foreground">· {d.chunks} chunk(s)</span>
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete ${d.source}`}
                        onClick={() => void deleteDocument(d.source)}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
              <SheetFooter>
                <Button onClick={handleIngest} disabled={!uploadFile || uploading}>
                  {uploading && <Spinner data-icon="inline-start" />}
                  Ingest file
                </Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
          </div>
        </div>
      </header>

      {/* Messages */}
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col overflow-hidden px-4 sm:px-6">
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1 py-6">
            <MessageScrollerViewport>
              <MessageScrollerContent>
                {messages.map((m, i) => (
                  <MessageScrollerItem key={i} scrollAnchor={i === messages.length - 1}>
                    <Message align={m.role === "user" ? "end" : "start"}>
                      <MessageAvatar>
                        {m.role === "assistant" ? <BotIcon className="size-4" /> : <UserIcon className="size-4" />}
                      </MessageAvatar>
                      <MessageContent>
                        <Bubble align={m.role === "user" ? "end" : "start"} variant={m.role === "user" ? "default" : "secondary"}>
                          <BubbleContent>
                            <span className="whitespace-pre-wrap break-words">{m.content}</span>
                          </BubbleContent>
                        </Bubble>

                        {m.trace?.events.some((e) => e.node === "route" && e.detail.mode === "general") && (
                          <Badge variant="secondary" className="w-fit">
                            General knowledge · not from your documents, not verified
                          </Badge>
                        )}

                        {m.sources && m.sources.length > 0 && (
                          <Collapsible>
                            <div className="flex items-center gap-1.5">
                              <CollapsibleTrigger
                                render={<Button variant="ghost" size="xs" className="text-muted-foreground" />}
                              >
                                <BookOpenIcon data-icon="inline-start" />
                                {m.sources.length} source{m.sources.length === 1 ? "" : "s"}
                                <ChevronDownIcon data-icon="inline-end" />
                              </CollapsibleTrigger>

                              {m.verification && <GroundednessBadge verification={m.verification} />}
                            </div>
                            <CollapsibleContent>
                              <div className="mt-1.5 flex flex-col gap-1.5">
                                {m.sources.map((s, j) => (
                                  <Card key={j} size="sm">
                                    <CardContent className="flex flex-col gap-1">
                                      <div className="flex items-center gap-1.5">
                                        <Badge variant={s.type === "image-caption" ? "secondary" : "outline"}>
                                          {s.type === "image-caption" ? "image" : "text"}
                                        </Badge>
                                        <span className="truncate text-xs font-medium">{s.source}</span>
                                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                                          {s.score.toFixed(2)}
                                        </span>
                                      </div>
                                      <p className="line-clamp-3 text-xs text-muted-foreground">{s.text}</p>
                                    </CardContent>
                                  </Card>
                                ))}
                                {m.verification && m.verification.claims.length > 0 && (
                                  <div className="mt-1 flex flex-col gap-1 border-t pt-2">
                                    <p className="text-xs font-medium text-muted-foreground">Claim verification</p>
                                    {m.verification.claims.map((c, j) => (
                                      <div key={j} className="flex items-start gap-1.5 text-xs">
                                        <Badge
                                          variant={c.status === "supported" ? "outline" : "destructive"}
                                          className="shrink-0"
                                        >
                                          {c.status.replace("_", " ")}
                                        </Badge>
                                        <span className="text-muted-foreground">{c.claim}</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </CollapsibleContent>
                          </Collapsible>
                        )}

                        {m.trace && <RunTrace trace={m.trace} />}
                      </MessageContent>
                    </Message>
                  </MessageScrollerItem>
                ))}

                {loading && (
                  <MessageScrollerItem>
                    <Message align="start">
                      <MessageAvatar>
                        <BotIcon className="size-4" />
                      </MessageAvatar>
                      <MessageContent>
                        <Bubble variant="secondary">
                          <BubbleContent className="flex items-center gap-2">
                            <Spinner />
                            Retrieving evidence and generating an answer…
                          </BubbleContent>
                        </Bubble>
                      </MessageContent>
                    </Message>
                  </MessageScrollerItem>
                )}

                {error && (
                  <MessageScrollerItem>
                    <Alert variant="destructive" className="mx-auto max-w-md">
                      <TriangleAlertIcon />
                      <AlertDescription>
                        {error}
                        {failedRunId && (
                          <Button variant="outline" size="xs" className="mt-2" onClick={() => sendMessage(failedRunId)}>
                            <RotateCcwIcon data-icon="inline-start" />
                            Resume from checkpoint
                          </Button>
                        )}
                      </AlertDescription>
                    </Alert>
                  </MessageScrollerItem>
                )}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>
      </main>

      {/* Input */}
      <footer className="border-t bg-background/80 backdrop-blur-sm">
        <div className="mx-auto flex max-w-4xl items-end gap-2 px-4 py-4 sm:px-6">
          <Textarea
            ref={textareaRef}
            value={input}
            onChange={handleInputChange}
            onKeyDown={onKeyDown}
            placeholder="Ask a question about your knowledge base… (Enter to send, Shift+Enter for new line)"
            rows={1}
            className="flex-1 resize-none"
            style={{ minHeight: "40px", maxHeight: "200px" }}
          />
          <Button onClick={() => sendMessage()} disabled={loading || !input.trim()} size="icon">
            {loading ? <Spinner /> : <SendIcon />}
          </Button>
        </div>
      </footer>
      </div>
    </div>
  );
}
