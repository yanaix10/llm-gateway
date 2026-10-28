import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  ShieldCheck,
  SkipForward,
} from "lucide-react";
import type { RequestTrace } from "../types";

interface SpanRow {
  id: string;
  label: string;
  sub: string;
  startMs: number;
  durationMs: number;
  tone: "emerald" | "sky" | "violet" | "amber" | "rose" | "zinc";
  icon: React.ReactNode;
}

const TONE_CLASSES: Record<SpanRow["tone"], string> = {
  emerald: "bg-emerald-500/80 border-emerald-400/50",
  sky: "bg-sky-500/80 border-sky-400/50",
  violet: "bg-violet-500/80 border-violet-400/50",
  amber: "bg-amber-500/85 border-amber-400/50",
  rose: "bg-rose-500/85 border-rose-400/50",
  zinc: "bg-zinc-600/80 border-zinc-500/50",
};

export function TraceWaterfall({
  trace,
  routingReason,
}: {
  trace: RequestTrace | null | undefined;
  routingReason?: string | null;
}) {
  if (!trace) {
    return (
      <div className="rounded-lg border border-white/[0.07] bg-[#0b0e14] p-4 text-xs text-zinc-500">
        No stage trace recorded for this request.
      </div>
    );
  }

  const rows: SpanRow[] = [];
  let cursor = 0;

  const push = (
    id: string,
    label: string,
    sub: string,
    dur: number | undefined,
    tone: SpanRow["tone"],
    icon: React.ReactNode,
  ) => {
    const d = Math.max(0, Number(dur || 0));
    rows.push({ id, label, sub, startMs: cursor, durationMs: d, tone, icon });
    cursor += d;
  };

  push(
    "auth",
    "Auth (SHA-256)",
    "Redis key lookup",
    trace.auth_ms,
    "violet",
    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-violet-400" />,
  );
  push(
    "budget",
    "Budget Check",
    "Window cap read",
    trace.budget_ms,
    "violet",
    <Database className="h-3.5 w-3.5 shrink-0 text-violet-400" />,
  );
  push(
    "rl",
    "Rate Limiter",
    "Lua token bucket",
    trace.ratelimit_ms,
    "violet",
    <Clock className="h-3.5 w-3.5 shrink-0 text-violet-400" />,
  );
  push(
    "route",
    "Smart Router",
    routingReason || "explicit",
    trace.routing_ms,
    "sky",
    <Cpu className="h-3.5 w-3.5 shrink-0 text-sky-400" />,
  );

  if (trace.cache_status && trace.cache_status !== "disabled") {
    push(
      "cache",
      `Cache (${trace.cache_status.toUpperCase()})`,
      trace.cache_status === "hit" ? "Served from Redis" : "Proceed to upstream",
      trace.cache_ms,
      trace.cache_status === "hit" ? "sky" : "zinc",
      <Database
        className={`h-3.5 w-3.5 shrink-0 ${
          trace.cache_status === "hit" ? "text-sky-400" : "text-zinc-500"
        }`}
      />,
    );
  }

  (trace.attempts || []).forEach((att, idx) => {
    if (att.status === "skipped_open") {
      rows.push({
        id: `att-${idx}`,
        label: `${att.provider} (${att.model})`,
        sub: "Circuit open - skipped",
        startMs: cursor,
        durationMs: 0,
        tone: "amber",
        icon: <SkipForward className="h-3.5 w-3.5 shrink-0 text-amber-400" />,
      });
    } else if (att.status === "error") {
      push(
        `att-${idx}`,
        `${att.provider} (${att.model})`,
        att.error || "Upstream failed",
        att.latency_ms,
        "rose",
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />,
      );
    } else {
      push(
        `att-${idx}`,
        `${att.provider} (${att.model})`,
        "Upstream completion",
        att.latency_ms,
        "emerald",
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />,
      );
    }
  });

  const totalMs = Math.max(trace.total_ms || cursor || 1, 0.1);

  return (
    <div className="rounded-lg border border-white/[0.07] bg-[#0b0e14] p-3.5">
      <div className="mb-3 flex items-center justify-between text-[11px] font-medium text-zinc-400">
        <span>EXECUTION TRACE WATERFALL</span>
        <span className="font-mono tabular-nums text-zinc-300">Total {totalMs.toFixed(1)} ms</span>
      </div>

      <div className="space-y-2.5">
        {rows.map((row) => {
          const leftPct = Math.min(96, (row.startMs / totalMs) * 100);
          const widthPct =
            row.durationMs === 0
              ? 1.5
              : Math.max(2, Math.min(100 - leftPct, (row.durationMs / totalMs) * 100));
          return (
            <div key={row.id} className="grid grid-cols-[175px_1fr_64px] items-center gap-3 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                {row.icon}
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-200">{row.label}</div>
                  <div className="truncate text-[10.5px] text-zinc-500" title={row.sub}>
                    {row.sub}
                  </div>
                </div>
              </div>

              <div className="relative h-5 rounded bg-white/[0.03] ring-1 ring-inset ring-white/[0.05]">
                <div
                  className={`absolute top-1 bottom-1 rounded-sm border ${TONE_CLASSES[row.tone]}`}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                />
              </div>

              <div className="text-right font-mono text-[11px] tabular-nums text-zinc-300">
                {row.durationMs < 1 && row.durationMs > 0
                  ? `${row.durationMs.toFixed(2)}ms`
                  : `${row.durationMs.toFixed(1)}ms`}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
