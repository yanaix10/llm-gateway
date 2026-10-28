export type BreakerStateName = "closed" | "open" | "half_open";

export interface TraceAttempt {
  provider: string;
  model: string;
  status: "ok" | "error" | "skipped_open";
  latency_ms: number;
  error?: string;
}

export interface RequestTrace {
  auth_ms?: number;
  budget_ms?: number;
  ratelimit_ms?: number;
  routing_ms?: number;
  cache_ms?: number;
  cache_status?: "hit" | "miss" | "disabled";
  attempts?: TraceAttempt[];
  total_ms?: number;
}

export interface BreakerDetail {
  state: BreakerStateName;
  failures: number;
  failure_threshold: number;
  reset_timeout_seconds: number;
  cooldown_remaining_seconds: number;
  total_trips: number;
  last_error: string | null;
  last_changed_at: number;
}

export interface TeamQuota {
  spent_usd: number;
  cap_usd: number;
  budget_window: string;
  budget_ttl_seconds: number;
  rpm_limit: number;
  tokens_available: number;
  tokens_capacity: number;
}

export interface ActivityEntry {
  ts: number;
  request_id: string | null;
  team: string;
  requested_model: string;
  model_used: string | null;
  provider: string | null;
  status: "ok" | "fallback" | "cache_hit" | "error" | "budget_exceeded" | "rate_limited";
  routing_reason: string | null;
  latency_ms: number | null;
  cost_usd: number | null;
  cost_saved_usd: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  streamed: boolean;
  error: string | null;
  trace: RequestTrace | null;
}

export interface ProviderStat {
  calls: number;
  errors: number;
  fallbacks_to: number;
  cache_hits: number;
  avg_latency_ms: number;
  last_status: string | null;
  last_error: string | null;
}

export interface ModelConfigItem {
  name: string;
  provider: string;
  provider_model: string | null;
  role: "cheap" | "capable";
  cost_per_1k_input: number;
  cost_per_1k_output: number;
}

export interface AdminState {
  teams: Record<string, TeamQuota>;
  breakers: Record<string, BreakerStateName>;
  breaker_details: Record<string, BreakerDetail>;
  totals: {
    requests: number;
    fallbacks: number;
    cache_hits: number;
    errors: number;
    streamed: number;
    total_cost_usd: number;
    total_cost_saved_usd: number;
  };
  status_breakdown: Record<string, number>;
  latency_ms: {
    p50: number;
    p90: number;
    p95?: number;
    p99: number;
  };
  recent_activity: ActivityEntry[];
  cache_stats: {
    enabled: boolean;
    ttl_seconds: number;
    hits: number;
    misses: number;
    hit_rate_pct: number;
    saved_usd: number;
    entries: number;
  };
  provider_stats: Record<string, ProviderStat>;
  routing: {
    default_model: string;
    fallback_chain: string[];
    smart_routing: {
      enabled: boolean;
      apply_to: "default_and_auto" | "always";
      easy_prompt_max_chars: number;
      code_blocks_force_hard: boolean;
      easy_model: string | null;
      hard_model: string | null;
    };
  };
  models: ModelConfigItem[];
  auth: {
    admin_auth_required: boolean;
    admin_public_read: boolean;
  };
  uptime_seconds: number;
}

export interface ApiKeyRecord {
  key_id: string;
  team_id: string;
  name: string;
  prefix: string;
  created_at: number;
  revoked: boolean;
  revoked_at: number | null;
  last_used_at: number | null;
}

export interface GatewayConfigResponse {
  teams: Record<string, { budget_usd: number; budget_window: string; rpm_limit: number }>;
  models: ModelConfigItem[];
  routing: AdminState["routing"];
  circuit_breaker: { failure_threshold: number; reset_timeout_seconds: number };
  resilience: {
    timeout_seconds: number;
    max_retries: number;
    retry_backoff_seconds: number;
    max_connections: number;
    max_keepalive_connections: number;
  };
  cache: { enabled: boolean; ttl_seconds: number };
}

export interface LatencyPoint {
  time: string;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}
