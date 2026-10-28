"""Admin/dashboard API.

- GET  /admin/state                          snapshot for the dashboard
- GET  /admin/config                         sanitized gateway config (never secrets)
- GET  /admin/auth/check                     verify admin credentials
- GET  /admin/keys                           list hashed API keys (metadata + prefix only)
- POST /admin/keys                           issue a new API key (returns secret once)
- POST /admin/keys/{key_id}/revoke           revoke an API key
- POST /admin/keys/{key_id}/restore          restore a revoked API key
- POST /admin/cache/clear                    flush response cache & reset cache counters
- POST /admin/teams/{team_id}/budget/reset   reset a team's spend counter in Redis
- POST /admin/simulate/{provider}/fail       manual override: trip a breaker on demand
- POST /admin/simulate/{provider}/recover    manual override: reset it
- WS   /ws/admin                             pushes /admin/state snapshot once a second
"""
from __future__ import annotations

import asyncio
import time

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from pydantic import BaseModel, Field
from starlette.applications import Starlette

from app.auth import is_admin_authorized, require_admin
from app.metrics import sync_breaker_gauges, sync_budget_gauges

router = APIRouter()


class CreateKeyRequest(BaseModel):
    team_id: str
    name: str = Field(default="API Key", min_length=1, max_length=64)


async def _require_read_if_private(request: Request) -> None:
    settings = getattr(request.app.state, "settings", None)
    if settings is None or settings.admin_public_read or not settings.admin_api_key:
        return
    auth = request.headers.get("authorization")
    x_admin = request.headers.get("x-admin-key")
    if not is_admin_authorized(settings, authorization=auth, x_admin_key=x_admin):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Admin authentication required")


async def build_state(app: Starlette) -> dict:
    config = app.state.gateway_config
    activity = app.state.activity
    breakers = app.state.breakers
    budget = app.state.budget_tracker
    rate_limiter = app.state.router._rate_limiter
    cache = getattr(app.state, "cache", None)
    settings = getattr(app.state, "settings", None)
    started_at = getattr(app.state, "started_at", time.time())

    teams = {}
    for team_id, team_cfg in config.teams.items():
        spent = round(await budget.spent(team_id), 4)
        bucket = await rate_limiter.peek(team_id, capacity=team_cfg.rpm_limit, rpm=team_cfg.rpm_limit)
        sync_budget_gauges(team_id, spent, team_cfg.budget_usd)
        teams[team_id] = {
            "spent_usd": spent,
            "cap_usd": team_cfg.budget_usd,
            "budget_window": team_cfg.budget_window,
            "budget_ttl_seconds": await budget.ttl_seconds(team_id),
            "rpm_limit": team_cfg.rpm_limit,
            "tokens_available": bucket["tokens"],
            "tokens_capacity": bucket["capacity"],
        }

    providers = config.known_providers()
    breaker_snap = {p: breakers.get(p).state.value for p in providers}
    sync_breaker_gauges(breaker_snap)

    if cache is not None:
        cache_stats = await cache.stats()
    else:
        cache_stats = {
            "enabled": False,
            "ttl_seconds": 0,
            "hits": 0,
            "misses": 0,
            "hit_rate_pct": 0.0,
            "saved_usd": 0.0,
            "entries": 0,
        }

    return {
        "teams": teams,
        "breakers": breaker_snap,
        "breaker_details": breakers.detailed_snapshot(providers),
        "totals": activity.totals,
        "status_breakdown": activity.status_breakdown(),
        "latency_ms": activity.latency_percentiles(),
        "recent_activity": activity.recent(50),
        "cache_stats": cache_stats,
        "provider_stats": activity.provider_stats(providers),
        "routing": {
            "default_model": config.routing.default_model,
            "fallback_chain": config.routing.fallback_chain,
            "smart_routing": config.routing.smart_routing.model_dump(),
        },
        "models": [m.model_dump() for m in config.models],
        "auth": {
            "admin_auth_required": bool(settings and (settings.admin_api_key or "").strip()),
            "admin_public_read": bool(settings.admin_public_read) if settings else True,
        },
        "uptime_seconds": round(max(0.0, time.time() - started_at), 1),
    }


def _valid_provider_or_404(app: Starlette, provider: str) -> None:
    valid = set(app.state.gateway_config.known_providers())
    if provider not in valid:
        raise HTTPException(404, f"Unknown provider '{provider}' (known: {sorted(valid)})")


@router.get("/admin/state")
async def admin_state(request: Request, _: None = Depends(_require_read_if_private)):
    return await build_state(request.app)


@router.get("/admin/config")
async def admin_config(request: Request, _: None = Depends(_require_read_if_private)):
    config = request.app.state.gateway_config
    return {
        "teams": {k: v.model_dump() for k, v in config.teams.items()},
        "models": [m.model_dump() for m in config.models],
        "routing": config.routing.model_dump(),
        "circuit_breaker": config.circuit_breaker.model_dump(),
        "resilience": config.resilience.model_dump(),
        "cache": config.cache.model_dump(),
    }


@router.get("/admin/auth/check")
async def admin_auth_check(_: None = Depends(require_admin)):
    return {"authorized": True}


@router.get("/admin/keys")
async def list_keys(request: Request, _: None = Depends(_require_read_if_private)):
    key_store = request.app.state.key_store
    records = await key_store.list_keys()
    return {"keys": [r.to_dict() for r in records]}


@router.post("/admin/keys", status_code=status.HTTP_201_CREATED)
async def create_key(
    body: CreateKeyRequest,
    request: Request,
    _: None = Depends(require_admin),
):
    config = request.app.state.gateway_config
    if body.team_id not in config.teams:
        raise HTTPException(404, f"Unknown team '{body.team_id}'")
    raw_key, record = await request.app.state.key_store.create_key(body.team_id, body.name)
    return {"api_key": raw_key, "record": record.to_dict()}


@router.post("/admin/keys/{key_id}/revoke")
async def revoke_key(
    key_id: str,
    request: Request,
    _: None = Depends(require_admin),
):
    record = await request.app.state.key_store.set_revoked(key_id, True)
    if record is None:
        raise HTTPException(404, f"Unknown key '{key_id}'")
    return {"record": record.to_dict()}


@router.post("/admin/keys/{key_id}/restore")
async def restore_key(
    key_id: str,
    request: Request,
    _: None = Depends(require_admin),
):
    record = await request.app.state.key_store.set_revoked(key_id, False)
    if record is None:
        raise HTTPException(404, f"Unknown key '{key_id}'")
    return {"record": record.to_dict()}


@router.post("/admin/cache/clear")
async def clear_cache(request: Request, _: None = Depends(require_admin)):
    cache = getattr(request.app.state, "cache", None)
    if cache is None:
        return {"cleared": 0, "enabled": False}
    deleted = await cache.clear()
    return {"cleared": deleted, "enabled": True}


@router.post("/admin/teams/{team_id}/budget/reset")
async def reset_team_budget(
    team_id: str,
    request: Request,
    _: None = Depends(require_admin),
):
    config = request.app.state.gateway_config
    if team_id not in config.teams:
        raise HTTPException(404, f"Unknown team '{team_id}'")
    await request.app.state.budget_tracker.reset(team_id)
    sync_budget_gauges(team_id, 0.0, config.teams[team_id].budget_usd)
    return {"team_id": team_id, "spent_usd": 0.0}


@router.post("/admin/simulate/{provider}/fail")
async def simulate_fail(
    provider: str,
    request: Request,
    _: None = Depends(require_admin),
):
    _valid_provider_or_404(request.app, provider)
    breaker = request.app.state.breakers.get(provider)
    breaker.force_open()
    sync_breaker_gauges(request.app.state.breakers.snapshot())
    return {"provider": provider, "state": breaker.state.value}


@router.post("/admin/simulate/{provider}/recover")
async def simulate_recover(
    provider: str,
    request: Request,
    _: None = Depends(require_admin),
):
    _valid_provider_or_404(request.app, provider)
    breaker = request.app.state.breakers.get(provider)
    breaker.force_close()
    sync_breaker_gauges(request.app.state.breakers.snapshot())
    return {"provider": provider, "state": breaker.state.value}


@router.websocket("/ws/admin")
async def admin_ws(websocket: WebSocket):
    settings = getattr(websocket.app.state, "settings", None)
    if settings and settings.admin_api_key and not settings.admin_public_read:
        query_key = websocket.query_params.get("admin_key")
        auth = websocket.headers.get("authorization")
        x_admin = websocket.headers.get("x-admin-key")
        if not is_admin_authorized(settings, authorization=auth, x_admin_key=x_admin, query_key=query_key):
            await websocket.close(code=1008)
            return

    await websocket.accept()
    try:
        while True:
            await websocket.send_json(await build_state(websocket.app))
            await asyncio.sleep(1.0)
    except WebSocketDisconnect:
        pass
