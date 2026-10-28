"""Application settings loaded from environment variables and config/providers.yaml."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel
from pydantic_settings import BaseSettings, SettingsConfigDict


class ModelConfig(BaseModel):
    name: str
    provider: Literal["openai", "anthropic", "ollama", "groq", "gemini"]
    provider_model: str | None = None
    role: Literal["cheap", "capable"] = "capable"
    cost_per_1k_input: float = 0.0
    cost_per_1k_output: float = 0.0

    @property
    def upstream_model(self) -> str:
        return self.provider_model or self.name


class TeamConfig(BaseModel):
    budget_usd: float
    budget_window: str = "30d"
    rpm_limit: int = 60


class SmartRoutingConfig(BaseModel):
    enabled: bool = False
    apply_to: Literal["default_and_auto", "always"] = "default_and_auto"
    easy_prompt_max_chars: int = 200
    code_blocks_force_hard: bool = True
    easy_model: str | None = None
    hard_model: str | None = None


class RoutingConfig(BaseModel):
    default_model: str
    fallback_chain: list[str]
    smart_routing: SmartRoutingConfig = SmartRoutingConfig()


class CircuitBreakerConfig(BaseModel):
    failure_threshold: int = 5
    reset_timeout_seconds: int = 30


class ResilienceConfig(BaseModel):
    timeout_seconds: float = 30.0
    max_retries: int = 1
    retry_backoff_seconds: float = 0.25
    max_connections: int = 100
    max_keepalive_connections: int = 20


class CacheConfig(BaseModel):
    enabled: bool = True
    ttl_seconds: int = 600


class ProvidersFile(BaseModel):
    teams: dict[str, TeamConfig]
    models: list[ModelConfig]
    routing: RoutingConfig
    circuit_breaker: CircuitBreakerConfig = CircuitBreakerConfig()
    resilience: ResilienceConfig = ResilienceConfig()
    cache: CacheConfig = CacheConfig()

    def model_by_name(self, name: str) -> ModelConfig:
        for m in self.models:
            if m.name == name:
                return m
        raise KeyError(f"Unknown model '{name}' - add it to config/providers.yaml")

    def known_providers(self) -> list[str]:
        return sorted({m.provider for m in self.models})


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    redis_url: str = "redis://localhost:6379/0"
    providers_config_path: Path = Path("config/providers.yaml")

    groq_api_key: str | None = None
    groq_base_url: str = "https://api.groq.com/openai/v1"
    gemini_api_key: str | None = None
    gemini_base_url: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    ollama_base_url: str = "http://localhost:11434"

    openai_api_key: str | None = None
    openai_base_url: str | None = None
    anthropic_api_key: str | None = None
    anthropic_base_url: str | None = None

    admin_api_key: str | None = None
    admin_public_read: bool = True
    gateway_api_keys: str | None = None

    log_level: str = "INFO"
    cors_origins: str = "*"
    otel_exporter_otlp_endpoint: str | None = None
    otel_console_traces: bool = False

    def parsed_cors_origins(self) -> list[str]:
        raw = (self.cors_origins or "*").strip()
        if not raw or raw == "*":
            return ["*"]
        return [o.strip() for o in raw.split(",") if o.strip()]

    def parsed_extra_api_keys(self) -> dict[str, str]:
        """Parse optional GATEWAY_API_KEYS as JSON dict or CSV 'key:team,...'."""
        raw = (self.gateway_api_keys or "").strip()
        if not raw:
            return {}
        if raw.startswith("{"):
            data = json.loads(raw)
            return {str(k).strip(): str(v).strip() for k, v in data.items() if str(k).strip()}
        pairs: dict[str, str] = {}
        for part in raw.split(","):
            if ":" in part:
                k, v = part.split(":", 1)
                if k.strip() and v.strip():
                    pairs[k.strip()] = v.strip()
        return pairs


@lru_cache
def get_settings() -> Settings:
    return Settings()


@lru_cache
def get_providers() -> ProvidersFile:
    settings = get_settings()
    raw = yaml.safe_load(settings.providers_config_path.read_text())
    return ProvidersFile.model_validate(raw)


def window_to_seconds(window: str) -> int:
    """Convert window strings such as '30s', '1h', or '30d' into seconds."""
    match = re.match(r"^(\d+)([smhd])$", window)
    if not match:
        raise ValueError(f"Bad budget_window '{window}', expected e.g. '30d'")
    amount, unit = match.groups()
    seconds = {"s": 1, "m": 60, "h": 3600, "d": 86400}[unit]
    return int(amount) * seconds
