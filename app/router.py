"""The core of the gateway: picks a model (including smart routing between
a cheap and a capable model), enforces budget and rate limit, checks exact-match
cache, retries transient errors with jitter, calls providers with per-provider
circuit breakers, and fails over cleanly for both non-streamed and streamed calls.
"""
from __future__ import annotations

import asyncio
import logging
import random
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass

from opentelemetry import trace

from app.budget import BudgetTracker
from app.cache import CachedCompletion, ResponseCache
from app.circuit_breaker import BreakerRegistry
from app.config import ProvidersFile, window_to_seconds
from app.logging_utils import redact_text
from app.metrics import (
    CACHE_HITS,
    CACHE_MISSES,
    COST_SAVED_USD,
    FALLBACKS,
    REQUEST_COST_USD,
    REQUEST_ERRORS,
    REQUEST_LATENCY,
    REQUESTS_TOTAL,
    TOKENS_TOTAL,
    sync_breaker_gauges,
)
from app.models import ChatMessage
from app.providers.base import Provider, ProviderError, ProviderResult, StreamChunk
from app.rate_limiter import RateLimiter

logger = logging.getLogger("llm_gateway")
tracer = trace.get_tracer("llm_gateway.router")


class RateLimitExceeded(Exception):
    pass


class AllProvidersFailed(Exception):
    pass


class UnknownModelError(Exception):
    pass


@dataclass
class RouteOutcome:
    result: ProviderResult
    model_used: str
    provider: str
    was_fallback: bool
    was_cache_hit: bool
    cost_usd: float
    routing_reason: str = "explicit"
    cost_saved_usd: float = 0.0
    trace: dict | None = None


@dataclass
class StreamEvent:
    delta: str
    model_used: str
    provider: str
    is_final: bool = False
    was_fallback: bool = False
    was_cache_hit: bool = False
    routing_reason: str = "explicit"
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cost_usd: float = 0.0
    cost_saved_usd: float = 0.0
    trace: dict | None = None


def _estimate_tokens_from_messages(messages: list[ChatMessage]) -> int:
    chars = sum(len(m.content) for m in messages)
    return max(1, chars // 4) if chars else 0


def _estimate_tokens_from_text(text: str) -> int:
    return max(1, len(text) // 4) if text else 0


class GatewayRouter:
    def __init__(
        self,
        config: ProvidersFile,
        providers: dict[str, Provider],
        rate_limiter: RateLimiter,
        budget: BudgetTracker,
        breakers: BreakerRegistry,
        cache: ResponseCache | None,
    ):
        self._config = config
        self._providers = providers
        self._rate_limiter = rate_limiter
        self._budget = budget
        self._breakers = breakers
        self._cache = cache

    def validate_model(self, requested_model: str) -> None:
        if requested_model == "auto":
            return
        try:
            self._config.model_by_name(requested_model)
        except KeyError as exc:
            raise UnknownModelError(str(exc)) from exc

    def _pick_model_with_reason(
        self, requested_model: str, messages: list[ChatMessage]
    ) -> tuple[str, str]:
        """Choose target model and record the routing reason."""
        routing = self._config.routing
        sr = routing.smart_routing
        should_smart_route = sr.enabled and (
            sr.apply_to == "always"
            or requested_model in ("auto", routing.default_model)
        )
        if should_smart_route:
            total_chars = sum(len(m.content) for m in messages)
            has_code = sr.code_blocks_force_hard and any("```" in m.content for m in messages)
            is_easy = (
                total_chars <= sr.easy_prompt_max_chars
                and not has_code
                and len(messages) <= 4
            )
            if is_easy and sr.easy_model:
                return sr.easy_model, "smart_routing:easy"
            if not is_easy and sr.hard_model:
                return sr.hard_model, "smart_routing:hard"

        if requested_model == "auto":
            return routing.default_model, "default"
        return requested_model, "explicit"

    def _pick_model(self, requested_model: str, messages: list[ChatMessage]) -> str:
        model, _reason = self._pick_model_with_reason(requested_model, messages)
        return model

    def _fallback_chain(self, first_model: str) -> list[str]:
        chain = self._config.routing.fallback_chain
        if first_model in chain:
            start = chain.index(first_model)
            return chain[start:] + chain[:start]
        return [first_model, *chain]

    def _cost(self, model_name: str, prompt_tokens: int, completion_tokens: int) -> float:
        model = self._config.model_by_name(model_name)
        return round(
            prompt_tokens / 1000 * model.cost_per_1k_input
            + completion_tokens / 1000 * model.cost_per_1k_output,
            8,
        )

    async def enforce_limits(self, team_id: str) -> dict[str, float]:
        with tracer.start_as_current_span("gateway.enforce_limits") as span:
            span.set_attribute("gateway.team", team_id)
            team = self._config.teams[team_id]
            t_budget = time.perf_counter()
            try:
                await self._budget.check(team_id, team.budget_usd)
            except Exception:
                REQUEST_ERRORS.labels(team_id, "gateway", "budget_exceeded").inc()
                REQUESTS_TOTAL.labels(team_id, "gateway", "none", "budget_exceeded").inc()
                raise
            budget_ms = round((time.perf_counter() - t_budget) * 1000, 2)

            t_rl = time.perf_counter()
            allowed = await self._rate_limiter.allow(
                team_id, capacity=team.rpm_limit, rpm=team.rpm_limit
            )
            ratelimit_ms = round((time.perf_counter() - t_rl) * 1000, 2)
            if not allowed:
                REQUEST_ERRORS.labels(team_id, "gateway", "rate_limited").inc()
                REQUESTS_TOTAL.labels(team_id, "gateway", "none", "rate_limited").inc()
                raise RateLimitExceeded(f"Team '{team_id}' is over its rate limit")
            return {"budget_ms": budget_ms, "ratelimit_ms": ratelimit_ms}

    async def _enforce_limits(self, team_id: str) -> None:
        await self.enforce_limits(team_id)

    async def _call_with_retry(
        self,
        provider: Provider,
        upstream_model: str,
        messages: list[ChatMessage],
        temperature: float,
        max_tokens: int | None,
    ) -> ProviderResult:
        resilience = self._config.resilience
        attempts = 1 + max(0, resilience.max_retries)
        for attempt in range(attempts):
            try:
                return await provider.complete(
                    upstream_model,
                    messages,
                    temperature=temperature,
                    max_tokens=max_tokens,
                )
            except ProviderError as exc:
                if not exc.retryable or attempt >= attempts - 1:
                    raise
                delay = resilience.retry_backoff_seconds * (2**attempt) * random.uniform(0.7, 1.3)
                await asyncio.sleep(delay)
        raise ProviderError("Retry loop exhausted")  # unreachable

    async def complete(
        self,
        team_id: str,
        requested_model: str,
        messages: list[ChatMessage],
        *,
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> RouteOutcome:
        self.validate_model(requested_model)
        limit_timings = await self.enforce_limits(team_id)

        t_route = time.perf_counter()
        chosen_model, routing_reason = self._pick_model_with_reason(requested_model, messages)
        routing_ms = round((time.perf_counter() - t_route) * 1000, 2)

        trace_data: dict = {
            "budget_ms": limit_timings["budget_ms"],
            "ratelimit_ms": limit_timings["ratelimit_ms"],
            "routing_ms": routing_ms,
            "cache_ms": 0.0,
            "cache_status": "disabled",
            "attempts": [],
        }

        if self._cache is not None:
            t_cache = time.perf_counter()
            with tracer.start_as_current_span("gateway.cache_lookup"):
                cached = await self._cache.get_entry(
                    chosen_model,
                    messages,
                    temperature=temperature,
                    max_tokens=max_tokens,
                )
            trace_data["cache_ms"] = round((time.perf_counter() - t_cache) * 1000, 2)
            if cached is not None:
                trace_data["cache_status"] = "hit"
                provider_name = cached.provider or self._config.model_by_name(chosen_model).provider
                model_used = cached.model_used or chosen_model
                CACHE_HITS.labels(team_id, model_used).inc()
                if cached.cost_saved_usd > 0:
                    COST_SAVED_USD.labels(team_id, model_used).inc(cached.cost_saved_usd)
                REQUESTS_TOTAL.labels(team_id, provider_name, model_used, "cache_hit").inc()
                return RouteOutcome(
                    result=ProviderResult(
                        content=cached.content,
                        prompt_tokens=cached.prompt_tokens,
                        completion_tokens=cached.completion_tokens,
                    ),
                    model_used=model_used,
                    provider=provider_name,
                    was_fallback=False,
                    was_cache_hit=True,
                    cost_usd=0.0,
                    routing_reason=routing_reason,
                    cost_saved_usd=cached.cost_saved_usd,
                    trace=trace_data,
                )
            trace_data["cache_status"] = "miss"
            CACHE_MISSES.labels(team_id, chosen_model).inc()

        chain = self._fallback_chain(chosen_model)
        primary_provider = self._config.model_by_name(chain[0]).provider
        last_error: Exception | None = None

        for position, model_name in enumerate(chain):
            model_cfg = self._config.model_by_name(model_name)
            provider = self._providers[model_cfg.provider]
            breaker = self._breakers.get(model_cfg.provider)

            if not breaker.allow_request():
                trace_data["attempts"].append(
                    {
                        "provider": model_cfg.provider,
                        "model": model_name,
                        "status": "skipped_open",
                        "latency_ms": 0.0,
                    }
                )
                continue

            start = time.perf_counter()
            with tracer.start_as_current_span("gateway.provider_attempt") as span:
                span.set_attribute("gateway.provider", model_cfg.provider)
                span.set_attribute("gateway.model", model_name)
                try:
                    result = await self._call_with_retry(
                        provider,
                        model_cfg.upstream_model,
                        messages,
                        temperature=temperature,
                        max_tokens=max_tokens,
                    )
                except ProviderError as exc:
                    attempt_ms = round((time.perf_counter() - start) * 1000, 1)
                    trace_data["attempts"].append(
                        {
                            "provider": model_cfg.provider,
                            "model": model_name,
                            "status": "error",
                            "latency_ms": attempt_ms,
                            "error": redact_text(str(exc))[:160],
                        }
                    )
                    breaker.record_failure(redact_text(str(exc)))
                    sync_breaker_gauges(self._breakers.snapshot())
                    REQUEST_ERRORS.labels(team_id, model_cfg.provider, "provider_error").inc()
                    last_error = exc
                    continue
                finally:
                    REQUEST_LATENCY.labels(team_id, model_cfg.provider, model_name).observe(
                        time.perf_counter() - start
                    )

            attempt_ms = round((time.perf_counter() - start) * 1000, 1)
            trace_data["attempts"].append(
                {
                    "provider": model_cfg.provider,
                    "model": model_name,
                    "status": "ok",
                    "latency_ms": attempt_ms,
                }
            )
            breaker.record_success()
            sync_breaker_gauges(self._breakers.snapshot())

            was_fallback = position > 0
            if was_fallback:
                FALLBACKS.labels(team_id, primary_provider, model_cfg.provider).inc()
                effective_reason = f"{routing_reason}+fallback" if routing_reason != "explicit" else "fallback"
            else:
                effective_reason = routing_reason

            cost = self._cost(model_name, result.prompt_tokens, result.completion_tokens)
            team = self._config.teams[team_id]
            await self._budget.record_spend(team_id, cost, window_to_seconds(team.budget_window))
            REQUEST_COST_USD.labels(team_id, model_cfg.provider).inc(cost)
            TOKENS_TOTAL.labels(team_id, model_cfg.provider, model_name, "prompt").inc(
                result.prompt_tokens
            )
            TOKENS_TOTAL.labels(team_id, model_cfg.provider, model_name, "completion").inc(
                result.completion_tokens
            )
            REQUESTS_TOTAL.labels(
                team_id, model_cfg.provider, model_name, "fallback" if was_fallback else "ok"
            ).inc()

            if self._cache is not None:
                await self._cache.set_entry(
                    chosen_model,
                    messages,
                    CachedCompletion(
                        content=result.content,
                        prompt_tokens=result.prompt_tokens,
                        completion_tokens=result.completion_tokens,
                        model_used=model_name,
                        provider=model_cfg.provider,
                        cost_saved_usd=cost,
                    ),
                    temperature=temperature,
                    max_tokens=max_tokens,
                )

            return RouteOutcome(
                result=result,
                model_used=model_name,
                provider=model_cfg.provider,
                was_fallback=was_fallback,
                was_cache_hit=False,
                cost_usd=cost,
                routing_reason=effective_reason,
                cost_saved_usd=0.0,
                trace=trace_data,
            )

        REQUESTS_TOTAL.labels(team_id, "gateway", chosen_model, "error").inc()
        raise AllProvidersFailed(
            f"Every provider in the fallback chain failed for team '{team_id}'"
        ) from last_error

    async def stream_events(
        self,
        team_id: str,
        requested_model: str,
        messages: list[ChatMessage],
        *,
        temperature: float = 1.0,
        max_tokens: int | None = None,
        enforce_limits: bool = True,
        limit_timings: dict[str, float] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Full-featured streaming path with cache hits, pre-token fallback,
        usage/cost accounting, Prometheus metrics, and response caching."""
        self.validate_model(requested_model)
        timings = limit_timings or {"budget_ms": 0.0, "ratelimit_ms": 0.0}
        if enforce_limits:
            timings = await self.enforce_limits(team_id)

        t_route = time.perf_counter()
        chosen_model, routing_reason = self._pick_model_with_reason(requested_model, messages)
        routing_ms = round((time.perf_counter() - t_route) * 1000, 2)

        trace_data: dict = {
            "budget_ms": timings["budget_ms"],
            "ratelimit_ms": timings["ratelimit_ms"],
            "routing_ms": routing_ms,
            "cache_ms": 0.0,
            "cache_status": "disabled",
            "attempts": [],
        }

        if self._cache is not None:
            t_cache = time.perf_counter()
            cached = await self._cache.get_entry(
                chosen_model,
                messages,
                temperature=temperature,
                max_tokens=max_tokens,
            )
            trace_data["cache_ms"] = round((time.perf_counter() - t_cache) * 1000, 2)
            if cached is not None:
                trace_data["cache_status"] = "hit"
                provider_name = cached.provider or self._config.model_by_name(chosen_model).provider
                model_used = cached.model_used or chosen_model
                CACHE_HITS.labels(team_id, model_used).inc()
                if cached.cost_saved_usd > 0:
                    COST_SAVED_USD.labels(team_id, model_used).inc(cached.cost_saved_usd)
                REQUESTS_TOTAL.labels(team_id, provider_name, model_used, "cache_hit").inc()

                # Stream cached text incrementally in word-sized slices so SSE clients
                # receive the exact same streaming UX while saving provider cost.
                text = cached.content
                step = 24
                for idx in range(0, len(text), step):
                    yield StreamEvent(
                        delta=text[idx : idx + step],
                        model_used=model_used,
                        provider=provider_name,
                        was_fallback=False,
                        was_cache_hit=True,
                        routing_reason=routing_reason,
                    )
                yield StreamEvent(
                    delta="",
                    model_used=model_used,
                    provider=provider_name,
                    is_final=True,
                    was_fallback=False,
                    was_cache_hit=True,
                    routing_reason=routing_reason,
                    prompt_tokens=cached.prompt_tokens,
                    completion_tokens=cached.completion_tokens,
                    cost_usd=0.0,
                    cost_saved_usd=cached.cost_saved_usd,
                    trace=trace_data,
                )
                return
            trace_data["cache_status"] = "miss"
            CACHE_MISSES.labels(team_id, chosen_model).inc()

        chain = self._fallback_chain(chosen_model)
        primary_provider = self._config.model_by_name(chain[0]).provider
        last_error: Exception | None = None

        for position, model_name in enumerate(chain):
            model_cfg = self._config.model_by_name(model_name)
            provider = self._providers[model_cfg.provider]
            breaker = self._breakers.get(model_cfg.provider)
            if not breaker.allow_request():
                trace_data["attempts"].append(
                    {
                        "provider": model_cfg.provider,
                        "model": model_name,
                        "status": "skipped_open",
                        "latency_ms": 0.0,
                    }
                )
                continue

            start = time.perf_counter()
            emitted_any = False
            chunks: list[str] = []
            prompt_tokens: int | None = None
            completion_tokens: int | None = None
            was_fallback = position > 0
            effective_reason = (
                (f"{routing_reason}+fallback" if routing_reason != "explicit" else "fallback")
                if was_fallback
                else routing_reason
            )

            try:
                async for item in provider.stream(
                    model_cfg.upstream_model,
                    messages,
                    temperature=temperature,
                    max_tokens=max_tokens,
                ):
                    if isinstance(item, StreamChunk):
                        delta = item.delta
                        if item.prompt_tokens is not None:
                            prompt_tokens = item.prompt_tokens
                        if item.completion_tokens is not None:
                            completion_tokens = item.completion_tokens
                    else:
                        delta = str(item)

                    if delta:
                        emitted_any = True
                        chunks.append(delta)
                        yield StreamEvent(
                            delta=delta,
                            model_used=model_name,
                            provider=model_cfg.provider,
                            was_fallback=was_fallback,
                            was_cache_hit=False,
                            routing_reason=effective_reason,
                        )

                attempt_ms = round((time.perf_counter() - start) * 1000, 1)
                trace_data["attempts"].append(
                    {
                        "provider": model_cfg.provider,
                        "model": model_name,
                        "status": "ok",
                        "latency_ms": attempt_ms,
                    }
                )
                breaker.record_success()
                sync_breaker_gauges(self._breakers.snapshot())
                REQUEST_LATENCY.labels(team_id, model_cfg.provider, model_name).observe(
                    time.perf_counter() - start
                )

                full_text = "".join(chunks)
                final_prompt_tokens = (
                    prompt_tokens
                    if prompt_tokens is not None
                    else _estimate_tokens_from_messages(messages)
                )
                final_completion_tokens = (
                    completion_tokens
                    if completion_tokens is not None
                    else _estimate_tokens_from_text(full_text)
                )
                cost = self._cost(model_name, final_prompt_tokens, final_completion_tokens)

                if was_fallback:
                    FALLBACKS.labels(team_id, primary_provider, model_cfg.provider).inc()
                team = self._config.teams[team_id]
                await self._budget.record_spend(
                    team_id, cost, window_to_seconds(team.budget_window)
                )
                REQUEST_COST_USD.labels(team_id, model_cfg.provider).inc(cost)
                TOKENS_TOTAL.labels(team_id, model_cfg.provider, model_name, "prompt").inc(
                    final_prompt_tokens
                )
                TOKENS_TOTAL.labels(team_id, model_cfg.provider, model_name, "completion").inc(
                    final_completion_tokens
                )
                REQUESTS_TOTAL.labels(
                    team_id,
                    model_cfg.provider,
                    model_name,
                    "fallback" if was_fallback else "ok",
                ).inc()

                if self._cache is not None and full_text:
                    await self._cache.set_entry(
                        chosen_model,
                        messages,
                        CachedCompletion(
                            content=full_text,
                            prompt_tokens=final_prompt_tokens,
                            completion_tokens=final_completion_tokens,
                            model_used=model_name,
                            provider=model_cfg.provider,
                            cost_saved_usd=cost,
                        ),
                        temperature=temperature,
                        max_tokens=max_tokens,
                    )

                yield StreamEvent(
                    delta="",
                    model_used=model_name,
                    provider=model_cfg.provider,
                    is_final=True,
                    was_fallback=was_fallback,
                    was_cache_hit=False,
                    routing_reason=effective_reason,
                    prompt_tokens=final_prompt_tokens,
                    completion_tokens=final_completion_tokens,
                    cost_usd=cost,
                    trace=trace_data,
                )
                return

            except ProviderError as exc:
                attempt_ms = round((time.perf_counter() - start) * 1000, 1)
                trace_data["attempts"].append(
                    {
                        "provider": model_cfg.provider,
                        "model": model_name,
                        "status": "error",
                        "latency_ms": attempt_ms,
                        "error": redact_text(str(exc))[:160],
                    }
                )
                breaker.record_failure(redact_text(str(exc)))
                sync_breaker_gauges(self._breakers.snapshot())
                REQUEST_ERRORS.labels(team_id, model_cfg.provider, "provider_error").inc()
                REQUEST_LATENCY.labels(team_id, model_cfg.provider, model_name).observe(
                    time.perf_counter() - start
                )
                last_error = exc
                if emitted_any:
                    # Tokens from this model were already streamed to the client;
                    # fail cleanly instead of splicing two different models mid-sentence.
                    REQUESTS_TOTAL.labels(team_id, model_cfg.provider, model_name, "error").inc()
                    raise AllProvidersFailed(
                        f"Stream interrupted mid-response from provider '{model_cfg.provider}'"
                    ) from exc
                continue

        REQUESTS_TOTAL.labels(team_id, "gateway", chosen_model, "error").inc()
        raise AllProvidersFailed(
            f"Every provider in the fallback chain failed for team '{team_id}'"
        ) from last_error

    async def stream(
        self,
        team_id: str,
        requested_model: str,
        messages: list[ChatMessage],
        *,
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> AsyncIterator[tuple[str, str]]:
        """Yields (model_used, text_chunk) for callers needing simple text chunks."""
        async for ev in self.stream_events(
            team_id,
            requested_model,
            messages,
            temperature=temperature,
            max_tokens=max_tokens,
        ):
            if ev.delta:
                yield ev.model_used, ev.delta
