"""Unit tests for the Redis Lua token-bucket rate limiter using fakeredis."""
import pytest

from app.rate_limiter import RateLimiter


@pytest.mark.asyncio
async def test_allows_up_to_capacity(redis_client):
    limiter = RateLimiter(redis_client)
    assert await limiter.allow("team-a", capacity=2, rpm=60) is True
    assert await limiter.allow("team-a", capacity=2, rpm=60) is True
    assert await limiter.allow("team-a", capacity=2, rpm=60) is False


@pytest.mark.asyncio
async def test_buckets_are_independent_per_team(redis_client):
    limiter = RateLimiter(redis_client)
    assert await limiter.allow("team-a", capacity=1, rpm=60) is True
    assert await limiter.allow("team-a", capacity=1, rpm=60) is False
    # Buckets are isolated per team.
    assert await limiter.allow("team-b", capacity=1, rpm=60) is True
