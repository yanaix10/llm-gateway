"""FastAPI entrypoint: wires config, providers, rate limiter, budget,
breakers, hashed key store, and the router together, and exposes the gateway's
HTTP/WebSocket surface.

    uvicorn app.main:app --reload
"""
from __future__ import annotations

import json
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from redis.asyncio import Redis

from app.activity import ActivityLog
from app.admin import router as admin_router
from app.auth import ApiKeyStore, require_admin, resolve_team
from app.budget import BudgetExceeded, BudgetTracker
from app.cache import ResponseCache
from app.circuit_breaker import BreakerRegistry
from app.config import get_providers, get_settings
from app.logging_utils import configure_logging, log_request, redact_text
from app.metrics import (
    ACTIVE_STREAMS,
    metrics_endpoint,
    setup_tracing,
    sync_breaker_gauges,
    sync_budget_gauges,
)
from app.models import (
    ChatCompletionRequest,
    ChatCompletionResponse,
    ChatMessage,
    ModelCard,
    ModelListResponse,
    Usage,
)
from app.providers.anthropic_provider import AnthropicProvider
from app.providers.ollama_provider import OllamaProvider
from app.providers.openai_provider import OpenAIProvider
from app.rate_limiter import RateLimiter
from app.router import (
    AllProvidersFailed,
    GatewayRouter,
    RateLimitExceeded,
    UnknownModelError,
)

settings = get_settings()
config = get_providers()
logger = configure_logging(settings.log_level)


@asynccontextmanager
async def lifespan(app: FastAPI):
    redis = Redis.from_url(settings.redis_url, decode_responses=True)
    key_store = ApiKeyStore(redis)
    await key_store.seed_defaults(settings.parsed_extra_api_keys())

    res = config.resilience
    providers = {
        "groq": OpenAIProvider(
            settings.groq_api_key,
            base_url=settings.groq_base_url,
            timeout=res.timeout_seconds,
            name="groq",
            env_var_name="GROQ_API_KEY",
        ),
        "gemini": OpenAIProvider(
            settings.gemini_api_key,
            base_url=settings.gemini_base_url,
            timeout=res.timeout_seconds,
            name="gemini",
            env_var_name="GEMINI_API_KEY",
        ),
        "openai": OpenAIProvider(
            settings.openai_api_key,
            base_url=settings.openai_base_url,
            timeout=res.timeout_seconds,
            name="openai",
            env_var_name="OPENAI_API_KEY",
        ),
        "anthropic": AnthropicProvider(
            settings.anthropic_api_key,
            base_url=settings.anthropic_base_url,
            timeout=res.timeout_seconds,
        ),
        "ollama": OllamaProvider(
            settings.ollama_base_url,
            timeout=res.timeout_seconds,
            max_connections=res.max_connections,
            max_keepalive_connections=res.max_keepalive_connections,
        ),
    }
    breakers = BreakerRegistry(
        config.circuit_breaker.failure_threshold,
        config.circuit_breaker.reset_timeout_seconds,
    )
    for provider_name in config.known_providers():
        breakers.get(provider_name)
    sync_breaker_gauges(breakers.snapshot())

    cache = ResponseCache(redis, config.cache.ttl_seconds) if config.cache.enabled else None
    budget_tracker = BudgetTracker(redis)
    activity = ActivityLog()

    app.state.settings = settings
    app.state.gateway_config = config
    app.state.providers = providers
    app.state.key_store = key_store
    app.state.breakers = breakers
    app.state.budget_tracker = budget_tracker
    app.state.cache = cache
    app.state.activity = activity
    app.state.redis = redis
    app.state.started_at = time.time()
    app.state.router = GatewayRouter(
        config=config,
        providers=providers,
        rate_limiter=RateLimiter(redis),
        budget=budget_tracker,
        breakers=breakers,
        cache=cache,
    )
    try:
        yield
    finally:
        for provider in providers.values():
            await provider.aclose()
        await redis.aclose()


app = FastAPI(title="LLM Gateway", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.parsed_cors_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "X-Gateway-Request-Id",
        "X-Gateway-Model",
        "X-Gateway-Provider",
        "X-Gateway-Fallback",
        "X-Gateway-Cache",
        "X-Gateway-Routing-Reason",
    ],
)
setup_tracing(
    app,
    otlp_endpoint=settings.otel_exporter_otlp_endpoint,
    console_traces=settings.otel_console_traces,
)
app.include_router(admin_router)
_frontend_dist = Path("frontend/dist")
_dashboard_dir = _frontend_dist if (_frontend_dist / "index.html").is_file() else Path("dashboard")
app.mount("/dashboard", StaticFiles(directory=str(_dashboard_dir), html=True), name="dashboard")


@app.get("/", include_in_schema=False)
async def root_redirect():
    return RedirectResponse(url="/dashboard/")


@app.get("/healthz")
@app.get("/health")
async def healthz():
    return {"status": "ok"}


@app.get("/readyz")
async def readyz(request: Request):
    redis: Redis = request.app.state.redis
    try:
        await redis.ping()
        redis_ok = True
    except Exception:
        redis_ok = False

    cfg = getattr(request.app.state, "gateway_config", None) or config
    providers_map = getattr(request.app.state, "providers", {})
    providers_cfg = {}
    for name in cfg.known_providers():
        prov = providers_map.get(name)
        if name == "ollama":
            providers_cfg[name] = bool((settings.ollama_base_url or "").strip())
        elif prov is not None and hasattr(prov, "_configured"):
            providers_cfg[name] = bool(prov._configured)
        else:
            providers_cfg[name] = prov is not None
    payload = {
        "status": "ready" if redis_ok else "degraded",
        "redis": "ok" if redis_ok else "unreachable",
        "providers_configured": providers_cfg,
    }
    return JSONResponse(
        content=payload,
        status_code=status.HTTP_200_OK if redis_ok else status.HTTP_503_SERVICE_UNAVAILABLE,
    )


@app.get("/metrics")
async def metrics(request: Request):
    breakers = getattr(request.app.state, "breakers", None)
    if breakers is not None:
        sync_breaker_gauges(breakers.snapshot())
    budget = getattr(request.app.state, "budget_tracker", None)
    cfg = getattr(request.app.state, "gateway_config", None)
    if budget is not None and cfg is not None:
        for team_id, team_cfg in cfg.teams.items():
            try:
                spent = await budget.spent(team_id)
                sync_budget_gauges(team_id, spent, team_cfg.budget_usd)
            except Exception:
                pass
    return metrics_endpoint()


@app.get("/debug/breakers")
async def breaker_states(request: Request, _: None = Depends(require_admin)):
    return request.app.state.breakers.snapshot()


@app.get("/v1/models", response_model=ModelListResponse)
async def list_models(request: Request):
    cfg = request.app.state.gateway_config
    cards = [
        ModelCard(
            id="auto",
            owned_by="llm-gateway",
            role="smart-router",
        )
    ]
    for m in cfg.models:
        cards.append(
            ModelCard(
                id=m.name,
                owned_by=m.provider,
                role=m.role,
                cost_per_1k_input=m.cost_per_1k_input,
                cost_per_1k_output=m.cost_per_1k_output,
            )
        )
    return ModelListResponse(data=cards)


@app.post("/v1/chat/completions")
async def chat_completions(
    body: ChatCompletionRequest,
    request: Request,
    response: Response,
    team_id: str = Depends(resolve_team),
):
    router: GatewayRouter = request.app.state.router
    activity: ActivityLog = request.app.state.activity
    request_id = f"req_{uuid.uuid4().hex[:12]}"
    start = time.perf_counter()

    try:
        router.validate_model(body.model)
    except UnknownModelError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    if body.stream:
        # Enforce budget & rate limit BEFORE starting SSE headers so 429 is returned cleanly.
        try:
            limit_timings = await router.enforce_limits(team_id)
        except BudgetExceeded as exc:
            activity.record(
                team_id,
                body.model,
                status="budget_exceeded",
                request_id=request_id,
                streamed=True,
                error=str(exc),
            )
            log_request(logger, request_id=request_id, team=team_id, event="budget_exceeded")
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, str(exc)) from exc
        except RateLimitExceeded as exc:
            activity.record(
                team_id,
                body.model,
                status="rate_limited",
                request_id=request_id,
                streamed=True,
                error=str(exc),
            )
            log_request(logger, request_id=request_id, team=team_id, event="rate_limited")
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, str(exc)) from exc

        completion_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
        created_ts = int(time.time())

        async def event_stream():
            ACTIVE_STREAMS.inc()
            final_ev = None
            try:
                async for ev in router.stream_events(
                    team_id,
                    body.model,
                    body.messages,
                    temperature=body.temperature,
                    max_tokens=body.max_tokens,
                    enforce_limits=False,
                    limit_timings=limit_timings,
                ):
                    if ev.is_final:
                        final_ev = ev
                        latency_ms = round((time.perf_counter() - start) * 1000, 1)
                        trace_payload = {
                            "auth_ms": getattr(request.state, "auth_ms", 0.0),
                            **(ev.trace or {}),
                            "total_ms": latency_ms,
                        }
                        final_chunk = {
                            "id": completion_id,
                            "object": "chat.completion.chunk",
                            "created": created_ts,
                            "model": ev.model_used,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                            "usage": {
                                "prompt_tokens": ev.prompt_tokens,
                                "completion_tokens": ev.completion_tokens,
                                "total_tokens": ev.prompt_tokens + ev.completion_tokens,
                            },
                            "gateway_provider": ev.provider,
                            "gateway_fallback": ev.was_fallback,
                            "gateway_cache_hit": ev.was_cache_hit,
                            "gateway_routing_reason": ev.routing_reason,
                            "gateway_cost_usd": ev.cost_usd,
                            "gateway_trace": trace_payload,
                        }
                        yield f"data: {json.dumps(final_chunk)}\n\n"
                    elif ev.delta:
                        payload = {
                            "id": completion_id,
                            "object": "chat.completion.chunk",
                            "created": created_ts,
                            "model": ev.model_used,
                            "choices": [
                                {"index": 0, "delta": {"content": ev.delta}, "finish_reason": None}
                            ],
                        }
                        yield f"data: {json.dumps(payload)}\n\n"
                yield "data: [DONE]\n\n"

                if final_ev is not None:
                    latency_ms = round((time.perf_counter() - start) * 1000, 1)
                    trace_payload = {
                        "auth_ms": getattr(request.state, "auth_ms", 0.0),
                        **(final_ev.trace or {}),
                        "total_ms": latency_ms,
                    }
                    status_label = (
                        "cache_hit"
                        if final_ev.was_cache_hit
                        else ("fallback" if final_ev.was_fallback else "ok")
                    )
                    activity.record(
                        team_id,
                        body.model,
                        status=status_label,
                        model_used=final_ev.model_used,
                        provider=final_ev.provider,
                        latency_ms=latency_ms,
                        cost_usd=final_ev.cost_usd,
                        request_id=request_id,
                        routing_reason=final_ev.routing_reason,
                        prompt_tokens=final_ev.prompt_tokens,
                        completion_tokens=final_ev.completion_tokens,
                        cost_saved_usd=final_ev.cost_saved_usd,
                        streamed=True,
                        trace=trace_payload,
                    )
                    log_request(
                        logger,
                        request_id=request_id,
                        team=team_id,
                        model=final_ev.model_used,
                        provider=final_ev.provider,
                        fallback=final_ev.was_fallback,
                        cache_hit=final_ev.was_cache_hit,
                        streamed=True,
                        latency_ms=latency_ms,
                        cost_usd=final_ev.cost_usd,
                    )
            except AllProvidersFailed as exc:
                safe_err = redact_text(str(exc))
                activity.record(
                    team_id,
                    body.model,
                    status="error",
                    latency_ms=round((time.perf_counter() - start) * 1000, 1),
                    request_id=request_id,
                    streamed=True,
                    error=safe_err,
                )
                log_request(logger, request_id=request_id, team=team_id, event="all_providers_failed")
                yield f"data: {json.dumps({'error': {'message': safe_err, 'type': 'gateway_error'}})}\n\n"
            finally:
                ACTIVE_STREAMS.dec()

        return StreamingResponse(
            event_stream(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
                "X-Gateway-Request-Id": request_id,
            },
        )

    try:
        outcome = await router.complete(
            team_id,
            body.model,
            body.messages,
            temperature=body.temperature,
            max_tokens=body.max_tokens,
        )
    except BudgetExceeded as exc:
        activity.record(
            team_id,
            body.model,
            status="budget_exceeded",
            request_id=request_id,
            error=str(exc),
        )
        log_request(logger, request_id=request_id, team=team_id, event="budget_exceeded")
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, str(exc)) from exc
    except RateLimitExceeded as exc:
        activity.record(
            team_id,
            body.model,
            status="rate_limited",
            request_id=request_id,
            error=str(exc),
        )
        log_request(logger, request_id=request_id, team=team_id, event="rate_limited")
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, str(exc)) from exc
    except AllProvidersFailed as exc:
        safe_err = redact_text(str(exc))
        activity.record(
            team_id,
            body.model,
            status="error",
            latency_ms=round((time.perf_counter() - start) * 1000, 1),
            request_id=request_id,
            error=safe_err,
        )
        log_request(logger, request_id=request_id, team=team_id, event="all_providers_failed")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, safe_err) from exc

    latency_ms = round((time.perf_counter() - start) * 1000, 1)
    trace_payload = {
        "auth_ms": getattr(request.state, "auth_ms", 0.0),
        **(outcome.trace or {}),
        "total_ms": latency_ms,
    }
    status_label = (
        "cache_hit" if outcome.was_cache_hit else ("fallback" if outcome.was_fallback else "ok")
    )
    activity.record(
        team_id,
        body.model,
        status=status_label,
        model_used=outcome.model_used,
        provider=outcome.provider,
        latency_ms=latency_ms,
        cost_usd=outcome.cost_usd,
        request_id=request_id,
        routing_reason=outcome.routing_reason,
        prompt_tokens=outcome.result.prompt_tokens,
        completion_tokens=outcome.result.completion_tokens,
        cost_saved_usd=outcome.cost_saved_usd,
        streamed=False,
        trace=trace_payload,
    )
    log_request(
        logger,
        request_id=request_id,
        team=team_id,
        model=outcome.model_used,
        provider=outcome.provider,
        fallback=outcome.was_fallback,
        cache_hit=outcome.was_cache_hit,
        routing_reason=outcome.routing_reason,
        latency_ms=latency_ms,
        cost_usd=outcome.cost_usd,
    )

    response.headers["X-Gateway-Request-Id"] = request_id
    response.headers["X-Gateway-Model"] = outcome.model_used
    response.headers["X-Gateway-Provider"] = outcome.provider
    response.headers["X-Gateway-Fallback"] = str(outcome.was_fallback).lower()
    response.headers["X-Gateway-Cache"] = "hit" if outcome.was_cache_hit else "miss"
    response.headers["X-Gateway-Routing-Reason"] = outcome.routing_reason

    return ChatCompletionResponse(
        model=outcome.model_used,
        gateway_provider=outcome.provider,
        gateway_fallback=outcome.was_fallback,
        gateway_cache_hit=outcome.was_cache_hit,
        gateway_routing_reason=outcome.routing_reason,
        gateway_cost_usd=outcome.cost_usd,
        gateway_trace=trace_payload,
        choices=[
            {
                "message": ChatMessage(role="assistant", content=outcome.result.content),
            }
        ],
        usage=Usage(
            prompt_tokens=outcome.result.prompt_tokens,
            completion_tokens=outcome.result.completion_tokens,
            total_tokens=outcome.result.prompt_tokens + outcome.result.completion_tokens,
        ),
    )
