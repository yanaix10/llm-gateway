import React, { useMemo, useState } from "react";
import {
  Activity,
  Coins,
  Database,
  Gauge,
  Layers,
  PowerOff,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ActivityEntry, AdminState, LatencyPoint } from "../types";
import { adminFetch, fmtMoney, fmtMs, fmtTime } from "../lib/api";
import { ProviderBadge } from "./ProviderIcon";
import { TraceWaterfall } from "./TraceWaterfall";

interface OverviewViewProps {
  data: AdminState;
  latencyHistory: LatencyPoint[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string, kind?: "ok" | "err" | "info") => void;
  onRequireAuth: () => void;
}

const STATUS_PILL: Record<string, string> = {
  ok: "bg-emerald-500/10 text-emerald-400 border-emerald-500/25",
  fallback: "bg-amber-500/10 text-amber-400 border-amber-500/25",
  cache_hit: "bg-sky-500/10 text-sky-400 border-sky-500/25",
  error: "bg-rose-500/10 text-rose-400 border-rose-500/25",
  rate_limited: "bg-rose-500/10 text-rose-400 border-rose-500/25",
  budget_exceeded: "bg-rose-500/10 text-rose-400 border-rose-500/25",
};

export function OverviewView({
  data,
  latencyHistory,
  onRefresh,
  onToast,
  onRequireAuth,
}: OverviewViewProps) {
  const [scaleMode, setScaleMode] = useState<"log" | "linear">("log");
  const [visibleSeries, setVisibleSeries] = useState({ p50: true, p95: true, p99: true });
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [teamFilter, setTeamFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedEntry, setSelectedEntry] = useState<ActivityEntry | null>(null);

  const reqs = data.totals.requests || 0;
  const hits = data.totals.cache_hits || 0;
  const hitRate = reqs > 0 ? Math.round((hits / reqs) * 100) : 0;
  const p95 = data.latency_ms.p95 ?? data.latency_ms.p90 ?? 0;

  const chartData = useMemo(
    () =>
      latencyHistory.map((pt) => ({
        time: pt.time,
        p50: scaleMode === "log" ? Math.max(0.5, pt.p50) : pt.p50,
        p95: scaleMode === "log" ? Math.max(0.5, pt.p95) : pt.p95,
        p99: scaleMode === "log" ? Math.max(0.5, pt.p99) : pt.p99,
        rawP50: pt.p50,
        rawP90: pt.p90,
        rawP95: pt.p95,
        rawP99: pt.p99,
      })),
    [latencyHistory, scaleMode],
  );

  const outcomeData = useMemo(() => {
    const bd = data.status_breakdown || {};
    const errCount = (bd.error || 0) + (bd.rate_limited || 0) + (bd.budget_exceeded || 0);
    return [
      { name: "Primary OK", value: bd.ok || 0, color: "#10b981" },
      { name: "Failover", value: bd.fallback || 0, color: "#f59e0b" },
      { name: "Cache Hit", value: bd.cache_hit || 0, color: "#38bdf8" },
      { name: "Rejected / Err", value: errCount, color: "#f43f5e" },
    ];
  }, [data.status_breakdown]);

  const outcomeTotal = outcomeData.reduce((acc, d) => acc + d.value, 0);

  const modelProviderMap = useMemo(() => {
    const m = new Map<string, string>();
    data.models.forEach((item) => m.set(item.name, item.provider));
    return m;
  }, [data.models]);

  const filteredActivity = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data.recent_activity || []).filter((e) => {
      if (teamFilter && e.team !== teamFilter) return false;
      if (statusFilter && e.status !== statusFilter) return false;
      if (q) {
        const hay = `${e.request_id || ""} ${e.model_used || ""} ${e.requested_model} ${e.provider || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data.recent_activity, search, teamFilter, statusFilter]);

  async function toggleBreaker(provider: string, currentState: string) {
    setBusyProvider(provider);
    const action = currentState === "open" ? "recover" : "fail";
    try {
      const res = await adminFetch(`/admin/simulate/${provider}/${action}`, { method: "POST" });
      if (res.status === 401) {
        onToast("Admin authentication required", "err");
        onRequireAuth();
        return;
      }
      if (res.ok) {
        onToast(
          action === "fail" ? `${provider} circuit forced open` : `${provider} circuit reset`,
          action === "fail" ? "info" : "ok",
        );
        await onRefresh();
      }
    } finally {
      setBusyProvider(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Row 1: 4 KPI Cards */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400">Requests Routed</span>
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.06] bg-[#151b26] text-zinc-400">
              <Activity className="h-3.5 w-3.5" />
            </div>
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight tabular-nums text-white">
            {reqs}
          </div>
          <div className="mt-2 flex items-center gap-2.5 text-[11.5px] text-zinc-400 tabular-nums">
            <span className="text-sky-400">{data.totals.streamed || 0} streamed</span>
            <span className="text-zinc-600">|</span>
            <span className={data.totals.errors > 0 ? "text-rose-400" : "text-zinc-500"}>
              {data.totals.errors || 0} errors / 429s
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400">Cache Efficiency</span>
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-sky-500/20 bg-sky-500/10 text-sky-400">
              <Database className="h-3.5 w-3.5" />
            </div>
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight tabular-nums text-white">
            {hitRate}%
          </div>
          <div className="mt-2 flex items-center gap-2.5 text-[11.5px] text-zinc-400 tabular-nums">
            <span>{hits} hits</span>
            <span className="text-zinc-600">|</span>
            <span className="text-emerald-400">{fmtMoney(data.totals.total_cost_saved_usd)} saved</span>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400">Median Latency (p50)</span>
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-emerald-500/20 bg-emerald-500/10 text-emerald-400">
              <Gauge className="h-3.5 w-3.5" />
            </div>
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight tabular-nums text-white">
            {fmtMs(data.latency_ms.p50)}
          </div>
          <div className="mt-2 flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
            <span className="rounded bg-white/[0.04] px-1.5 py-0.5 text-amber-300">
              p95 {fmtMs(p95)}
            </span>
            <span className="rounded bg-white/[0.04] px-1.5 py-0.5 text-rose-300">
              p99 {fmtMs(data.latency_ms.p99)}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400">Spend and Failovers</span>
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-amber-500/20 bg-amber-500/10 text-amber-400">
              <Coins className="h-3.5 w-3.5" />
            </div>
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tracking-tight tabular-nums text-white">
            {fmtMoney(data.totals.total_cost_usd)}
          </div>
          <div className="mt-2 flex items-center gap-2.5 text-[11.5px] text-zinc-400 tabular-nums">
            <span className={data.totals.fallbacks > 0 ? "text-amber-400" : "text-zinc-500"}>
              {data.totals.fallbacks || 0} fallbacks triggered
            </span>
          </div>
        </div>
      </section>

      {/* Row 2: Interactive Recharts Visuals */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 lg:col-span-8">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">Latency Percentiles</h2>
              <p className="text-xs text-zinc-500">Rolling request latency across cloud and local backends</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center rounded-lg border border-white/[0.08] bg-[#151b26] p-0.5 text-[11px]">
                {(["p50", "p95", "p99"] as const).map((k) => {
                  const active = visibleSeries[k];
                  const textColor =
                    k === "p50" ? "text-emerald-400" : k === "p95" ? "text-amber-400" : "text-rose-400";
                  return (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setVisibleSeries((s) => ({ ...s, [k]: !s[k] }))}
                      className={`rounded-md px-2.5 py-1 font-mono transition ${
                        active ? `bg-white/[0.08] ${textColor}` : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {k}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center rounded-lg border border-white/[0.08] bg-[#151b26] p-0.5 text-[11px] font-medium">
                <button
                  type="button"
                  onClick={() => setScaleMode("log")}
                  className={`rounded-md px-2.5 py-1 transition ${
                    scaleMode === "log" ? "bg-amber-500/20 text-amber-300" : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Log
                </button>
                <button
                  type="button"
                  onClick={() => setScaleMode("linear")}
                  className={`rounded-md px-2.5 py-1 transition ${
                    scaleMode === "linear" ? "bg-amber-500/20 text-amber-300" : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Linear
                </button>
              </div>
            </div>
          </div>

          <div className="h-[240px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 32, left: -4, bottom: 0 }}>
                <defs>
                  <linearGradient id="gradP50" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="gradP95" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.25} />
                    <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="gradP99" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#f43f5e" stopOpacity={0.22} />
                    <stop offset="95%" stopColor="#f43f5e" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="time"
                  tick={{ fill: "#71717a", fontSize: 11, fontFamily: "JetBrains Mono" }}
                  axisLine={{ stroke: "rgba(255,255,255,0.08)" }}
                  tickLine={false}
                  minTickGap={28}
                />
                <YAxis
                  scale={scaleMode === "log" ? "log" : "linear"}
                  domain={scaleMode === "log" ? [0.5, "auto"] : [0, "auto"]}
                  allowDataOverflow
                  tick={{ fill: "#71717a", fontSize: 11, fontFamily: "JetBrains Mono" }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v) =>
                    v >= 1000
                      ? `${(v / 1000).toFixed(1)}s`
                      : v < 10
                      ? `${Number(v).toFixed(1)}ms`
                      : `${Math.round(v)}ms`
                  }
                />
                <Tooltip
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="rounded-lg border border-white/10 bg-[#0b0e14]/95 px-3 py-2 text-xs shadow-xl">
                        <div className="mb-1.5 font-mono text-[11px] text-zinc-400">{label}</div>
                        <div className="space-y-1 font-mono tabular-nums">
                          <div className="flex items-center justify-between gap-4">
                            <span className="text-emerald-400">p50</span>
                            <span className="text-white">{fmtMs(row.rawP50)}</span>
                          </div>
                          <div className="flex items-center justify-between gap-4">
                            <span className="text-amber-400">p95</span>
                            <span className="text-white">{fmtMs(row.rawP95)}</span>
                          </div>
                          <div className="flex items-center justify-between gap-4">
                            <span className="text-rose-400">p99</span>
                            <span className="text-white">{fmtMs(row.rawP99)}</span>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                />
                {visibleSeries.p99 && (
                  <Area
                    type="monotone"
                    dataKey="p99"
                    stroke="#f43f5e"
                    strokeWidth={1.8}
                    fill="url(#gradP99)"
                    isAnimationActive={false}
                  />
                )}
                {visibleSeries.p95 && (
                  <Area
                    type="monotone"
                    dataKey="p95"
                    stroke="#f59e0b"
                    strokeWidth={1.8}
                    fill="url(#gradP95)"
                    isAnimationActive={false}
                  />
                )}
                {visibleSeries.p50 && (
                  <Area
                    type="monotone"
                    dataKey="p50"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#gradP50)"
                    isAnimationActive={false}
                  />
                )}
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 lg:col-span-4">
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-white">Outcomes and Provider Mix</h2>
            <p className="text-xs text-zinc-500">Live distribution across backends</p>
          </div>

          <div className="relative h-[160px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={outcomeTotal > 0 ? outcomeData : [{ name: "No traffic", value: 1, color: "#1f2633" }]}
                  dataKey="value"
                  innerRadius={48}
                  outerRadius={66}
                  paddingAngle={outcomeTotal > 0 ? 3 : 0}
                  stroke="none"
                  isAnimationActive={false}
                >
                  {(outcomeTotal > 0
                    ? outcomeData
                    : [{ name: "No traffic", value: 1, color: "#1f2633" }]
                  ).map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip
                  content={({ active, payload }) => {
                    if (!active || !payload?.length || outcomeTotal === 0) return null;
                    const item = payload[0];
                    return (
                      <div className="rounded-md border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-white shadow-lg">
                        {item.name}: {item.value}
                      </div>
                    );
                  }}
                />
              </PieChart>
            </ResponsiveContainer>
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <span className="font-mono text-xl font-semibold tabular-nums text-white">{outcomeTotal}</span>
              <span className="text-[10.5px] uppercase tracking-wider text-zinc-500">reqs</span>
            </div>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
            {outcomeData.map((o) => (
              <div
                key={o.name}
                className="flex items-center justify-between rounded-lg border border-white/[0.05] bg-[#151b26] px-2.5 py-1.5"
              >
                <span className="inline-flex items-center gap-1.5 text-zinc-400">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: o.color }} />
                  {o.name}
                </span>
                <span className="font-mono font-medium tabular-nums text-white">{o.value}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Row 3: Circuit Breakers & Fallback Chain */}
      <section className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white">Circuit Breakers and Failover Chain</h2>
            <p className="text-xs text-zinc-500">
              Ordered fallback chain routes around tripped providers automatically.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.07] bg-[#0b0e14] px-3 py-1.5 font-mono text-xs">
            {data.routing.fallback_chain.map((modelName, idx) => {
              const prov = modelProviderMap.get(modelName) || "?";
              const st = data.breakers[prov] || "closed";
              return (
                <React.Fragment key={modelName}>
                  <span
                    className={`rounded px-2 py-0.5 ${
                      st === "open"
                        ? "bg-rose-500/10 text-rose-400 line-through"
                        : st === "half_open"
                        ? "bg-amber-500/10 text-amber-300"
                        : "bg-emerald-500/10 text-emerald-300"
                    }`}
                  >
                    {modelName}
                  </span>
                  {idx < data.routing.fallback_chain.length - 1 && (
                    <span className="text-zinc-600">-&gt;</span>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {Object.keys(data.breakers).map((provider) => {
            const stateName = data.breakers[provider];
            const d = data.breaker_details[provider];
            const stats = data.provider_stats[provider];
            const isOpen = stateName === "open";
            const isHalf = stateName === "half_open";
            const failPct = d ? Math.min(100, (d.failures / d.failure_threshold) * 100) : 0;

            return (
              <div
                key={provider}
                className={`flex flex-col justify-between rounded-xl border bg-[#151b26] p-4 transition ${
                  isOpen
                    ? "border-rose-500/40"
                    : isHalf
                    ? "border-amber-500/40"
                    : "border-white/[0.08]"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <ProviderBadge provider={provider} />
                    <span
                      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${
                        isOpen
                          ? "border-rose-500/30 bg-rose-500/10 text-rose-400"
                          : isHalf
                          ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                          : "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                      }`}
                    >
                      {isOpen ? "Tripped" : isHalf ? "Probing" : "Healthy"}
                    </span>
                  </div>

                  <div className="mt-4 grid grid-cols-3 gap-2 rounded-lg border border-white/[0.05] bg-[#0e1219] p-2.5 text-center font-mono">
                    <div>
                      <div className="text-[10px] uppercase text-zinc-500">Calls</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-white">
                        {stats?.calls ?? 0}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-zinc-500">Errors</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-zinc-200">
                        {stats?.errors ?? 0}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-zinc-500">Avg</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-zinc-200">
                        {stats?.avg_latency_ms ? `${Math.round(stats.avg_latency_ms)}ms` : "-"}
                      </div>
                    </div>
                  </div>

                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between font-mono text-[11px] text-zinc-400">
                      <span>
                        Failures: {d?.failures ?? 0}/{d?.failure_threshold ?? 5}
                      </span>
                      <span>
                        {isOpen && d?.cooldown_remaining_seconds
                          ? `Cooldown ${d.cooldown_remaining_seconds}s`
                          : `Trips: ${d?.total_trips ?? 0}`}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className={`h-full transition-all ${
                          isOpen ? "bg-rose-500" : isHalf ? "bg-amber-500" : "bg-amber-400"
                        }`}
                        style={{ width: `${failPct}%` }}
                      />
                    </div>
                  </div>

                  {d?.last_error && (
                    <div className="mt-2.5 rounded-md border border-rose-500/20 bg-rose-500/5 px-2.5 py-1.5 font-mono text-[11px] text-rose-300 break-words">
                      {d.last_error}
                    </div>
                  )}
                </div>

                <div className="mt-4 border-t border-white/[0.06] pt-3">
                  <button
                    type="button"
                    disabled={busyProvider === provider}
                    onClick={() => toggleBreaker(provider, stateName)}
                    className={`inline-flex w-full items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                      isOpen
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                        : "border-white/10 bg-white/[0.04] text-zinc-200 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                    }`}
                  >
                    {isOpen ? (
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <PowerOff className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{isOpen ? "Reset circuit breaker" : "Trip circuit breaker"}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Row 4: Team Quotas + Live Request Stream */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 xl:col-span-4">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Team Quotas</h2>
            <span className="font-mono text-[11px] text-zinc-500">Redis shared</span>
          </div>

          <div className="space-y-3">
            {Object.entries(data.teams).map(([teamId, t]) => {
              const budgetPct = t.cap_usd > 0 ? Math.min(100, (t.spent_usd / t.cap_usd) * 100) : 0;
              const tokPct =
                t.tokens_capacity > 0 ? Math.min(100, (t.tokens_available / t.tokens_capacity) * 100) : 100;
              return (
                <div
                  key={teamId}
                  className="rounded-lg border border-white/[0.06] bg-[#151b26] p-3.5"
                >
                  <div className="flex items-center justify-between font-mono text-xs">
                    <span className="font-semibold text-white">{teamId}</span>
                    <span className="tabular-nums text-zinc-400">
                      {fmtMoney(t.spent_usd)} / {fmtMoney(t.cap_usd)}
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                    <div
                      className={`h-full ${
                        budgetPct >= 90 ? "bg-rose-500" : budgetPct >= 60 ? "bg-amber-500" : "bg-emerald-500"
                      }`}
                      style={{ width: `${budgetPct}%` }}
                    />
                  </div>
                  <div className="mt-3 flex items-center justify-between font-mono text-[11px] text-zinc-400">
                    <span>
                      Burst: {t.tokens_available}/{t.tokens_capacity} tok
                    </span>
                    <span>{t.rpm_limit} rpm</span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                    <div className="h-full bg-sky-400" style={{ width: `${tokPct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="min-w-0 rounded-xl border border-white/[0.07] bg-[#0e1219] p-5 xl:col-span-8">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">Live Request Stream</h2>
              <p className="text-xs text-zinc-500">Click any row to inspect its stage trace waterfall</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter model or request ID..."
                  className="w-48 rounded-lg border border-white/[0.08] bg-[#151b26] py-1.5 pr-2.5 pl-8 font-mono text-xs text-white placeholder-zinc-500 focus:border-amber-500/50 focus:outline-none"
                />
              </div>

              <select
                value={teamFilter}
                onChange={(e) => setTeamFilter(e.target.value)}
                className="rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:outline-none"
              >
                <option value="">All teams</option>
                {Object.keys(data.teams).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-lg border border-white/[0.08] bg-[#151b26] px-2.5 py-1.5 font-mono text-xs text-zinc-200 focus:outline-none"
              >
                <option value="">All statuses</option>
                <option value="ok">ok</option>
                <option value="fallback">fallback</option>
                <option value="cache_hit">cache hit</option>
                <option value="error">error</option>
                <option value="rate_limited">rate limited</option>
                <option value="budget_exceeded">budget exceeded</option>
              </select>
            </div>
          </div>

          <div className="max-h-[340px] overflow-auto rounded-lg border border-white/[0.06]">
            <table className="w-full border-collapse text-left font-mono text-xs">
              <thead className="sticky top-0 z-10 bg-[#151b26] text-[11px] uppercase text-zinc-400">
                <tr>
                  <th className="px-3 py-2.5 font-medium">Time</th>
                  <th className="px-3 py-2.5 font-medium">Team</th>
                  <th className="px-3 py-2.5 font-medium">Model</th>
                  <th className="px-3 py-2.5 font-medium">Provider</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 text-right font-medium">Tokens</th>
                  <th className="px-3 py-2.5 text-right font-medium">Latency</th>
                  <th className="px-3 py-2.5 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05] tabular-nums">
                {filteredActivity.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-3 py-8 text-center text-zinc-500">
                      No matching requests yet. Send a request from Playground.
                    </td>
                  </tr>
                ) : (
                  filteredActivity.map((e, idx) => (
                    <tr
                      key={`${e.request_id || e.ts}-${idx}`}
                      onClick={() => setSelectedEntry(e)}
                      className="cursor-pointer transition hover:bg-white/[0.03]"
                    >
                      <td className="whitespace-nowrap px-3 py-2 text-zinc-400">{fmtTime(e.ts)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-zinc-200">{e.team}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-white">
                        <span>{e.model_used || e.requested_model}</span>
                        {e.streamed && (
                          <span className="ml-1.5 rounded bg-sky-500/15 px-1 py-0.5 text-[10px] text-sky-300">
                            SSE
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-zinc-300">{e.provider || "-"}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <span
                          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10.5px] ${
                            STATUS_PILL[e.status] || "border-zinc-700 text-zinc-300"
                          }`}
                        >
                          {e.status.replace("_", " ")}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-zinc-400">
                        {e.prompt_tokens != null || e.completion_tokens != null
                          ? `${e.prompt_tokens || 0}/${e.completion_tokens || 0}`
                          : "-"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-zinc-200">
                        {fmtMs(e.latency_ms)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-zinc-300">
                        {fmtMoney(e.cost_usd)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Slide-Over Trace Drawer */}
      {selectedEntry && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/60"
          onClick={() => setSelectedEntry(null)}
        >
          <div
            className="h-full w-full max-w-xl overflow-y-auto border-l border-white/10 bg-[#0e1219] p-6 shadow-2xl"
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 shrink-0 text-amber-400" />
                  <h3 className="text-base font-semibold text-white">Request Trace Inspector</h3>
                </div>
                <p className="mt-1 font-mono text-xs text-zinc-400">
                  {selectedEntry.request_id || "no-request-id"} | {fmtTime(selectedEntry.ts)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEntry(null)}
                className="shrink-0 rounded-lg border border-white/10 p-1.5 text-zinc-400 hover:text-white"
                aria-label="Close inspector"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 font-mono text-xs sm:grid-cols-3">
              <div className="min-w-0 rounded-lg border border-white/[0.06] bg-[#151b26] p-3">
                <div className="text-[10.5px] text-zinc-500">TEAM</div>
                <div className="mt-1 truncate text-white">{selectedEntry.team}</div>
              </div>
              <div className="min-w-0 rounded-lg border border-white/[0.06] bg-[#151b26] p-3">
                <div className="text-[10.5px] text-zinc-500">MODEL</div>
                <div className="mt-1 truncate text-white">
                  {selectedEntry.model_used || selectedEntry.requested_model}
                </div>
              </div>
              <div className="min-w-0 rounded-lg border border-white/[0.06] bg-[#151b26] p-3">
                <div className="text-[10.5px] text-zinc-500">ROUTE</div>
                <div className="mt-1 break-all text-sky-300">{selectedEntry.routing_reason || "-"}</div>
              </div>
            </div>

            <div className="mt-4">
              <TraceWaterfall trace={selectedEntry.trace} routingReason={selectedEntry.routing_reason} />
            </div>

            {selectedEntry.error && (
              <div className="mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 font-mono text-xs text-rose-300 break-words">
                {selectedEntry.error}
              </div>
            )}

            <div className="mt-4">
              <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-zinc-400">
                <span>RAW METADATA (ZERO PROMPTS OR SECRETS)</span>
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  <span>Redacted</span>
                </span>
              </div>
              <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.07] bg-[#080a0f] p-3 font-mono text-[11.5px] text-zinc-300">
                {JSON.stringify(selectedEntry, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
