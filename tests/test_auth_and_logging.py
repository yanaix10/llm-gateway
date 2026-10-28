"""Tests for Redis-backed hashed API keys and secret/prompt log redaction."""
import json
import logging

import pytest

from app.auth import ApiKeyStore, hash_api_key
from app.logging_utils import JsonFormatter, log_request, redact_text, sanitize_log_fields


@pytest.mark.asyncio
async def test_api_key_store_hashes_keys_and_revokes(redis_client):
    store = ApiKeyStore(redis_client)
    await store.seed_defaults()

    # Demo key resolves cleanly
    rec = await store.resolve("sk-team-a-demo")
    assert rec is not None
    assert rec.team_id == "team-a"

    # Raw secret is never stored in Redis
    all_keys = [k async for k in redis_client.scan_iter("*")]
    assert all("sk-team-a-demo" not in k for k in all_keys)
    digest = hash_api_key("sk-team-a-demo")
    assert f"apikeys:sha256:{digest}" in all_keys

    # Create, use, revoke, restore
    raw_new, created = await store.create_key("team-b", "ci-runner")
    assert raw_new.startswith("sk-team-b-")
    assert (await store.resolve(raw_new)).team_id == "team-b"

    await store.set_revoked(created.key_id, True)
    assert await store.resolve(raw_new) is None

    await store.set_revoked(created.key_id, False)
    assert (await store.resolve(raw_new)).team_id == "team-b"

    listed = await store.list_keys()
    assert len(listed) == 3
    assert all(hasattr(item, "prefix") for item in listed)


def test_logging_redacts_api_keys_and_prompts():
    text = "Failed calling upstream with Bearer sk-live-abc123456 and sk-ant-secret9999"
    redacted = redact_text(text)
    assert "sk-live-abc123456" not in redacted
    assert "sk-ant-secret9999" not in redacted
    assert "[REDACTED]" in redacted

    sanitized = sanitize_log_fields(
        {
            "team": "team-a",
            "messages": [{"role": "user", "content": "my secret password"}],
            "api_key": "sk-1234567890",
            "error": "Authorization: Bearer sk-1234567890 failed",
        }
    )
    assert sanitized["team"] == "team-a"
    assert sanitized["messages"] == "[REDACTED]"
    assert sanitized["api_key"] == "[REDACTED]"
    assert "sk-1234567890" not in sanitized["error"]

    record = logging.LogRecord("llm_gateway", logging.INFO, "", 0, "request", (), None)
    record.fields = {"team": "team-a", "prompt": "top secret prompt", "latency_ms": 12.3}
    formatted = json.loads(JsonFormatter().format(record))
    assert formatted["prompt"] == "[REDACTED]"
    assert formatted["latency_ms"] == 12.3
