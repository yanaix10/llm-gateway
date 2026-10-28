import React from "react";

const PROVIDER_META: Record<string, { label: string; color: string; bg: string }> = {
  groq: { label: "Groq LPU", color: "text-orange-400", bg: "bg-orange-500/10 border-orange-500/20" },
  gemini: { label: "Google Gemini", color: "text-sky-400", bg: "bg-sky-500/10 border-sky-500/20" },
  ollama: { label: "Local Ollama", color: "text-emerald-400", bg: "bg-emerald-500/10 border-emerald-500/20" },
  openai: { label: "OpenAI", color: "text-teal-400", bg: "bg-teal-500/10 border-teal-500/20" },
  anthropic: { label: "Anthropic", color: "text-amber-400", bg: "bg-amber-500/10 border-amber-500/20" },
};

export function ProviderBadge({ provider }: { provider: string }) {
  const meta = PROVIDER_META[provider] || {
    label: provider,
    color: "text-zinc-300",
    bg: "bg-zinc-500/10 border-zinc-500/20",
  };

  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium ${meta.bg} ${meta.color}`}
    >
      {meta.label}
    </span>
  );
}
