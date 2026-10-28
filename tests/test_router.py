"""Integration tests for GatewayRouter: smart routing, fallback chains,
retries, exact-match caching (non-streamed + streamed), and streaming cost
tracking. Uses stub providers instead of real vendor SDKs.
"""
from collections.abc import AsyncIterator

import pytest

from app.budget import BudgetTracker
from app.cache import ResponseCache
from app.circuit_breaker import BreakerRegistry
from app.config import (
    CircuitBreakerConfig,
    ModelConfig,
    ProvidersFile,
    ResilienceConfig,
    RoutingConfig,
    SmartRoutingConfig,
    TeamConfig,
)
from app.models import ChatMessage
from app.providers.base import Provider, ProviderError, ProviderResult, StreamChunk
from app.rate_limiter import RateLimiter
from app.router import AllProvidersFailed, GatewayRouter


class StubProvider(Provider):
    def __init__(
        self,
        name: str,
        fail: bool = False,
        text: str = "stub reply",
        fail_times: int = 0,
        retryable: bool = False,
        fail_after_first_chunk: bool = False,
        stream_usage: tuple[int, int] | None = None,
    ):
        self.name = name
        self.fail = fail
        self.text = text
        self.fail_times = fail_times
        self.retryable = retryable
        self.fail_after_first_chunk = fail_after_first_chunk
        self.stream_usage = stream_usage
        self.calls = 0
        self.stream_calls = 0

    async def complete(self, model, messages, **kwargs) -> ProviderResult:
        self.calls += 1
        if self.fail or (self.fail_times > 0 and self.calls <= self.fail_times):
            raise ProviderError(f"{self.name} is down", retryable=self.retryable)
        return ProviderResult(content=self.text, prompt_tokens=10, completion_tokens=5)

    async def stream(self, model, messages, **kwargs) -> AsyncIterator[str | StreamChunk]:
        self.stream_calls += 1
        if self.fail:
            raise ProviderError(f"{self.name} is down", retryable=self.retryable)
        words = self.text.split()
        for idx, word in enumerate(words):
            yield word + (" " if idx < len(words) - 1 else "")
            if self.fail_after_first_chunk and idx == 0:
                raise ProviderError(f"{self.name} broke mid-stream")
        if self.stream_usage is not None:
            yield StreamChunk(
                delta="",
                prompt_tokens=self.stream_usage[0],
                completion_tokens=self.stream_usage[1],
            )


def make_config(
    smart_routing: bool = False,
    max_retries: int = 0,
    apply_to: str = "default_and_auto",
) -> ProvidersFile:
    return ProvidersFile(
        teams={"team-a": TeamConfig(budget_usd=100.0, budget_window="1d", rpm_limit=1000)},
        models=[
            ModelConfig(name="primary", provider="openai", role="capable", cost_per_1k_input=0.01, cost_per_1k_output=0.01),
            ModelConfig(name="cheap", provider="openai", role="cheap", cost_per_1k_input=0.001, cost_per_1k_output=0.001),
            ModelConfig(name="backup", provider="anthropic", role="capable", cost_per_1k_input=0.01, cost_per_1k_output=0.01),
            ModelConfig(name="local", provider="ollama", role="cheap", cost_per_1k_input=0.0, cost_per_1k_output=0.0),
        ],
        routing=RoutingConfig(
            default_model="primary",
            fallback_chain=["primary", "backup", "local"],
            smart_routing=SmartRoutingConfig(
                enabled=smart_routing,
                apply_to=apply_to,
                easy_prompt_max_chars=50,
                code_blocks_force_hard=True,
                easy_model="cheap",
                hard_model="primary",
            ),
        ),
        circuit_breaker=CircuitBreakerConfig(failure_threshold=1, reset_timeout_seconds=30),
        resilience=ResilienceConfig(max_retries=max_retries, retry_backoff_seconds=0.001),
    )


@pytest.mark.asyncio
async def test_successful_call_uses_primary(redis_client):
    config = make_config()
    providers = {
        "openai": StubProvider("openai"),
        "anthropic": StubProvider("anthropic"),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=None,
    )
    outcome = await gw.complete("team-a", "primary", [ChatMessage(role="user", content="hi")])
    assert outcome.provider == "openai"
    assert outcome.was_fallback is False
    assert outcome.result.content == "stub reply"


@pytest.mark.asyncio
async def test_falls_back_when_primary_fails(redis_client):
    config = make_config()
    providers = {
        "openai": StubProvider("openai", fail=True),
        "anthropic": StubProvider("anthropic", text="backup reply"),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=None,
    )
    outcome = await gw.complete("team-a", "primary", [ChatMessage(role="user", content="hi")])
    assert outcome.provider == "anthropic"
    assert outcome.was_fallback is True
    assert outcome.result.content == "backup reply"


@pytest.mark.asyncio
async def test_all_providers_failing_raises(redis_client):
    config = make_config()
    providers = {
        "openai": StubProvider("openai", fail=True),
        "anthropic": StubProvider("anthropic", fail=True),
        "ollama": StubProvider("ollama", fail=True),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=None,
    )
    with pytest.raises(AllProvidersFailed):
        await gw.complete("team-a", "primary", [ChatMessage(role="user", content="hi")])


@pytest.mark.asyncio
async def test_repeated_prompt_hits_cache_and_differentiates_temperature(redis_client):
    config = make_config()
    openai_stub = StubProvider("openai")
    providers = {
        "openai": openai_stub,
        "anthropic": StubProvider("anthropic"),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=ResponseCache(redis_client, ttl_seconds=60),
    )
    msg = [ChatMessage(role="user", content="same prompt every time")]
    first = await gw.complete("team-a", "primary", msg, temperature=0.2)
    second = await gw.complete("team-a", "primary", msg, temperature=0.2)
    third = await gw.complete("team-a", "primary", msg, temperature=0.9)

    assert first.was_cache_hit is False
    assert second.was_cache_hit is True
    assert second.cost_saved_usd > 0
    assert third.was_cache_hit is False
    assert openai_stub.calls == 2


@pytest.mark.asyncio
async def test_smart_routing_easy_hard_and_explicit(redis_client):
    config = make_config(smart_routing=True)
    providers = {
        "openai": StubProvider("openai"),
        "anthropic": StubProvider("anthropic"),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=None,
    )
    easy = await gw.complete("team-a", "auto", [ChatMessage(role="user", content="hi")])
    assert easy.model_used == "cheap"
    assert easy.routing_reason == "smart_routing:easy"

    code_hard = await gw.complete(
        "team-a", "auto", [ChatMessage(role="user", content="```py\nx=1\n```")]
    )
    assert code_hard.model_used == "primary"
    assert code_hard.routing_reason == "smart_routing:hard"

    explicit = await gw.complete("team-a", "local", [ChatMessage(role="user", content="hi")])
    assert explicit.model_used == "local"
    assert explicit.routing_reason == "explicit"


@pytest.mark.asyncio
async def test_retryable_error_retries_before_tripping_breaker(redis_client):
    config = make_config(max_retries=2)
    openai_stub = StubProvider("openai", fail_times=1, retryable=True, text="recovered")
    breakers = BreakerRegistry(1, 30)
    gw = GatewayRouter(
        config=config,
        providers={
            "openai": openai_stub,
            "anthropic": StubProvider("anthropic"),
            "ollama": StubProvider("ollama"),
        },
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=breakers,
        cache=None,
    )
    outcome = await gw.complete("team-a", "primary", [ChatMessage(role="user", content="hi")])
    assert outcome.result.content == "recovered"
    assert openai_stub.calls == 2
    assert breakers.get("openai").state.value == "closed"


@pytest.mark.asyncio
async def test_streaming_tracks_cost_falls_back_and_caches(redis_client):
    config = make_config()
    budget = BudgetTracker(redis_client)
    cache = ResponseCache(redis_client, ttl_seconds=60)
    providers = {
        "openai": StubProvider("openai", fail=True),
        "anthropic": StubProvider("anthropic", text="hello stream world", stream_usage=(100, 50)),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=budget,
        breakers=BreakerRegistry(1, 30),
        cache=cache,
    )
    msg = [ChatMessage(role="user", content="stream please")]
    events = [ev async for ev in gw.stream_events("team-a", "primary", msg)]
    text = "".join(e.delta for e in events)
    final = events[-1]

    assert text == "hello stream world"
    assert final.is_final is True
    assert final.was_fallback is True
    assert final.provider == "anthropic"
    assert final.prompt_tokens == 100
    assert final.completion_tokens == 50
    assert final.cost_usd > 0
    assert await budget.spent("team-a") == pytest.approx(final.cost_usd)

    # Second identical stream should hit cache without calling anthropic again
    cached_events = [ev async for ev in gw.stream_events("team-a", "primary", msg)]
    assert "".join(e.delta for e in cached_events) == "hello stream world"
    assert cached_events[-1].was_cache_hit is True
    assert cached_events[-1].cost_usd == 0.0
    assert providers["anthropic"].stream_calls == 1


@pytest.mark.asyncio
async def test_streaming_mid_response_failure_does_not_splice_models(redis_client):
    config = make_config()
    providers = {
        "openai": StubProvider("openai", text="one two", fail_after_first_chunk=True),
        "anthropic": StubProvider("anthropic", text="backup"),
        "ollama": StubProvider("ollama"),
    }
    gw = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis_client),
        budget=BudgetTracker(redis_client),
        breakers=BreakerRegistry(1, 30),
        cache=None,
    )
    with pytest.raises(AllProvidersFailed):
        async for _ in gw.stream_events("team-a", "primary", [ChatMessage(role="user", content="hi")]):
            pass
    assert providers["anthropic"].stream_calls == 0
