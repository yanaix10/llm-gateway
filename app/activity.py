"""In-memory activity ring buffer and rolling latency percentiles for the control plane."""
from __future__ import annotations

import math
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Literal

from app.logging_utils import redact_text

Status = Literal["ok", "fallback", "cache_hit", "error", "budget_exceeded", "rate_limited"]


@dataclass
class ActivityEntry:
    ts: float
    team: str
    requested_model: str
    model_used: str | None
    provider: str | None
    status: Status
    latency_ms: float | None
    cost_usd: float | None
    request_id: str | None = None
    routing_reason: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    cost_saved_usd: float | None = None
    streamed: bool = False
    error: str | None = None
    trace: dict | None = None


def percentile(values: list[float], p: int) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    k = max(0, math.ceil(p / 100 * len(s)) - 1)
    return s[k]


class ActivityLog:
    def __init__(self, max_entries: int = 200, max_latency_samples: int = 500):
        self._entries: deque[ActivityEntry] = deque(maxlen=max_entries)
        self._latencies: deque[float] = deque(maxlen=max_latency_samples)
        self.totals: dict[str, float | int] = {
            "requests": 0,
            "fallbacks": 0,
            "cache_hits": 0,
            "errors": 0,
            "streamed": 0,
            "total_cost_usd": 0.0,
            "total_cost_saved_usd": 0.0,
        }
        self._status_counts: dict[str, int] = defaultdict(int)
        self._provider_metrics: dict[str, dict] = defaultdict(
            lambda: {
                "calls": 0,
                "errors": 0,
                "fallbacks_to": 0,
                "cache_hits": 0,
                "latency_sum_ms": 0.0,
                "latency_count": 0,
                "last_status": None,
                "last_error": None,
            }
        )

    def record(
        self,
        team: str,
        requested_model: str,
        status: Status,
        model_used: str | None = None,
        provider: str | None = None,
        latency_ms: float | None = None,
        cost_usd: float | None = None,
        *,
        request_id: str | None = None,
        routing_reason: str | None = None,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
        cost_saved_usd: float | None = None,
        streamed: bool = False,
        error: str | None = None,
        trace: dict | None = None,
    ) -> None:
        safe_error = redact_text(error)[:240] if error else None
        self._entries.appendleft(
            ActivityEntry(
                ts=time.time(),
                team=team,
                requested_model=requested_model,
                model_used=model_used,
                provider=provider,
                status=status,
                latency_ms=latency_ms,
                cost_usd=cost_usd,
                request_id=request_id,
                routing_reason=routing_reason,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                cost_saved_usd=cost_saved_usd,
                streamed=streamed,
                error=safe_error,
                trace=trace,
            )
        )
        self.totals["requests"] = int(self.totals["requests"]) + 1
        self._status_counts[status] += 1
        if streamed:
            self.totals["streamed"] = int(self.totals["streamed"]) + 1
        if status == "fallback":
            self.totals["fallbacks"] = int(self.totals["fallbacks"]) + 1
        elif status == "cache_hit":
            self.totals["cache_hits"] = int(self.totals["cache_hits"]) + 1
        elif status in ("error", "budget_exceeded", "rate_limited"):
            self.totals["errors"] = int(self.totals["errors"]) + 1

        if cost_usd is not None:
            self.totals["total_cost_usd"] = round(float(self.totals["total_cost_usd"]) + cost_usd, 6)
        if cost_saved_usd is not None:
            self.totals["total_cost_saved_usd"] = round(
                float(self.totals["total_cost_saved_usd"]) + cost_saved_usd, 6
            )

        if latency_ms is not None:
            self._latencies.append(latency_ms)

        if provider:
            pm = self._provider_metrics[provider]
            pm["calls"] += 1
            pm["last_status"] = status
            if status == "fallback":
                pm["fallbacks_to"] += 1
            elif status == "cache_hit":
                pm["cache_hits"] += 1
            elif status == "error":
                pm["errors"] += 1
                if safe_error:
                    pm["last_error"] = safe_error
            if latency_ms is not None and status != "cache_hit":
                pm["latency_sum_ms"] += latency_ms
                pm["latency_count"] += 1

    def latency_percentiles(self) -> dict[str, float]:
        vals = list(self._latencies)
        return {
            "p50": round(percentile(vals, 50), 1),
            "p90": round(percentile(vals, 90), 1),
            "p95": round(percentile(vals, 95), 1),
            "p99": round(percentile(vals, 99), 1),
        }

    def status_breakdown(self) -> dict[str, int]:
        keys = ("ok", "fallback", "cache_hit", "error", "budget_exceeded", "rate_limited")
        return {k: int(self._status_counts.get(k, 0)) for k in keys}

    def provider_stats(self, known_providers: list[str] | None = None) -> dict[str, dict]:
        names = sorted(set(self._provider_metrics.keys()) | set(known_providers or []))
        result: dict[str, dict] = {}
        for name in names:
            pm = self._provider_metrics[name]
            cnt = pm["latency_count"]
            result[name] = {
                "calls": pm["calls"],
                "errors": pm["errors"],
                "fallbacks_to": pm["fallbacks_to"],
                "cache_hits": pm["cache_hits"],
                "avg_latency_ms": round(pm["latency_sum_ms"] / cnt, 1) if cnt > 0 else 0.0,
                "last_status": pm["last_status"],
                "last_error": pm["last_error"],
            }
        return result

    def recent(self, limit: int = 50) -> list[dict]:
        return [
            {
                "ts": e.ts,
                "request_id": e.request_id,
                "team": e.team,
                "requested_model": e.requested_model,
                "model_used": e.model_used,
                "provider": e.provider,
                "status": e.status,
                "routing_reason": e.routing_reason,
                "latency_ms": e.latency_ms,
                "cost_usd": e.cost_usd,
                "cost_saved_usd": e.cost_saved_usd,
                "prompt_tokens": e.prompt_tokens,
                "completion_tokens": e.completion_tokens,
                "streamed": e.streamed,
                "error": e.error,
                "trace": e.trace,
            }
            for e in list(self._entries)[:limit]
        ]
