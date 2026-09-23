"use client";

import { useState, useRef } from "react";
import {
  BotIcon,
  BookOpenIcon,
  ChevronDownIcon,
  FileTextIcon,
  ImageIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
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

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  sources?: SourceCitation[];
  verification?: Verification;
};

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

export default function ChatPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: "assistant",
      content:
        "Hi! Ask me a question and I'll answer using evidence retrieved from the ingested corpus, with sources cited below each answer. Use \"Add to knowledge base\" to ingest a PDF or image first.",
    },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<{ ok: boolean; message: string } | null>(null);

  const sendMessage = async () => {
    if (!input.trim() || loading) return;
    const userMsg: ChatMessage = { role: "user", content: input.trim() };
    const newMessages: ChatMessage[] = [...messages, userMsg];
    setMessages(newMessages);
    setInput("");
    setLoading(true);
    setError(null);

    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: newMessages.map((m) => ({ role: m.role, content: m.content })),
          threadId,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(data.error || "Request failed");
      }

      const data = (await res.json()) as {
        reply: string;
        threadId: string;
        sources: SourceCitation[];
        verification?: Verification;
      };
      setThreadId(data.threadId);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: String(data.reply),
          sources: data.sources,
          verification: data.verification,
        },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setLoading(false);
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
      const res = await fetch("/api/ingest", { method: "POST", body: formData });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Ingestion failed");
      setUploadResult({
        ok: true,
        message: `Ingested ${data.chunksUpserted} chunk(s) from ${data.source}.`,
      });
      setUploadFile(null);
    } catch (e) {
      setUploadResult({ ok: false, message: e instanceof Error ? e.message : "Ingestion failed" });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex h-screen w-full flex-col bg-background">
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

          <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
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
                      <AlertDescription>{error}</AlertDescription>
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
          <Button onClick={sendMessage} disabled={loading || !input.trim()} size="icon">
            {loading ? <Spinner /> : <SendIcon />}
          </Button>
        </div>
      </footer>
    </div>
  );
}
