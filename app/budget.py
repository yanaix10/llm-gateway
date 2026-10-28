"""Per-team spend tracking backed by Redis with window-based key expiration."""
from __future__ import annotations

from redis.asyncio import Redis


class BudgetExceeded(Exception):
    def __init__(self, team_id: str, spent: float, cap: float):
        self.team_id = team_id
        self.spent = spent
        self.cap = cap
        super().__init__(f"Team '{team_id}' is over budget: ${spent:.4f} / ${cap:.2f}")


class BudgetTracker:
    def __init__(self, redis: Redis):
        self._redis = redis

    def _key(self, team_id: str) -> str:
        return f"budget:{team_id}"

    async def spent(self, team_id: str) -> float:
        raw = await self._redis.get(self._key(team_id))
        return float(raw) if raw is not None else 0.0

    async def ttl_seconds(self, team_id: str) -> int:
        ttl = await self._redis.ttl(self._key(team_id))
        return max(0, int(ttl)) if ttl is not None and ttl > 0 else 0

    async def check(self, team_id: str, cap_usd: float) -> None:
        """Raise BudgetExceeded if the team has reached its cap for the current window."""
        spent = await self.spent(team_id)
        if spent >= cap_usd:
            raise BudgetExceeded(team_id, spent, cap_usd)

    async def record_spend(self, team_id: str, amount_usd: float, window_seconds: int) -> float:
        """Increment the team's spend counter and set the window TTL on first write."""
        key = self._key(team_id)
        if amount_usd <= 0:
            return await self.spent(team_id)
        new_total = await self._redis.incrbyfloat(key, amount_usd)
        ttl = await self._redis.ttl(key)
        if ttl == -1:
            await self._redis.expire(key, window_seconds)
        return float(new_total)

    async def reset(self, team_id: str) -> None:
        await self._redis.delete(self._key(team_id))
