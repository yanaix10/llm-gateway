import React, { useMemo, useState } from "react";
import { Check, Code2, Copy, Database, Layers, MessageSquare, Send, Terminal } from "lucide-react";
import type { AdminState, RequestTrace } from "../types";
import { buildApiUrl, fmtMoney } from "../lib/api";
import { TraceWaterfall } from "./TraceWaterfall";

interface PlaygroundViewProps {
  data: AdminState;
  sessionKeys: Record<string, string>;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, kind?: "ok" | "err" | "info") => void;
}

interface PlaygroundResult {
  prompt: string;
  reply: string;
  modelUsed?: string;
  provider?: string;
  routingReason?: string;
  fallback?: boolean;
  cacheHit?: boolean;
  ttftMs?: number | null;
  totalMs?: number;
  tokens?: number;
  costUsd?: number;
  trace?: RequestTrace | null;
  raw?: unknown;
  error?: string;
}

export function PlaygroundView({ data, sessionKeys, onRefresh, onToast }: PlaygroundViewProps) {
  const teamIds = Object.keys(data.teams || {});
  const defaultTeam = teamIds[0] || "team-a";
  const [selectedKey, setSelectedKey] = useState<string>(
    sessionKeys[defaultTeam] || `sk-${defaultTeam}-demo`,
  );
  const [customKey, setCustomKey] = useState("");
  const [model, setModel] = useState("auto");
  const [stream, setStream] = useState(true);
  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [message, setMessage] = useState("Explain circuit breakers in two crisp sentences.");
  const [sending, setSending] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [activeTab, setActiveTab] = useState<"chat" | "trace" | "json" | "curl" | "python">("chat");
  const [result, setResult] = useState<PlaygroundResult | null>(null);

  const activeKey = customKey.trim() || selectedKey;

  const smartPreview = useMemo(() => {
    const sr = data.routing.smart_routing;
    if (!sr.enabled) return "Smart routing disabled";
    const applies =
      sr.apply_to === "always" || model === "auto" || model === data.routing.default_model;
    if (!applies) return `Explicit target -> ${model}`;
    const totalChars = (systemPrompt.trim() ? systemPrompt.trim().length : 0) + message.length;
    const hasCode = sr.code_blocks_force_hard && (message.includes("```") || systemPrompt.includes("```"));
    const isEasy = totalChars <= sr.easy_prompt_max_chars && !hasCode;
    const target = isEasy ? sr.easy_model : sr.hard_model;
    const reason = hasCode ? "code block detected" : `${totalChars}/${sr.easy_prompt_max_chars} chars`;
    return `Smart route -> ${target} (${reason})`;
  }, [data.routing, model, message, systemPrompt]);

  const requestBody = useMemo(() => {
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
    messages.push({ role: "user", content: message });
    const body: Record<string, unknown> = {
      model,
      messages,
      stream,
      temperature,
    };
    if (maxTokens.trim()) body.max_tokens = parseInt(maxTokens, 10);
    return body;
  }, [model, systemPrompt, message, stream, temperature, maxTokens]);

  const endpointDisplay = buildApiUrl("/v1/chat/completions").startsWith("http")
    ? buildApiUrl("/v1/chat/completions")
    : `${window.location.origin}/v1/chat/completions`;

  const curlSnippet = `curl ${endpointDisplay} \\\n  -H "Authorization: Bearer ${activeKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(requestBody, null, 2)}'`;

  const pythonSnippet = `from openai import OpenAI\n\nclient = OpenAI(\n    base_url="${endpointDisplay.replace(/\/chat\/completions$/, "")}",\n    api_key="${activeKey}",\n)\n\nresp = client.chat.completions.create(\n    model="${model}",\n    messages=${JSON.stringify(requestBody.messages)},\n    stream=${stream ? "True" : "False"},\n)`;

  async function runSingle() {
    if (!message.trim()) return;
    setSending(true);
    const t0 = performance.now();
    setResult({ prompt: message, reply: "" });

    try {
      const res = await fetch(buildApiUrl("/v1/chat/completions"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${activeKey}`,
        },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }));
        setResult({
          prompt: message,
          reply: "",
          error: `HTTP ${res.status}: ${err.detail || JSON.stringify(err)}`,
          raw: err,
          totalMs: Math.round(performance.now() - t0),
        });
        return;
      }

      if (stream && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let text = "";
        let ttft: number | null = null;
        let finalMeta: any = null;
        const events: unknown[] = [];

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";

          for (const frame of frames) {
            for (const line of frame.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              const raw = line.slice(6).trim();
              if (raw === "[DONE]") continue;
              const parsed = JSON.parse(raw);
              events.push(parsed);
              if (parsed.error) {
                setResult((prev) => ({
                  prompt: message,
                  reply: prev?.reply || text,
                  error: parsed.error.message || JSON.stringify(parsed.error),
                  raw: parsed,
                }));
              } else {
                const delta = parsed.choices?.[0]?.delta?.content || "";
                if (delta) {
                  if (ttft === null) ttft = Math.round(performance.now() - t0);
                  text += delta;
                  setResult({ prompt: message, reply: text, ttftMs: ttft });
                }
                if (parsed.choices?.[0]?.finish_reason === "stop") {
                  finalMeta = parsed;
                }
              }
            }
          }
        }

        const totalMs = Math.round(performance.now() - t0);
        setResult({
          prompt: message,
          reply: text || "(empty response)",
          modelUsed: finalMeta?.model,
          provider: finalMeta?.gateway_provider,
          routingReason: finalMeta?.gateway_routing_reason,
          fallback: finalMeta?.gateway_fallback,
          cacheHit: finalMeta?.gateway_cache_hit,
          ttftMs: ttft ?? totalMs,
          totalMs,
          tokens: finalMeta?.usage?.total_tokens,
          costUsd: finalMeta?.gateway_cost_usd,
          trace: finalMeta?.gateway_trace,
          raw: finalMeta || events,
        });
      } else {
        const d = await res.json();
        const totalMs = Math.round(performance.now() - t0);
        setResult({
          prompt: message,
          reply: d.choices?.[0]?.message?.content || "",
          modelUsed: d.model,
          provider: d.gateway_provider,
          routingReason: d.gateway_routing_reason,
          fallback: d.gateway_fallback,
          cacheHit: d.gateway_cache_hit,
          totalMs,
          tokens: d.usage?.total_tokens,
          costUsd: d.gateway_cost_usd,
          trace: d.gateway_trace,
          raw: d,
        });
      }
      await onRefresh();
    } catch (err) {
      setResult({
        prompt: message,
        reply: "",
        error: `Network error: ${String(err)}`,
      });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Configurator */}
      <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 lg:col-span-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Request Builder</h2>
          <span className="inline-flex items-center rounded-md border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-300">
            {smartPreview}
          </span>
        </div>

        <div className="space-y-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs text-zinc-400">
              Team Key
              <select
                value={selectedKey}
                onChange={(e) => setSelectedKey(e.target.value)}
                className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-2 font-mono text-xs text-white focus:border-amber-500/50 focus:outline-none"
              >
                {teamIds.map((t) => {
                  const k = sessionKeys[t] || `sk-${t}-demo`;
                  return (
                    <option key={t} value={k}>
                      {t} ({k.slice(0, 12)}...)
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="block text-xs text-zinc-400">
              Custom Bearer Key
              <input
                value={customKey}
                onChange={(e) => setCustomKey(e.target.value)}
                placeholder="Optional override sk-..."
                className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:border-amber-500/50 focus:outline-none"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs text-zinc-400">
              Model
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-2 font-mono text-xs text-white focus:border-amber-500/50 focus:outline-none"
              >
                <option value="auto">auto (smart router)</option>
                {data.models.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name} ({m.provider})
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs text-zinc-400">
              Streaming SSE
              <button
                type="button"
                onClick={() => setStream((s) => !s)}
                className={`mt-1 flex w-full items-center justify-between rounded-lg border px-3 py-2 font-mono text-xs transition ${
                  stream
                    ? "border-sky-500/40 bg-sky-500/10 text-sky-300"
                    : "border-white/[0.08] bg-[#151b26] text-zinc-400"
                }`}
              >
                <span>{stream ? "SSE Streaming" : "Buffered JSON"}</span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] uppercase">
                  {stream ? "ON" : "OFF"}
                </span>
              </button>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs text-zinc-400">
              Temperature: <span className="font-mono text-white">{temperature.toFixed(1)}</span>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(parseFloat(e.target.value))}
                className="mt-2.5 w-full accent-amber-500"
              />
            </label>
            <label className="block text-xs text-zinc-400">
              Max Tokens
              <input
                type="number"
                min={1}
                max={8192}
                value={maxTokens}
                onChange={(e) => setMaxTokens(e.target.value)}
                placeholder="Default"
                className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:outline-none"
              />
            </label>
          </div>

          <label className="block text-xs text-zinc-400">
            System Prompt (optional)
            <input
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="You are a concise backend engineer."
              className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-2 font-mono text-xs text-white placeholder-zinc-600 focus:outline-none"
            />
          </label>

          <label className="block text-xs text-zinc-400">
            Prompt
            <textarea
              rows={4}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#151b26] p-2.5 font-mono text-xs text-white focus:border-amber-500/50 focus:outline-none"
            />
          </label>

          <div className="pt-1">
            <button
              type="button"
              disabled={sending}
              onClick={runSingle}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-black transition hover:bg-amber-400 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5 shrink-0" />
              <span>{sending ? "Streaming..." : "Send Request"}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Chat Stream + Trace Waterfall */}
      <div className="flex flex-col rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 lg:col-span-7">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] pb-3">
          <div className="flex items-center gap-1 rounded-lg border border-white/[0.07] bg-[#151b26] p-0.5 text-xs">
            {(
              [
                ["chat", "Chat & Trace", MessageSquare],
                ["trace", "Waterfall", Layers],
                ["json", "Raw JSON", Code2],
                ["curl", "cURL", Terminal],
                ["python", "Python SDK", Code2],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                  activeTab === id ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          {result && (
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {result.provider && (
                <span
                  className={`rounded border px-2 py-0.5 ${
                    result.fallback
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  }`}
                >
                  {result.provider} / {result.modelUsed}
                </span>
              )}
              {result.cacheHit && (
                <span className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-sky-300">
                  <Database className="h-3 w-3 shrink-0" />
                  <span>cache hit</span>
                </span>
              )}
              {result.totalMs !== undefined && (
                <span className="rounded border border-white/10 bg-[#151b26] px-2 py-0.5 text-zinc-300">
                  {result.ttftMs != null ? `TTFT ${result.ttftMs}ms | ` : ""}
                  {result.totalMs}ms
                </span>
              )}
              {result.tokens != null && (
                <span className="rounded border border-white/10 bg-[#151b26] px-2 py-0.5 text-zinc-300">
                  {result.tokens} tok | {fmtMoney(result.costUsd)}
                </span>
              )}
            </div>
          )}
        </div>

        {activeTab === "chat" && (
          <div className="flex flex-1 flex-col justify-between gap-4">
            <div className="space-y-3">
              {!result ? (
                <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-white/[0.08] bg-[#0b0e14] p-4 text-center">
                  <p className="text-xs text-zinc-400">
                    Send a completion request to inspect live SSE tokens and per-stage trace timings.
                  </p>
                </div>
              ) : (
                <>
                  <div className="rounded-lg border border-white/[0.06] bg-[#151b26] p-3.5">
                    <div className="mb-1 font-mono text-[10.5px] uppercase text-zinc-500">User</div>
                    <div className="text-xs leading-relaxed text-zinc-200 whitespace-pre-wrap">
                      {result.prompt}
                    </div>
                  </div>

                  <div className="rounded-lg border border-white/[0.07] bg-[#0b0e14] p-3.5">
                    <div className="mb-1 font-mono text-[10.5px] uppercase text-amber-400">Assistant</div>
                    <div className="text-xs leading-relaxed text-zinc-100 whitespace-pre-wrap">
                      {result.error ? (
                        <span className="font-mono text-rose-400">{result.error}</span>
                      ) : (
                        <>
                          {result.reply}
                          {sending && (
                            <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse bg-amber-400 align-middle" />
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            {result?.trace && (
              <TraceWaterfall trace={result.trace} routingReason={result.routingReason} />
            )}
          </div>
        )}

        {activeTab === "trace" && (
          <TraceWaterfall trace={result?.trace} routingReason={result?.routingReason} />
        )}

        {activeTab === "json" && (
          <pre className="max-h-[420px] flex-1 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.07] bg-[#080a0f] p-3.5 font-mono text-xs text-zinc-300">
            {result?.raw ? JSON.stringify(result.raw, null, 2) : "No payload captured yet."}
          </pre>
        )}

        {(activeTab === "curl" || activeTab === "python") && (
          <div className="relative flex-1">
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(activeTab === "curl" ? curlSnippet : pythonSnippet);
                setCopiedSnippet(true);
                setTimeout(() => setCopiedSnippet(false), 1800);
                onToast("Copied snippet", "ok");
              }}
              className="absolute top-3 right-3 inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#151b26] px-2.5 py-1 text-[11px] text-zinc-300 hover:text-white"
            >
              {copiedSnippet ? <Check className="h-3 w-3 shrink-0" /> : <Copy className="h-3 w-3 shrink-0" />}
              <span>{copiedSnippet ? "Copied" : "Copy"}</span>
            </button>
            <pre className="h-full min-h-[260px] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.07] bg-[#080a0f] p-4 font-mono text-xs text-zinc-200">
              {activeTab === "curl" ? curlSnippet : pythonSnippet}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
