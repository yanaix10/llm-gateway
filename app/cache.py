"""Exact-match response cache for repeated prompts.

Hashes (model, messages, temperature, max_tokens) and caches successful
completions (both non-streamed and streamed) in Redis with a configurable TTL
and hit/miss/cost-saved telemetry.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass

from redis.asyncio import Redis

from app.models import ChatMessage


@dataclass
class CachedCompletion:
    content: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    model_used: str | None = None
    provider: str | None = None
    cost_saved_usd: float = 0.0


def cache_key(
    model: str,
    messages: list[ChatMessage],
    temperature: float = 1.0,
    max_tokens: int | None = None,
) -> str:
    payload = json.dumps(
        {
            "model": model,
            "messages": [m.model_dump() for m in messages],
            "temperature": round(float(temperature), 4),
            "max_tokens": max_tokens,
        },
        sort_keys=True,
    )
    digest = hashlib.sha256(payload.encode()).hexdigest()
    return f"cache:entry:{digest}"


class ResponseCache:
    def __init__(self, redis: Redis, ttl_seconds: int):
        self._redis = redis
        self._ttl = ttl_seconds

    async def get_entry(
        self,
        model: str,
        messages: list[ChatMessage],
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> CachedCompletion | None:
        raw = await self._redis.get(cache_key(model, messages, temperature, max_tokens))
        if raw is None:
            await self._redis.incr("cache:stats:misses")
            return None
        await self._redis.incr("cache:stats:hits")
        try:
            data = json.loads(raw)
            if isinstance(data, dict) and "content" in data:
                entry = CachedCompletion(
                    content=str(data["content"]),
                    prompt_tokens=int(data.get("prompt_tokens", 0)),
                    completion_tokens=int(data.get("completion_tokens", 0)),
                    model_used=data.get("model_used"),
                    provider=data.get("provider"),
                    cost_saved_usd=float(data.get("cost_saved_usd", 0.0)),
                )
                if entry.cost_saved_usd > 0:
                    await self._redis.incrbyfloat("cache:stats:saved_usd", entry.cost_saved_usd)
                return entry
        except (ValueError, TypeError):
            pass
        return CachedCompletion(content=str(raw))

    async def get(
        self,
        model: str,
        messages: list[ChatMessage],
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> str | None:
        entry = await self.get_entry(model, messages, temperature, max_tokens)
        return entry.content if entry is not None else None

    async def set_entry(
        self,
        model: str,
        messages: list[ChatMessage],
        entry: CachedCompletion,
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> None:
        payload = json.dumps(
            {
                "content": entry.content,
                "prompt_tokens": entry.prompt_tokens,
                "completion_tokens": entry.completion_tokens,
                "model_used": entry.model_used,
                "provider": entry.provider,
                "cost_saved_usd": entry.cost_saved_usd,
            }
        )
        await self._redis.set(
            cache_key(model, messages, temperature, max_tokens),
            payload,
            ex=self._ttl,
        )

    async def set(
        self,
        model: str,
        messages: list[ChatMessage],
        content: str,
        temperature: float = 1.0,
        max_tokens: int | None = None,
    ) -> None:
        await self.set_entry(
            model,
            messages,
            CachedCompletion(content=content),
            temperature=temperature,
            max_tokens=max_tokens,
        )

    async def stats(self) -> dict:
        hits_raw, misses_raw, saved_raw = await self._redis.mget(
            "cache:stats:hits", "cache:stats:misses", "cache:stats:saved_usd"
        )
        hits = int(hits_raw or 0)
        misses = int(misses_raw or 0)
        total = hits + misses
        entries = 0
        async for _ in self._redis.scan_iter(match="cache:entry:*", count=200):
            entries += 1
        return {
            "enabled": True,
            "ttl_seconds": self._ttl,
            "hits": hits,
            "misses": misses,
            "hit_rate_pct": round((hits / total) * 100, 1) if total > 0 else 0.0,
            "saved_usd": round(float(saved_raw or 0.0), 6),
            "entries": entries,
        }

    async def clear(self) -> int:
        keys = [k async for k in self._redis.scan_iter(match="cache:entry:*", count=200)]
        deleted = 0
        if keys:
            deleted = int(await self._redis.delete(*keys))
        await self._redis.delete("cache:stats:hits", "cache:stats:misses", "cache:stats:saved_usd")
        return deleted
