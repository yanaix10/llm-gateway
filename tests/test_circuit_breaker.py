"""Unit tests for CircuitBreaker closed, open, and half-open state transitions."""
import time

from app.circuit_breaker import BreakerState, CircuitBreaker


def test_starts_closed():
    cb = CircuitBreaker(failure_threshold=3, reset_timeout_seconds=10)
    assert cb.state == BreakerState.CLOSED
    assert cb.allow_request() is True


def test_opens_after_threshold_failures():
    cb = CircuitBreaker(failure_threshold=3, reset_timeout_seconds=10)
    cb.record_failure()
    cb.record_failure()
    assert cb.state == BreakerState.CLOSED  # not yet at threshold
    cb.record_failure()
    assert cb.state == BreakerState.OPEN
    assert cb.allow_request() is False


def test_half_opens_after_cooldown_then_closes_on_success():
    cb = CircuitBreaker(failure_threshold=1, reset_timeout_seconds=0.05)
    cb.record_failure()
    assert cb.state == BreakerState.OPEN
    time.sleep(0.06)  # past the cooldown window
    assert cb.state == BreakerState.HALF_OPEN
    assert cb.allow_request() is True
    cb.record_success()
    assert cb.state == BreakerState.CLOSED


def test_half_open_trial_failure_reopens():
    cb = CircuitBreaker(failure_threshold=1, reset_timeout_seconds=0.05)
    cb.record_failure()
    assert cb.state == BreakerState.OPEN
    time.sleep(0.06)
    assert cb.state == BreakerState.HALF_OPEN
    cb.record_failure()
    assert cb.state == BreakerState.OPEN
