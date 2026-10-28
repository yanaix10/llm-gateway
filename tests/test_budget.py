"""Unit tests for budget tracking: spend accumulates, and a team at or
over its cap is rejected.
"""
import pytest

from app.budget import BudgetExceeded, BudgetTracker
from app.config import window_to_seconds


def test_window_to_seconds():
    assert window_to_seconds("30d") == 30 * 86400
    assert window_to_seconds("1h") == 3600


@pytest.mark.asyncio
async def test_spend_accumulates(redis_client):
    tracker = BudgetTracker(redis_client)
    await tracker.record_spend("team-a", 1.5, window_seconds=86400)
    await tracker.record_spend("team-a", 2.5, window_seconds=86400)
    assert await tracker.spent("team-a") == pytest.approx(4.0)


@pytest.mark.asyncio
async def test_check_raises_once_over_cap(redis_client):
    tracker = BudgetTracker(redis_client)
    await tracker.record_spend("team-a", 10.0, window_seconds=86400)
    with pytest.raises(BudgetExceeded):
        await tracker.check("team-a", cap_usd=5.0)


@pytest.mark.asyncio
async def test_check_passes_when_under_cap(redis_client):
    tracker = BudgetTracker(redis_client)
    await tracker.record_spend("team-a", 1.0, window_seconds=86400)
    await tracker.check("team-a", cap_usd=5.0)  # should not raise
