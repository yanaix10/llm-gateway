"""Per-provider in-process circuit breaker (closed, open, half-open)."""
from __future__ import annotations

import time
from enum import Enum


class BreakerState(str, Enum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


class CircuitBreaker:
    def __init__(self, failure_threshold: int = 5, reset_timeout_seconds: float = 30):
        self.failure_threshold = failure_threshold
        self.reset_timeout_seconds = reset_timeout_seconds
        self._failures = 0
        self._state = BreakerState.CLOSED
        self._opened_at: float | None = None
        self._total_trips = 0
        self._last_error: str | None = None
        self._last_changed_at: float = time.time()

    @property
    def state(self) -> BreakerState:
        if self._state is BreakerState.OPEN and self._opened_at is not None:
            if time.time() - self._opened_at >= self.reset_timeout_seconds:
                self._state = BreakerState.HALF_OPEN
                self._last_changed_at = time.time()
        return self._state

    @property
    def failures(self) -> int:
        return self._failures

    def cooldown_remaining_seconds(self) -> float:
        if self.state is not BreakerState.OPEN or self._opened_at is None:
            return 0.0
        remaining = self.reset_timeout_seconds - (time.time() - self._opened_at)
        return round(max(0.0, remaining), 1)

    def allow_request(self) -> bool:
        """Whether a call is allowed through right now."""
        return self.state in (BreakerState.CLOSED, BreakerState.HALF_OPEN)

    def record_success(self) -> None:
        self._failures = 0
        if self._state is not BreakerState.CLOSED:
            self._last_changed_at = time.time()
        self._state = BreakerState.CLOSED
        self._opened_at = None
        self._last_error = None

    def record_failure(self, error: str | None = None) -> None:
        self._failures += 1
        if error:
            self._last_error = error[:240]
        if self.state is BreakerState.HALF_OPEN:
            # Re-open immediately if the half-open probe fails.
            self._state = BreakerState.OPEN
            self._opened_at = time.time()
            self._total_trips += 1
            self._last_changed_at = self._opened_at
        elif self._failures >= self.failure_threshold:
            if self._state is not BreakerState.OPEN:
                self._total_trips += 1
            self._state = BreakerState.OPEN
            self._opened_at = time.time()
            self._last_changed_at = self._opened_at

    def force_open(self) -> None:
        """Manually trip the breaker open without waiting for upstream errors."""
        self._failures = self.failure_threshold
        if self._state is not BreakerState.OPEN:
            self._total_trips += 1
        self._state = BreakerState.OPEN
        self._opened_at = time.time()
        self._last_changed_at = self._opened_at
        self._last_error = "Manual circuit breaker override via admin control"

    def force_close(self) -> None:
        """Manually close/reset the circuit breaker to healthy."""
        self.record_success()

    def details(self) -> dict:
        state_val = self.state.value
        return {
            "state": state_val,
            "failures": self._failures,
            "failure_threshold": self.failure_threshold,
            "reset_timeout_seconds": self.reset_timeout_seconds,
            "cooldown_remaining_seconds": self.cooldown_remaining_seconds(),
            "total_trips": self._total_trips,
            "last_error": self._last_error,
            "last_changed_at": self._last_changed_at,
        }


class BreakerRegistry:
    """One breaker per provider, created lazily on first use."""

    def __init__(self, failure_threshold: int, reset_timeout_seconds: float):
        self._failure_threshold = failure_threshold
        self._reset_timeout_seconds = reset_timeout_seconds
        self._breakers: dict[str, CircuitBreaker] = {}

    def get(self, provider: str) -> CircuitBreaker:
        if provider not in self._breakers:
            self._breakers[provider] = CircuitBreaker(
                self._failure_threshold, self._reset_timeout_seconds
            )
        return self._breakers[provider]

    def snapshot(self) -> dict[str, str]:
        """Return current breaker states keyed by provider name."""
        return {name: cb.state.value for name, cb in self._breakers.items()}

    def detailed_snapshot(self, providers: list[str] | None = None) -> dict[str, dict]:
        names = sorted(set(self._breakers.keys()) | set(providers or []))
        return {name: self.get(name).details() for name in names}
