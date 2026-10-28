import React, { useEffect, useState } from "react";
import { Ban, Check, Copy, Database, KeyRound, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { AdminState, ApiKeyRecord } from "../types";
import { adminFetch, fmtMoney, fmtTime } from "../lib/api";

interface TeamsKeysViewProps {
  data: AdminState;
  onRefresh: () => Promise<void>;
  onNewSessionKey: (teamId: string, rawKey: string) => void;
  onToast: (msg: string, kind?: "ok" | "err" | "info") => void;
  onRequireAuth: () => void;
}

export function TeamsKeysView({
  data,
  onRefresh,
  onNewSessionKey,
  onToast,
  onRequireAuth,
}: TeamsKeysViewProps) {
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const teamIds = Object.keys(data.teams || {});
  const [newTeam, setNewTeam] = useState(teamIds[0] || "team-a");
  const [newName, setNewName] = useState("");
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  async function loadKeys() {
    const res = await adminFetch("/admin/keys");
    if (res.ok) {
      const json = await res.json();
      setKeys(json.keys || []);
    }
  }

  useEffect(() => {
    loadKeys();
  }, []);

  async function createKey(ev: React.FormEvent) {
    ev.preventDefault();
    const res = await adminFetch("/admin/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ team_id: newTeam, name: newName.trim() || "API Key" }),
    });
    if (res.status === 401) {
      onRequireAuth();
      return;
    }
    if (res.ok) {
      const json = await res.json();
      setIssuedSecret(json.api_key);
      setNewName("");
      onNewSessionKey(newTeam, json.api_key);
      onToast(`Issued API key for ${newTeam}`, "ok");
      await loadKeys();
    }
  }

  async function toggleRevoke(k: ApiKeyRecord) {
    const action = k.revoked ? "restore" : "revoke";
    const res = await adminFetch(`/admin/keys/${k.key_id}/${action}`, { method: "POST" });
    if (res.status === 401) {
      onRequireAuth();
      return;
    }
    if (res.ok) {
      onToast(`Key ${action}d`, "ok");
      await loadKeys();
    }
  }

  async function resetBudget(teamId: string) {
    const res = await adminFetch(`/admin/teams/${teamId}/budget/reset`, { method: "POST" });
    if (res.status === 401) {
      onRequireAuth();
      return;
    }
    if (res.ok) {
      onToast(`Reset spend counter for ${teamId}`, "ok");
      await onRefresh();
    }
  }

  async function clearCache() {
    const res = await adminFetch("/admin/cache/clear", { method: "POST" });
    if (res.status === 401) {
      onRequireAuth();
      return;
    }
    if (res.ok) {
      const d = await res.json();
      onToast(`Cleared ${d.cleared} cached entries`, "ok");
      await onRefresh();
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Team Budgets and Token Buckets</h2>
            <span className="font-mono text-[11px] text-zinc-500">Redis shared state</span>
          </div>

          <div className="space-y-3">
            {Object.entries(data.teams).map(([teamId, t]) => {
              const pct = t.cap_usd > 0 ? Math.min(100, (t.spent_usd / t.cap_usd) * 100) : 0;
              const tokPct =
                t.tokens_capacity > 0 ? Math.min(100, (t.tokens_available / t.tokens_capacity) * 100) : 100;
              return (
                <div key={teamId} className="rounded-lg border border-white/[0.07] bg-[#151b26] p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-sm font-semibold text-white">{teamId}</span>
                    <button
                      type="button"
                      onClick={() => resetBudget(teamId)}
                      className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] text-zinc-300 hover:text-white"
                    >
                      <RotateCcw className="h-3 w-3 shrink-0" />
                      <span>Reset spend</span>
                    </button>
                  </div>

                  <div className="mt-3 flex justify-between font-mono text-xs text-zinc-400">
                    <span>Spend cap ({t.budget_window})</span>
                    <span className="tabular-nums text-white">
                      {fmtMoney(t.spent_usd)} / {fmtMoney(t.cap_usd)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                    <div
                      className={`h-full ${pct >= 90 ? "bg-rose-500" : pct >= 60 ? "bg-amber-500" : "bg-emerald-500"}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>

                  <div className="mt-3 flex justify-between font-mono text-xs text-zinc-400">
                    <span>Burst tokens ({t.rpm_limit} rpm)</span>
                    <span className="tabular-nums text-sky-300">
                      {t.tokens_available} / {t.tokens_capacity}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                    <div className="h-full bg-sky-400" style={{ width: `${tokPct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 shrink-0 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">Exact-Match Response Cache</h2>
            </div>
            <button
              type="button"
              onClick={clearCache}
              className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              <span>Flush Cache</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 font-mono sm:grid-cols-3">
            {[
              ["Status", data.cache_stats.enabled ? "Enabled" : "Disabled"],
              ["Cached Entries", String(data.cache_stats.entries)],
              ["Hit Rate", `${data.cache_stats.hit_rate_pct}%`],
              ["Hits / Misses", `${data.cache_stats.hits} / ${data.cache_stats.misses}`],
              ["Est. Saved", fmtMoney(data.cache_stats.saved_usd)],
              ["Entry TTL", `${data.cache_stats.ttl_seconds}s`],
            ].map(([label, val]) => (
              <div key={label} className="rounded-lg border border-white/[0.06] bg-[#151b26] p-3">
                <div className="text-[10.5px] uppercase text-zinc-500">{label}</div>
                <div className="mt-1 text-sm font-semibold tabular-nums text-white">{val}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* API Keys */}
      <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
        <div className="mb-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 shrink-0 text-amber-400" />
            <h2 className="text-sm font-semibold text-white">Hashed API Key Registry</h2>
          </div>
          <p className="mt-1 text-xs text-zinc-500">
            SHA-256 hashes stored in Redis. Secrets are displayed once upon creation.
          </p>
        </div>

        <form onSubmit={createKey} className="mb-4 flex flex-wrap gap-2">
          <select
            value={newTeam}
            onChange={(e) => setNewTeam(e.target.value)}
            className="rounded-lg border border-white/[0.08] bg-[#151b26] px-3 py-2 font-mono text-xs text-white focus:outline-none"
          >
            {teamIds.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Key label (e.g. prod-worker)"
            maxLength={64}
            required
            className="min-w-[200px] flex-1 rounded-lg border border-white/[0.08] bg-[#151b26] px-3 py-2 font-mono text-xs text-white placeholder-zinc-500 focus:border-amber-500/50 focus:outline-none"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-black hover:bg-amber-400"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>Issue Key</span>
          </button>
        </form>

        {issuedSecret && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
            <div>
              <span className="font-semibold text-emerald-300">Copy API key now (shown once): </span>
              <code className="ml-1 font-mono text-emerald-200 select-all">{issuedSecret}</code>
            </div>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(issuedSecret);
                setCopiedKey(true);
                setTimeout(() => setCopiedKey(false), 1800);
                onToast("Copied key to clipboard", "ok");
              }}
              className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/20 px-2.5 py-1 text-emerald-200 hover:bg-emerald-500/30"
            >
              {copiedKey ? <Check className="h-3 w-3 shrink-0" /> : <Copy className="h-3 w-3 shrink-0" />}
              <span>{copiedKey ? "Copied" : "Copy"}</span>
            </button>
          </div>
        )}

        <div className="overflow-auto rounded-lg border border-white/[0.06]">
          <table className="w-full border-collapse text-left font-mono text-xs">
            <thead className="bg-[#151b26] text-[11px] uppercase text-zinc-400">
              <tr>
                <th className="px-3 py-2.5 font-medium">Name</th>
                <th className="px-3 py-2.5 font-medium">Team</th>
                <th className="px-3 py-2.5 font-medium">Prefix</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">Created</th>
                <th className="px-3 py-2.5 font-medium">Last Used</th>
                <th className="px-3 py-2.5 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05] tabular-nums">
              {keys.map((k) => (
                <tr key={k.key_id}>
                  <td className="px-3 py-2.5 text-white">{k.name}</td>
                  <td className="px-3 py-2.5 text-zinc-300">{k.team_id}</td>
                  <td className="px-3 py-2.5 text-zinc-400">{k.prefix}</td>
                  <td className="px-3 py-2.5">
                    <span
                      className={`rounded border px-2 py-0.5 text-[10.5px] ${
                        k.revoked
                          ? "border-rose-500/30 bg-rose-500/10 text-rose-400"
                          : "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                      }`}
                    >
                      {k.revoked ? "revoked" : "active"}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-zinc-400">{fmtTime(k.created_at)}</td>
                  <td className="px-3 py-2.5 text-zinc-400">
                    {k.last_used_at ? fmtTime(k.last_used_at) : "never"}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => toggleRevoke(k)}
                      className="inline-flex items-center gap-1 rounded border border-white/10 bg-[#151b26] px-2.5 py-1 text-[11px] text-zinc-300 hover:text-white"
                    >
                      {k.revoked ? (
                        <RotateCcw className="h-3 w-3 shrink-0" />
                      ) : (
                        <Ban className="h-3 w-3 shrink-0 text-rose-400" />
                      )}
                      <span>{k.revoked ? "Restore" : "Revoke"}</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
