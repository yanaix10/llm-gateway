"""Redis-backed token-bucket rate limiter shared across gateway instances."""
from __future__ import annotations

import time

from redis.asyncio import Redis

# Atomic refill-and-consume token bucket script.
_TOKEN_BUCKET_LUA = """
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])  -- tokens per second
local now = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + elapsed * refill_rate)

local allowed = 0
if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
end

redis.call('HMSET', key, 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', key, 3600)

return {allowed, tokens}
"""


class RateLimiter:
    def __init__(self, redis: Redis):
        self._redis = redis
        self._script = redis.register_script(_TOKEN_BUCKET_LUA)

    async def allow(self, team_id: str, capacity: int, rpm: int, cost: int = 1) -> bool:
        """Return True if `team_id` has a token to spend right now.

        `capacity` is the bucket size (how big a burst is allowed); `rpm` is
        the refill rate in requests per minute.
        """
        refill_rate = rpm / 60.0
        key = f"ratelimit:{team_id}"
        allowed, _tokens_left = await self._script(
            keys=[key],
            args=[capacity, refill_rate, time.time(), cost],
        )
        return bool(allowed)

    async def peek(self, team_id: str, capacity: int, rpm: int) -> dict[str, float]:
        """Non-mutating read of current bucket tokens for observability."""
        key = f"ratelimit:{team_id}"
        raw_tokens, raw_ts = await self._redis.hmget(key, "tokens", "ts")
        if raw_tokens is None or raw_ts is None:
            return {"tokens": float(capacity), "capacity": float(capacity)}
        tokens = float(raw_tokens)
        ts = float(raw_ts)
        elapsed = max(0.0, time.time() - ts)
        refill_rate = rpm / 60.0
        current = min(float(capacity), tokens + elapsed * refill_rate)
        return {"tokens": round(current, 1), "capacity": float(capacity)}
