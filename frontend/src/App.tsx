import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Globe,
  KeyRound,
  Lock,
  LockOpen,
  Menu,
  Pause,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import type { AdminState, LatencyPoint } from "./types";
import {
  adminFetch,
  buildApiUrl,
  buildWsUrl,
  fmtDuration,
  getAdminKey,
  getGatewayUrl,
  setAdminKey,
  setGatewayUrl,
} from "./lib/api";
import { OverviewView } from "./components/OverviewView";
import { PlaygroundView } from "./components/PlaygroundView";
import { TeamsKeysView } from "./components/TeamsKeysView";
import { RoutingView } from "./components/RoutingView";

type ViewId = "overview" | "playground" | "teams" | "routing";

export function App() {
  const [view, setView] = useState<ViewId>("overview");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [state, setState] = useState<AdminState | null>(null);
  const [latencyHistory, setLatencyHistory] = useState<LatencyPoint[]>([]);
  const [connMode, setConnMode] = useState<"live" | "polling" | "reconnecting" | "paused" | "offline">(
    "reconnecting",
  );
  const [redisReady, setRedisReady] = useState<"ok" | "down" | "checking">("checking");
  const [paused, setPaused] = useState(false);
  const [sessionKeys, setSessionKeys] = useState<Record<string, string>>({
    "team-a": "sk-team-a-demo",
    "team-b": "sk-team-b-demo",
  });
  const [toasts, setToasts] = useState<Array<{ id: number; msg: string; kind: "ok" | "err" | "info" }>>([]);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [adminInput, setAdminInput] = useState(getAdminKey());
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [targetInput, setTargetInput] = useState(getGatewayUrl());

  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const toast = useCallback((msg: string, kind: "ok" | "err" | "info" = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }, []);

  const applyState = useCallback((next: AdminState) => {
    if (pausedRef.current) return;
    setState(next);
    const p95 = next.latency_ms.p95 ?? next.latency_ms.p90 ?? 0;
    const t = new Date().toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    setLatencyHistory((prev) => {
      const updated = [
        ...prev,
        {
          time: t,
          p50: next.latency_ms.p50 || 0,
          p90: next.latency_ms.p90 || 0,
          p95,
          p99: next.latency_ms.p99 || 0,
        },
      ];
      return updated.length > 60 ? updated.slice(-60) : updated;
    });
  }, []);

  const refreshOnce = useCallback(async () => {
    try {
      const res = await adminFetch("/admin/state");
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.includes("application/json")) applyState(await res.json());
    } catch {
      /* ignore */
    }
  }, [applyState]);

  const checkReady = useCallback(async () => {
    try {
      const res = await fetch(buildApiUrl("/readyz"));
      setRedisReady(res.ok ? "ok" : "down");
    } catch {
      setRedisReady("down");
    }
  }, []);

  useEffect(() => {
    checkReady();
    const readyTimer = setInterval(checkReady, 10000);
    return () => clearInterval(readyTimer);
  }, [checkReady]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let pollTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let unmounted = false;

    function startPolling() {
      if (pollTimer) return;
      pollTimer = window.setInterval(async () => {
        if (pausedRef.current) return;
        try {
          const res = await adminFetch("/admin/state");
          const ct = res.headers.get("content-type") || "";
          if (!res.ok || !ct.includes("application/json")) throw new Error("http");
          applyState(await res.json());
          setConnMode("polling");
        } catch {
          setConnMode("offline");
        }
      }, 2000);
    }

    function connect() {
      if (unmounted) return;
      const adminKey = getAdminKey();
      const qs = adminKey ? `?admin_key=${encodeURIComponent(adminKey)}` : "";
      try {
        ws = new WebSocket(buildWsUrl(`/ws/admin${qs}`));
      } catch {
        setConnMode("offline");
        startPolling();
        return;
      }

      ws.onopen = () => {
        if (!pausedRef.current) setConnMode("live");
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      };
      ws.onmessage = (ev) => applyState(JSON.parse(ev.data));
      ws.onclose = () => {
        if (unmounted) return;
        if (!pausedRef.current) setConnMode("reconnecting");
        startPolling();
        reconnectTimer = window.setTimeout(connect, 3000);
      };
      ws.onerror = () => ws?.close();
    }

    refreshOnce();
    connect();

    return () => {
      unmounted = true;
      ws?.close();
      if (pollTimer) clearInterval(pollTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [applyState, refreshOnce]);

  const navItems: Array<{ id: ViewId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: "overview", label: "Overview", icon: Activity },
    { id: "playground", label: "Playground & Trace", icon: Terminal },
    { id: "teams", label: "Teams & Keys", icon: KeyRound },
    { id: "routing", label: "Routing & Config", icon: SlidersHorizontal },
  ];

  const currentGateway = getGatewayUrl() || "Same origin";

  return (
    <div className="flex min-h-screen bg-[#080a0f] text-zinc-100">
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex h-screen w-60 shrink-0 flex-col justify-between overflow-y-auto border-r border-white/[0.07] bg-[#0b0e14] transition-transform lg:sticky lg:top-0 lg:translate-x-0 ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div>
          <div className="flex h-14 items-center justify-between border-b border-white/[0.07] px-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-amber-500 font-mono text-xs font-bold text-black">
                LG
              </div>
              <div>
                <div className="text-sm font-semibold tracking-tight text-white">LLM Gateway</div>
                <div className="font-mono text-[10px] text-zinc-500">Control Plane</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="rounded border border-white/10 p-1 text-zinc-400 hover:text-white lg:hidden"
              aria-label="Close sidebar"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <nav className="space-y-1 p-3">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setView(item.id);
                    setSidebarOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium transition ${
                    active
                      ? "bg-white/[0.08] text-white"
                      : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${active ? "text-amber-400" : "text-zinc-500"}`} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-2 border-t border-white/[0.07] p-3 text-[11px]">
          <button
            type="button"
            onClick={() => {
              setTargetInput(getGatewayUrl());
              setTargetModalOpen(true);
            }}
            className="w-full rounded-lg border border-white/[0.07] bg-[#10141c] px-2.5 py-2 text-left text-zinc-300 hover:border-white/15"
            title={currentGateway}
          >
            <div className="flex items-center gap-1.5 text-[10px] uppercase text-zinc-500">
              <Globe className="h-3 w-3 shrink-0 text-sky-400" />
              <span>Backend URL</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-zinc-200">{currentGateway}</div>
          </button>

          <div className="space-y-1.5 rounded-lg border border-white/[0.07] bg-[#10141c] p-2.5 font-mono text-[11px]">
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Redis</span>
              <span className={redisReady === "ok" ? "text-emerald-400" : "text-rose-400"}>
                {redisReady === "ok" ? "connected" : redisReady}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Stream</span>
              <span
                className={
                  connMode === "live"
                    ? "text-emerald-400"
                    : connMode === "offline"
                    ? "text-rose-400"
                    : "text-amber-400"
                }
              >
                {connMode}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">Uptime</span>
              <span className="tabular-nums text-zinc-300">
                {fmtDuration(state?.uptime_seconds || 0)}
              </span>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-white/[0.07] bg-[#080a0f]/90 px-4 backdrop-blur lg:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 p-1.5 text-xs text-zinc-300 lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1 className="text-sm font-semibold text-white">
              {navItems.find((n) => n.id === view)?.label}
            </h1>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={refreshOnce}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#10141c] px-2.5 py-1.5 text-xs text-zinc-300 hover:border-white/15 hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setPaused((p) => {
                  const next = !p;
                  setConnMode(next ? "paused" : "live");
                  return next;
                });
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#10141c] px-2.5 py-1.5 text-xs text-zinc-300 hover:border-white/15 hover:text-white"
            >
              {paused ? <Play className="h-3.5 w-3.5 shrink-0" /> : <Pause className="h-3.5 w-3.5 shrink-0" />}
              <span>{paused ? "Resume" : "Pause"}</span>
            </button>

            {state?.auth.admin_auth_required && (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                  getAdminKey()
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                }`}
              >
                {getAdminKey() ? (
                  <LockOpen className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Lock className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{getAdminKey() ? "Admin Unlocked" : "Unlock Admin"}</span>
              </button>
            )}
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1400px] flex-1 p-4 lg:p-6">
          {!state ? (
            <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-white/[0.07] bg-[#0e1219] text-center">
              <Activity className="mb-3 h-5 w-5 animate-pulse text-amber-400" />
              <p className="text-sm font-medium text-white">Connecting to LLM Gateway...</p>
              <p className="mt-1 font-mono text-xs text-zinc-500">
                Target: {getGatewayUrl() || window.location.origin}
              </p>
              <button
                type="button"
                onClick={() => setTargetModalOpen(true)}
                className="mt-4 rounded-lg border border-white/10 bg-[#151b26] px-3 py-1.5 text-xs text-zinc-300 hover:text-white"
              >
                Change Backend URL
              </button>
            </div>
          ) : (
            <>
              {view === "overview" && (
                <OverviewView
                  data={state}
                  latencyHistory={latencyHistory}
                  onRefresh={refreshOnce}
                  onToast={toast}
                  onRequireAuth={() => setAuthModalOpen(true)}
                />
              )}
              {view === "playground" && (
                <PlaygroundView
                  data={state}
                  sessionKeys={sessionKeys}
                  onRefresh={refreshOnce}
                  onToast={toast}
                />
              )}
              {view === "teams" && (
                <TeamsKeysView
                  data={state}
                  onRefresh={refreshOnce}
                  onNewSessionKey={(teamId, rawKey) =>
                    setSessionKeys((prev) => ({ ...prev, [teamId]: rawKey }))
                  }
                  onToast={toast}
                  onRequireAuth={() => setAuthModalOpen(true)}
                />
              )}
              {view === "routing" && <RoutingView />}
            </>
          )}
        </main>
      </div>

      {/* Admin Auth Modal */}
      {authModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setAuthModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-white/10 bg-[#0e1219] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-white">Admin Authentication</h3>
            <p className="mt-1 text-xs text-zinc-400">
              Enter your gateway ADMIN_API_KEY to authorize breaker trips, key management, and cache clears.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch(buildApiUrl("/admin/auth/check"), {
                  headers: adminInput.trim() ? { "X-Admin-Key": adminInput.trim() } : {},
                });
                if (res.ok) {
                  setAdminKey(adminInput);
                  setAuthModalOpen(false);
                  toast("Admin credentials verified", "ok");
                  refreshOnce();
                } else {
                  toast("Invalid admin key", "err");
                }
              }}
              className="mt-4 space-y-3"
            >
              <input
                type="password"
                value={adminInput}
                onChange={(e) => setAdminInput(e.target.value)}
                placeholder="ADMIN_API_KEY"
                className="w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-3 py-2 font-mono text-xs text-white focus:border-amber-500/50 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAdminKey("");
                    setAdminInput("");
                    setAuthModalOpen(false);
                    toast("Cleared admin key");
                  }}
                  className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-300"
                >
                  Clear
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-black hover:bg-amber-400"
                >
                  Verify and Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Backend URL Modal */}
      {targetModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setTargetModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-white/10 bg-[#0e1219] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-white">Backend URL</h3>
            <p className="mt-1 text-xs text-zinc-400">
              FastAPI backend server URL that this UI connects to (for example https://llm-gateway-96c4.onrender.com or http://localhost:8000). Leave blank when served on the same domain.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setGatewayUrl(targetInput);
                setTargetModalOpen(false);
                window.location.reload();
              }}
              className="mt-4 space-y-3"
            >
              <input
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                placeholder="https://llm-gateway-96c4.onrender.com"
                className="w-full rounded-lg border border-white/[0.08] bg-[#151b26] px-3 py-2 font-mono text-xs text-white focus:border-amber-500/50 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTargetModalOpen(false)}
                  className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-black hover:bg-amber-400"
                >
                  Apply and Reload
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Toasts */}
      <div className="fixed right-4 bottom-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`rounded-lg border bg-[#10141c] px-3.5 py-2 text-xs shadow-xl ${
              t.kind === "ok"
                ? "border-emerald-500/40 text-emerald-300"
                : t.kind === "err"
                ? "border-rose-500/40 text-rose-300"
                : "border-white/10 text-zinc-200"
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
export default App;
