import React, { useEffect, useState } from "react";
import { ExternalLink, GitBranch } from "lucide-react";
import type { GatewayConfigResponse } from "../types";
import { adminFetch, buildApiUrl } from "../lib/api";
import { ProviderBadge } from "./ProviderIcon";

export function RoutingView() {
  const [cfg, setCfg] = useState<GatewayConfigResponse | null>(null);

  useEffect(() => {
    adminFetch("/admin/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setCfg(d))
      .catch(() => {});
  }, []);

  const stages = [
    { step: "01", title: "Auth", desc: "SHA-256 lookup in Redis" },
    { step: "02", title: "Budget", desc: "Window cap enforcement" },
    { step: "03", title: "Rate Limit", desc: "Atomic Lua token bucket" },
    { step: "04", title: "Smart Route", desc: "Char and code heuristic" },
    { step: "05", title: "Cache", desc: "Exact-match Redis lookup" },
    { step: "06", title: "Breakers", desc: "Retry and failover chain" },
    { step: "07", title: "Telemetry", desc: "Prometheus, OTel, Redaction" },
  ];

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 shrink-0 text-amber-400" />
            <h2 className="text-sm font-semibold text-white">7-Stage Request Execution Pipeline</h2>
          </div>
          <span className="font-mono text-[11px] text-zinc-500">End-to-end middleware</span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {stages.map((s) => (
            <div key={s.step} className="rounded-lg border border-white/[0.07] bg-[#151b26] p-3.5">
              <div className="font-mono text-[11px] font-semibold text-amber-400">{s.step}</div>
              <div className="mt-2 text-xs font-semibold text-white">{s.title}</div>
              <div className="mt-0.5 text-[11px] text-zinc-400">{s.desc}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">Configured Models and Pricing</h2>
          <span className="font-mono text-[11px] text-zinc-500">config/providers.yaml</span>
        </div>

        <div className="overflow-auto rounded-lg border border-white/[0.06]">
          <table className="w-full border-collapse text-left font-mono text-xs">
            <thead className="bg-[#151b26] text-[11px] uppercase text-zinc-400">
              <tr>
                <th className="px-3 py-2.5 font-medium">Model</th>
                <th className="px-3 py-2.5 font-medium">Provider</th>
                <th className="px-3 py-2.5 font-medium">Upstream ID</th>
                <th className="px-3 py-2.5 font-medium">Role</th>
                <th className="px-3 py-2.5 text-right font-medium">Input / 1k</th>
                <th className="px-3 py-2.5 text-right font-medium">Output / 1k</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05] tabular-nums">
              {(cfg?.models || []).map((m) => (
                <tr key={m.name}>
                  <td className="px-3 py-2.5 font-semibold text-white">{m.name}</td>
                  <td className="px-3 py-2.5">
                    <ProviderBadge provider={m.provider} />
                  </td>
                  <td className="px-3 py-2.5 text-zinc-300">{m.provider_model || m.name}</td>
                  <td className="px-3 py-2.5 text-zinc-400">{m.role}</td>
                  <td className="px-3 py-2.5 text-right text-zinc-300">${m.cost_per_1k_input.toFixed(6)}</td>
                  <td className="px-3 py-2.5 text-right text-zinc-300">${m.cost_per_1k_output.toFixed(6)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {cfg && (
        <div className="rounded-xl border border-white/[0.07] bg-[#0e1219] p-5">
          <h2 className="mb-4 text-sm font-semibold text-white">Resilience and Observability Endpoints</h2>
          <div className="grid grid-cols-1 gap-3 font-mono sm:grid-cols-2 lg:grid-cols-3">
            {[
              ["Default Model", cfg.routing.default_model],
              [
                "Smart Routing",
                cfg.routing.smart_routing.enabled
                  ? `${cfg.routing.smart_routing.easy_model} / ${cfg.routing.smart_routing.hard_model}`
                  : "disabled",
              ],
              ["Easy Prompt Max", `${cfg.routing.smart_routing.easy_prompt_max_chars} chars`],
              [
                "Breaker Policy",
                `${cfg.circuit_breaker.failure_threshold} fails / ${cfg.circuit_breaker.reset_timeout_seconds}s`,
              ],
              ["Retries / Timeout", `${cfg.resilience.max_retries} / ${cfg.resilience.timeout_seconds}s`],
              ["Pool Limits", `${cfg.resilience.max_connections} / ${cfg.resilience.max_keepalive_connections}`],
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg border border-white/[0.06] bg-[#151b26] p-3">
                <div className="text-[10.5px] uppercase text-zinc-500">{label}</div>
                <div className="mt-1 truncate text-xs font-semibold text-white" title={value}>
                  {value}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {[
              ["Prometheus /metrics", "/metrics"],
              ["Readiness /readyz", "/readyz"],
              ["Health /health", "/health"],
              ["Models /v1/models", "/v1/models"],
              ["Config /admin/config", "/admin/config"],
            ].map(([label, path]) => (
              <a
                key={path}
                href={buildApiUrl(path)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151b26] px-3 py-1.5 font-mono text-xs text-sky-300 transition hover:border-sky-500/40"
              >
                <span>{label}</span>
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
