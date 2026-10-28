"""API-key authentication and admin authorization.

Keys are stored in Redis as SHA-256 hashes (never plaintext) with runtime
issuance, prefix listing, revocation, and restoration across instances.
Default development keys are seeded idempotently on startup.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
import uuid
from dataclasses import asdict, dataclass

from fastapi import Header, HTTPException, Request, status
from redis.asyncio import Redis

from app.config import Settings

DEFAULT_DEMO_KEYS: dict[str, tuple[str, str]] = {
    "sk-team-a-demo": ("team-a", "Team A Demo Key"),
    "sk-team-b-demo": ("team-b", "Team B Demo Key"),
}


def hash_api_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def key_prefix(raw_key: str) -> str:
    if len(raw_key) <= 12:
        return raw_key[:4] + "..."
    return f"{raw_key[:10]}...{raw_key[-4:]}"


@dataclass
class ApiKeyRecord:
    key_id: str
    team_id: str
    name: str
    prefix: str
    created_at: float
    revoked: bool = False
    revoked_at: float | None = None
    last_used_at: float | None = None

    def to_dict(self) -> dict:
        return asdict(self)


class ApiKeyStore:
    """Redis-backed hashed API key registry."""

    def __init__(self, redis: Redis):
        self._redis = redis

    def _hash_key(self, digest: str) -> str:
        return f"apikeys:sha256:{digest}"

    def _id_key(self, key_id: str) -> str:
        return f"apikeys:id:{key_id}"

    async def seed_key(self, raw_key: str, team_id: str, name: str) -> ApiKeyRecord | None:
        digest = hash_api_key(raw_key)
        hash_redis_key = self._hash_key(digest)
        if await self._redis.exists(hash_redis_key):
            return None
        record = ApiKeyRecord(
            key_id=f"key_{uuid.uuid4().hex[:12]}",
            team_id=team_id,
            name=name,
            prefix=key_prefix(raw_key),
            created_at=round(time.time(), 3),
        )
        await self._save_record(digest, record)
        return record

    async def seed_defaults(self, extra_keys: dict[str, str] | None = None) -> None:
        for raw_key, (team_id, name) in DEFAULT_DEMO_KEYS.items():
            await self.seed_key(raw_key, team_id, name)
        if extra_keys:
            for raw_key, team_id in extra_keys.items():
                await self.seed_key(raw_key, team_id, f"Configured key ({team_id})")

    async def _save_record(self, digest: str, record: ApiKeyRecord) -> None:
        payload = json.dumps(record.to_dict())
        pipe = self._redis.pipeline()
        pipe.set(self._hash_key(digest), payload)
        pipe.set(self._id_key(record.key_id), digest)
        pipe.sadd("apikeys:ids", record.key_id)
        await pipe.execute()

    async def create_key(self, team_id: str, name: str) -> tuple[str, ApiKeyRecord]:
        raw_key = f"sk-{team_id}-{secrets.token_urlsafe(18)}"
        digest = hash_api_key(raw_key)
        record = ApiKeyRecord(
            key_id=f"key_{uuid.uuid4().hex[:12]}",
            team_id=team_id,
            name=name.strip() or f"{team_id} key",
            prefix=key_prefix(raw_key),
            created_at=round(time.time(), 3),
        )
        await self._save_record(digest, record)
        return raw_key, record

    async def resolve(self, raw_key: str) -> ApiKeyRecord | None:
        digest = hash_api_key(raw_key)
        raw_payload = await self._redis.get(self._hash_key(digest))
        if not raw_payload:
            return None
        record = ApiKeyRecord(**json.loads(raw_payload))
        if record.revoked:
            return None
        record.last_used_at = round(time.time(), 3)
        await self._redis.set(self._hash_key(digest), json.dumps(record.to_dict()))
        return record

    async def get_by_id(self, key_id: str) -> tuple[str, ApiKeyRecord] | None:
        digest = await self._redis.get(self._id_key(key_id))
        if not digest:
            return None
        raw_payload = await self._redis.get(self._hash_key(digest))
        if not raw_payload:
            return None
        return digest, ApiKeyRecord(**json.loads(raw_payload))

    async def set_revoked(self, key_id: str, revoked: bool) -> ApiKeyRecord | None:
        found = await self.get_by_id(key_id)
        if not found:
            return None
        digest, record = found
        record.revoked = revoked
        record.revoked_at = round(time.time(), 3) if revoked else None
        await self._redis.set(self._hash_key(digest), json.dumps(record.to_dict()))
        return record

    async def list_keys(self) -> list[ApiKeyRecord]:
        ids = sorted(await self._redis.smembers("apikeys:ids"))
        records: list[ApiKeyRecord] = []
        for key_id in ids:
            found = await self.get_by_id(key_id)
            if found:
                records.append(found[1])
        records.sort(key=lambda r: r.created_at)
        return records


async def resolve_team(request: Request, authorization: str = Header(...)) -> str:
    t0 = time.perf_counter()
    if not authorization.startswith("Bearer "):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing bearer token")
    key = authorization.removeprefix("Bearer ").strip()
    if not key:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing bearer token")

    key_store: ApiKeyStore | None = getattr(request.app.state, "key_store", None)
    if key_store is not None:
        record = await key_store.resolve(key)
        if record is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid or revoked API key")
        team = record.team_id
    else:
        demo = DEFAULT_DEMO_KEYS.get(key)
        if demo is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid API key")
        team = demo[0]

    config = getattr(request.app.state, "gateway_config", None)
    if config is not None and team not in config.teams:
        raise HTTPException(status.HTTP_403_FORBIDDEN, f"Unknown team '{team}'")
    request.state.auth_ms = round((time.perf_counter() - t0) * 1000, 2)
    return team


def is_admin_authorized(
    settings: Settings,
    authorization: str | None = None,
    x_admin_key: str | None = None,
    query_key: str | None = None,
) -> bool:
    configured = (settings.admin_api_key or "").strip()
    if not configured:
        return True
    candidates = [x_admin_key, query_key]
    if authorization and authorization.startswith("Bearer "):
        candidates.append(authorization.removeprefix("Bearer ").strip())
    for cand in candidates:
        if cand and hmac.compare_digest(cand.strip(), configured):
            return True
    return False


async def require_admin(
    request: Request,
    authorization: str | None = Header(default=None),
    x_admin_key: str | None = Header(default=None, alias="X-Admin-Key"),
) -> None:
    settings: Settings | None = getattr(request.app.state, "settings", None)
    if settings is None:
        return
    if not is_admin_authorized(settings, authorization=authorization, x_admin_key=x_admin_key):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Admin authentication required")
