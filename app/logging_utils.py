"""Structured JSON logging with strict secret & prompt redaction.

Never writes prompt/response text or API keys - only sanitized metadata.
"""
from __future__ import annotations

import json
import logging
import re
import sys
import time
from typing import Any

_FORBIDDEN_KEYS = {
    "messages",
    "prompt",
    "content",
    "response",
    "api_key",
    "apikey",
    "authorization",
    "x-api-key",
    "secret",
    "password",
    "token",
}

_SECRET_PATTERNS = [
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{4,}", re.IGNORECASE),
    re.compile(r"sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_\-]{6,}"),
    re.compile(r"(x-api-key\s*[:=]\s*)\S+", re.IGNORECASE),
]


def redact_text(value: str) -> str:
    redacted = value
    for pat in _SECRET_PATTERNS:
        if pat.groups:
            redacted = pat.sub(r"\1[REDACTED]", redacted)
        else:
            redacted = pat.sub("[REDACTED]", redacted)
    return redacted


def sanitize_log_fields(value: Any) -> Any:
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            key_lower = str(k).lower()
            if key_lower in _FORBIDDEN_KEYS:
                cleaned[str(k)] = "[REDACTED]"
            else:
                cleaned[str(k)] = sanitize_log_fields(v)
        return cleaned
    if isinstance(value, (list, tuple)):
        return [sanitize_log_fields(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": round(time.time(), 3),
            "level": record.levelname,
            "msg": redact_text(record.getMessage()),
        }
        extra = getattr(record, "fields", None)
        if extra:
            payload.update(sanitize_log_fields(extra))
        return json.dumps(payload)


def configure_logging(level: str = "INFO") -> logging.Logger:
    logger = logging.getLogger("llm_gateway")
    logger.setLevel(level)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logger.handlers = [handler]
    logger.propagate = False
    return logger


def log_request(logger: logging.Logger, **fields) -> None:
    """Log request metadata only. Any accidental prompt/key field is redacted."""
    logger.info("request", extra={"fields": sanitize_log_fields(fields)})
