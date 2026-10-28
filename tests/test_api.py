"""End-to-end FastAPI HTTP + WebSocket tests using fakeredis and stub providers."""
import json
from collections.abc import AsyncIterator

import fakeredis.aioredis
from fastapi.testclient import TestClient

from app.activity import ActivityLog
from app.auth import ApiKeyStore
from app.budget import BudgetTracker
from app.cache import ResponseCache
from app.circuit_breaker import BreakerRegistry
from app.config import (
    CacheConfig,
    CircuitBreakerConfig,
    ModelConfig,
    ProvidersFile,
    ResilienceConfig,
    RoutingConfig,
    Settings,
    SmartRoutingConfig,
    TeamConfig,
)
from app.main import app
from app.providers.base import Provider, ProviderError, ProviderResult, StreamChunk
from app.rate_limiter import RateLimiter
from app.router import GatewayRouter


class StubApiProvider(Provider):
    def __init__(self, name: str, fail: bool = False):
        self.name = name
        self.fail = fail

    async def complete(self, model, messages, **kwargs) -> ProviderResult:
        if self.fail:
            raise ProviderError(f"{self.name} unavailable")
        return ProviderResult(content=f"reply from {self.name}/{model}", prompt_tokens=10, completion_tokens=5)

    async def stream(self, model, messages, **kwargs) -> AsyncIterator[StreamChunk]:
        if self.fail:
            raise ProviderError(f"{self.name} unavailable")
        yield StreamChunk(delta="hello ")
        yield StreamChunk(delta="stream", prompt_tokens=8, completion_tokens=4)


def _setup_test_app(admin_api_key: str | None = None, rpm_b: int = 2):
    redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    cfg = ProvidersFile(
        teams={
            "team-a": TeamConfig(budget_usd=50.0, budget_window="30d", rpm_limit=100),
            "team-b": TeamConfig(budget_usd=0.001, budget_window="30d", rpm_limit=rpm_b),
        },
        models=[
            ModelConfig(name="gpt-4o-mini", provider="openai", role="cheap", cost_per_1k_input=0.001, cost_per_1k_output=0.002),
            ModelConfig(name="gpt-4o", provider="openai", role="capable", cost_per_1k_input=0.01, cost_per_1k_output=0.02),
            ModelConfig(name="claude-sonnet", provider="anthropic", role="capable", cost_per_1k_input=0.01, cost_per_1k_output=0.02),
            ModelConfig(name="llama3", provider="ollama", role="cheap", cost_per_1k_input=0.0, cost_per_1k_output=0.0),
        ],
        routing=RoutingConfig(
            default_model="gpt-4o",
            fallback_chain=["gpt-4o", "claude-sonnet", "llama3"],
            smart_routing=SmartRoutingConfig(
                enabled=True,
                easy_prompt_max_chars=50,
                easy_model="gpt-4o-mini",
                hard_model="gpt-4o",
            ),
        ),
        circuit_breaker=CircuitBreakerConfig(failure_threshold=2, reset_timeout_seconds=30),
        resilience=ResilienceConfig(max_retries=0),
        cache=CacheConfig(enabled=True, ttl_seconds=60),
    )
    providers = {
        "openai": StubApiProvider("openai"),
        "anthropic": StubApiProvider("anthropic"),
        "ollama": StubApiProvider("ollama"),
    }
    breakers = BreakerRegistry(2, 30)
    for p in cfg.known_providers():
        breakers.get(p)
    cache = ResponseCache(redis, 60)
    budget = BudgetTracker(redis)
    key_store = ApiKeyStore(redis)

    app.state.settings = Settings(admin_api_key=admin_api_key)
    app.state.gateway_config = cfg
    app.state.providers = providers
    app.state.key_store = key_store
    app.state.breakers = breakers
    app.state.budget_tracker = budget
    app.state.cache = cache
    app.state.activity = ActivityLog()
    app.state.redis = redis
    app.state.started_at = 0.0
    app.state.router = GatewayRouter(
        config=cfg,
        providers=providers,
        rate_limiter=RateLimiter(redis),
        budget=budget,
        breakers=breakers,
        cache=cache,
    )
    return key_store


def test_http_endpoints_streaming_failover_and_limits():
    import asyncio

    key_store = _setup_test_app()
    asyncio.run(key_store.seed_defaults())
    client = TestClient(app, raise_server_exceptions=False)

    assert client.get("/healthz").status_code == 200
    assert client.get("/health").status_code == 200
    assert client.get("/readyz").status_code == 200
    root_resp = client.get("/", follow_redirects=False)
    assert root_resp.status_code in (302, 307)
    assert root_resp.headers["location"] == "/dashboard/"
    models = client.get("/v1/models").json()
    assert any(m["id"] == "auto" for m in models["data"])

    # Invalid key -> 401
    r_unauth = client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer wrong"},
        json={"model": "gpt-4o", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r_unauth.status_code == 401

    # Unknown model -> 400
    r_bad_model = client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer sk-team-a-demo"},
        json={"model": "nonexistent", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r_bad_model.status_code == 400

    # Valid easy request -> smart routes to gpt-4o-mini
    r_ok = client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer sk-team-a-demo"},
        json={"model": "gpt-4o", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r_ok.status_code == 200
    body_ok = r_ok.json()
    assert body_ok["model"] == "gpt-4o-mini"
    assert r_ok.headers["X-Gateway-Routing-Reason"] == "smart_routing:easy"
    assert "gateway_trace" in body_ok
    assert body_ok["gateway_trace"]["cache_status"] in ("miss", "hit")
    assert len(body_ok["gateway_trace"]["attempts"]) >= 1

    # CORS headers exposed for separate Vercel/Vite frontend
    r_cors = client.options(
        "/v1/chat/completions",
        headers={
            "Origin": "https://llm-gateway-ui.vercel.app",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert r_cors.status_code == 200
    assert r_cors.headers.get("access-control-allow-origin") == "*"

    # Simulate openai outage -> fails over to claude-sonnet
    assert client.post("/admin/simulate/openai/fail").status_code == 200
    assert client.get("/debug/breakers").json()["openai"] == "open"

    r_fb = client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer sk-team-a-demo"},
        json={"model": "gpt-4o", "messages": [{"role": "user", "content": "unique prompt for failover"}]},
    )
    assert r_fb.status_code == 200
    assert r_fb.json()["gateway_provider"] == "anthropic"
    assert r_fb.json()["gateway_fallback"] is True

    # SSE streaming test
    with client.stream(
        "POST",
        "/v1/chat/completions",
        headers={"Authorization": "Bearer sk-team-a-demo"},
        json={"model": "gpt-4o", "stream": True, "messages": [{"role": "user", "content": "stream me"}]},
    ) as stream_resp:
        assert stream_resp.status_code == 200
        raw_lines = [line for line in stream_resp.iter_lines() if line.startswith("data: ")]
    assert raw_lines[-1] == "data: [DONE]"
    chunks = [json.loads(l[6:]) for l in raw_lines[:-1]]
    assert "".join(c["choices"][0]["delta"].get("content", "") for c in chunks) == "hello stream"

    # Rate limit enforcement before SSE opens (team-b rpm_limit=2)
    for _ in range(2):
        client.post(
            "/v1/chat/completions",
            headers={"Authorization": "Bearer sk-team-b-demo"},
            json={"model": "llama3", "messages": [{"role": "user", "content": "ping"}]},
        )
    r_rl = client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer sk-team-b-demo"},
        json={"model": "llama3", "stream": True, "messages": [{"role": "user", "content": "ping"}]},
    )
    assert r_rl.status_code == 429

    # Prometheus metrics available
    m = client.get("/metrics")
    assert m.status_code == 200
    assert "gateway_fallbacks_total" in m.text
    assert "gateway_circuit_breaker_state" in m.text

    # WebSocket live state
    with client.websocket_connect("/ws/admin") as ws:
        snap = ws.receive_json()
        assert "breakers" in snap
        assert "cache_stats" in snap
        assert snap["breakers"]["openai"] == "open"


def test_admin_auth_and_key_management():
    import asyncio

    key_store = _setup_test_app(admin_api_key="super-secret-admin")
    asyncio.run(key_store.seed_defaults())
    client = TestClient(app)

    # Protected without key
    assert client.get("/debug/breakers").status_code == 401
    assert client.post("/admin/simulate/openai/fail").status_code == 401
    assert client.post("/admin/cache/clear").status_code == 401

    headers = {"X-Admin-Key": "super-secret-admin"}
    assert client.get("/admin/auth/check", headers=headers).status_code == 200
    assert client.get("/debug/breakers", headers=headers).status_code == 200

    # Create a new team-a key via admin API, verify it works, then revoke it
    r_create = client.post(
        "/admin/keys",
        headers=headers,
        json={"team_id": "team-a", "name": "integration-key"},
    )
    assert r_create.status_code == 201
    created = r_create.json()
    new_secret = created["api_key"]
    key_id = created["record"]["key_id"]

    r_call = client.post(
        "/v1/chat/completions",
        headers={"Authorization": f"Bearer {new_secret}"},
        json={"model": "llama3", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r_call.status_code == 200

    assert client.post(f"/admin/keys/{key_id}/revoke", headers=headers).status_code == 200
    r_revoked = client.post(
        "/v1/chat/completions",
        headers={"Authorization": f"Bearer {new_secret}"},
        json={"model": "llama3", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r_revoked.status_code == 401

    # Budget reset & cache clear
    assert client.post("/admin/teams/team-a/budget/reset", headers=headers).status_code == 200
    assert client.post("/admin/cache/clear", headers=headers).status_code == 200


def test_default_providers_yaml_and_named_openai_providers():
    import asyncio
    from app.config import get_providers
    from app.models import ChatMessage
    from app.providers.base import ProviderError
    from app.providers.openai_provider import OpenAIProvider

    get_providers.cache_clear()
    cfg = get_providers()
    assert cfg.known_providers() == ["gemini", "groq", "ollama"]
    assert cfg.routing.fallback_chain == ["groq-capable", "gemini-flash", "llama3.2"]
    assert cfg.model_by_name("llama3.2").upstream_model == "llama3.2:latest"

    groq = OpenAIProvider(None, name="groq", env_var_name="GROQ_API_KEY")
    assert groq.name == "groq"
    try:
        asyncio.run(groq.complete("openai/gpt-oss-20b", [ChatMessage(role="user", content="hi")]))
        assert False, "Expected ProviderError when unconfigured"
    except ProviderError as exc:
        assert "GROQ_API_KEY" in str(exc)

