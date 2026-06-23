/**
 * MobileChatPage — 手机聊天页面
 *
 * 消息气泡列表 + textarea 输入框，通过 GatewayClient (/api/ws JSON-RPC)
 * 与后端通信。与桌面版共用相同的 tui_gateway 后端，支持流式回复、
 * 工具调用、审批请求、会话管理。桌面版 ChatPage 的功能完整移植。
 *
 * 路由：/m（手机浏览器访问）
 */

import { Button } from "@nous-research/ui/ui/components/button";
import { cn } from "@/lib/utils";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { GatewayClient, type ConnectionState } from "@/lib/gatewayClient";
import { api, HERMES_BASE_PATH } from "@/lib/api";
import { ArrowUp, Plus, RotateCcw } from "lucide-react";

// ── Types ─────────────────────────────────────────────────────────────────

interface Bubble {
  id: string;
  role: "user" | "assistant" | "tool" | "system" | "thinking";
  text: string;
  active?: boolean;
  toolName?: string;
}

interface ApprovalRequest {
  id: string;
  prompt: string;
  options: { label: string; value: string }[];
}

// uid() is only available in secure contexts (HTTPS).
// Fall back to Math.random when accessed over plain HTTP (LAN).
function uid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return uid();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ── Icons ──────────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <span className="inline-block size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
  );
}

// ── Component ─────────────────────────────────────────────────────────────

export default function MobileChatPage() {
  // Reconnect counter — bump to force a fresh GatewayClient
  const [version, setVersion] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const gw = useMemo(() => new GatewayClient(), [version]);

  const [state, setState] = useState<ConnectionState>("idle");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelName, setModelName] = useState("");

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingTextRef = useRef(""); // accumulate message.delta text
  const hasAssistantRef = useRef(false);

  // Auto-scroll
  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      listRef.current?.scrollTo({
        top: listRef.current.scrollHeight,
        behavior: "smooth",
      });
    });
  };

  // ── GatewayClient lifecycle ───────────────────────────────────────────
  useEffect(() => {
    const unsubs: (() => void)[] = [];

    // Connection state
    unsubs.push(gw.onState(setState));

    // Session info
    unsubs.push(
      gw.on<{ model?: string }>("session.info", (ev) => {
        if (ev.payload?.model) setModelName(ev.payload.model);
      })
    );

    // Message start — create a new assistant bubble
    unsubs.push(
      gw.on("message.start", () => {
        hasAssistantRef.current = true;
        pendingTextRef.current = "";
        setBubbles((prev) => [
          ...prev,
          { id: uid(), role: "assistant", text: "" },
        ]);
      })
    );

    // Message delta — append text to the current assistant bubble
    unsubs.push(
      gw.on<{ text?: string }>("message.delta", (ev) => {
        const chunk = ev.payload?.text ?? "";
        pendingTextRef.current += chunk;
        setBubbles((prev) => {
          const updated = [...prev];
          for (let i = updated.length - 1; i >= 0; i--) {
            if (updated[i].role === "assistant" && !updated[i].toolName) {
              updated[i] = { ...updated[i], text: updated[i].text + chunk };
              break;
            }
          }
          return updated;
        });
        scrollToBottom();
      })
    );

    // Message complete
    unsubs.push(
      gw.on("message.complete", () => {
        setBusy(false);
        hasAssistantRef.current = false;
      })
    );

    // Tool start
    unsubs.push(
      gw.on<{ name?: string }>("tool.start", (ev) => {
        setBubbles((prev) => [
          ...prev,
          {
            id: uid(),
            role: "tool",
            text: "",
            active: true,
            toolName: ev.payload?.name ?? "Tool",
          },
        ]);
      })
    );

    // Tool complete
    unsubs.push(
      gw.on<{ name?: string }>("tool.complete", () => {
        setBubbles((prev) => {
          const updated = [...prev];
          for (let i = updated.length - 1; i >= 0; i--) {
            if (updated[i].role === "tool" && updated[i].active) {
              updated[i] = { ...updated[i], active: false };
              break;
            }
          }
          return updated;
        });
      })
    );

    // Status update (thinking messages)
    unsubs.push(
      gw.on<{ kind?: string; text?: string }>("status.update", (ev) => {
        if (ev.payload?.kind === "thinking") {
          setBubbles((prev) => {
            const last = prev[prev.length - 1];
            if (last?.role === "thinking") {
              const updated = [...prev];
              updated[updated.length - 1] = {
                ...last,
                text: ev.payload?.text ?? last.text,
              };
              return updated;
            }
            return [
              ...prev,
              {
                id: uid(),
                role: "thinking",
                text: ev.payload?.text ?? "",
              },
            ];
          });
        }
      })
    );

    // Approval request
    unsubs.push(
      gw.on<{ prompt?: string; options?: { label: string; value: string }[] }>(
        "approval.request",
        (ev) => {
          setApproval({
            id: ev.session_id ?? "unknown",
            prompt: ev.payload?.prompt ?? "Approval required",
            options: ev.payload?.options ?? [],
          });
        }
      )
    );

    // Error
    unsubs.push(
      gw.on<{ message?: string }>("error", (ev) => {
        setError(ev.payload?.message ?? "Unknown error");
        setBusy(false);
      })
    );

    // ── Connect + create session ────────────────────────────────────────
    let cancelled = false;
    async function boot() {
      try {
        await gw.connect();
        if (cancelled) return;

        const result = await gw.request<{ session_id: string }>(
          "session.create",
          { title: "Mobile Chat" }
        );
        if (cancelled) return;
        setSessionId(result.session_id);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to connect"
          );
        }
      }
    }
    boot();

    return () => {
      cancelled = true;
      unsubs.forEach((fn) => fn());
      gw.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  // ── Send message ─────────────────────────────────────────────────────
  const sendMessage = useCallback(async () => {
    const text = input.trim();
    if (!text || !sessionId || busy) return;

    setInput("");
    setBubbles((prev) => [
      ...prev,
      { id: uid(), role: "user", text },
    ]);
    setBusy(true);
    setError(null);
    scrollToBottom();

    try {
      await gw.request("prompt.submit", { session_id: sessionId, text });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }, [input, sessionId, busy, gw]);

  // ── New session ──────────────────────────────────────────────────────
  const newSession = useCallback(async () => {
    setBusy(false);
    setBubbles([]);
    setError(null);
    setApproval(null);
    setModelName("");
    hasAssistantRef.current = false;
    pendingTextRef.current = "";

    try {
      const result = await gw.request<{ session_id: string }>(
        "session.create",
        { title: "Mobile Chat" }
      );
      setSessionId(result.session_id);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to create session"
      );
    }
  }, [gw]);

  // ── Approval response ────────────────────────────────────────────────
  const respondApproval = useCallback(
    async (value: string) => {
      if (!approval) return;
      try {
        await gw.request("approval.respond", {
          session_id: approval.id,
          action: value,
        });
      } catch {
        // ignore
      }
      setApproval(null);
    },
    [approval, gw]
  );

  // ── Reconnect ────────────────────────────────────────────────────────
  const reconnect = useCallback(() => {
    setVersion((v) => v + 1);
    setBubbles([]);
    setError(null);
    setApproval(null);
    setSessionId(null);
    setBusy(false);
  }, []);

  // ── Keyboard ─────────────────────────────────────────────────────────
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  // ── Read model config for display ────────────────────────────────────
  useEffect(() => {
    if (!modelName) {
      api
        .getConfig()
        .then((cfg) => {
          const m =
            typeof cfg?.model === "object" ? (cfg.model as Record<string, unknown>) : {};
          setModelName(
            typeof m?.default === "string" ? String(m.default) : ""
          );
        })
        .catch(() => {});
    }
  }, [modelName]);

  // ── Connection status ────────────────────────────────────────────────
  const isConnected = state === "open";
  const isConnecting = state === "connecting";

  return (
    <div className="flex h-dvh w-full flex-col bg-background text-foreground">
      {/* ── Header ────────────────────────────────────────────────────── */}
      <header className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-sm font-semibold shrink-0">Chat</h1>
          {modelName && (
            <span className="truncate rounded bg-muted px-2 py-0.5 text-[10px] text-muted-foreground max-w-[160px]">
              {modelName}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {isConnecting && <Spinner />}
          {!isConnected && state !== "idle" && (
            <button
              className="flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-accent"
              onClick={reconnect}
              title="Reconnect"
            >
              <RotateCcw size={16} />
            </button>
          )}
          <button
            className="flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-accent"
            onClick={newSession}
            title="New session"
          >
            <Plus size={18} />
          </button>
          <a
            href={`${HERMES_BASE_PATH}/models`}
            className="flex items-center gap-1 rounded bg-muted px-2 py-1 text-[10px] text-muted-foreground hover:text-foreground"
          >
            Model
          </a>
        </div>
      </header>

      {/* ── Messages ──────────────────────────────────────────────────── */}
      <div
        ref={listRef}
        className="flex-1 overflow-y-auto overscroll-contain px-4 py-4"
      >
        {bubbles.length === 0 && state === "open" && !busy && (
          <p className="mt-16 text-center text-sm text-muted-foreground">
            Send a message to start chatting.
          </p>
        )}
        {state === "idle" && (
          <p className="mt-16 text-center text-sm text-muted-foreground">
            Connecting…
          </p>
        )}
        <div className="flex flex-col gap-3">
          {bubbles.map((b) => (
            <div
              key={b.id}
              className={cn(
                "rounded-lg px-3 py-2 text-sm leading-relaxed",
                b.role === "user" &&
                  "ml-auto max-w-[85%] bg-primary text-primary-foreground",
                b.role === "assistant" &&
                  "mr-auto max-w-[85%] bg-muted",
                b.role === "tool" &&
                  "mr-auto w-full max-w-full bg-muted/50 text-xs",
                b.role === "thinking" &&
                  "mr-auto max-w-[85%] bg-muted/50 text-xs italic text-muted-foreground",
                b.role === "system" &&
                  "mx-auto text-center text-xs text-muted-foreground"
              )}
            >
              {b.role === "tool" ? (
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-foreground/70">
                    {b.active ? "🔧 " : "✅ "}
                    {b.toolName}
                  </span>
                  {b.active && (
                    <span className="flex items-center gap-1 text-muted-foreground">
                      <Spinner /> Running…
                    </span>
                  )}
                </div>
              ) : b.role === "thinking" ? (
                <p className="flex items-center gap-1">
                  <Spinner /> {b.text || "Thinking…"}
                </p>
              ) : (
                <p className="whitespace-pre-wrap break-words">{b.text}</p>
              )}
            </div>
          ))}
          {busy && !hasAssistantRef.current && (
            <div className="mr-auto max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
              <span className="flex items-center gap-1">
                <Spinner /> Processing…
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Approval request ──────────────────────────────────────────── */}
      {approval &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-end bg-black/30 pb-[max(2rem,env(safe-area-inset-bottom))]">
            <div className="w-full rounded-t-2xl bg-background px-4 py-4 shadow-lg">
              <p className="mb-3 text-sm text-foreground/80">
                {approval.prompt}
              </p>
              <div className="flex flex-wrap gap-2">
                {approval.options.map((opt) => (
                  <Button
                    key={opt.value}
                    outlined
                    size="sm"
                    onClick={() => void respondApproval(opt.value)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ── Error bar ─────────────────────────────────────────────────── */}
      {error && (
        <div className="mx-4 mb-2 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2">
          <span className="flex-1 text-xs text-destructive">{error}</span>
          <button
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setError(null)}
          >
            ✕
          </button>
        </div>
      )}

      {/* ── Input area ────────────────────────────────────────────────── */}
      <div className="border-t border-border bg-background px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            className="max-h-32 min-h-[44px] flex-1 resize-none rounded-lg border border-border bg-muted px-3 py-2.5 text-sm leading-5 outline-none placeholder:text-muted-foreground focus:border-ring"
            placeholder={
              isConnected
                ? "Type a message…"
                : isConnecting
                  ? "Connecting…"
                  : "Disconnected"
            }
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={busy || !isConnected}
          />
          <button
            className={cn(
              "flex size-[44px] shrink-0 items-center justify-center rounded-lg transition-colors",
              busy || !input.trim() || !isConnected || !sessionId
                ? "bg-muted text-muted-foreground"
                : "bg-primary text-primary-foreground"
            )}
            disabled={busy || !input.trim() || !isConnected || !sessionId}
            onClick={() => void sendMessage()}
          >
            <ArrowUp size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}
