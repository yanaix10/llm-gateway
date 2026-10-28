"""Request/response schemas, shaped to match the OpenAI chat completions API
so existing OpenAI client libraries can point at this gateway unchanged.
"""
from __future__ import annotations

import time
import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ChatMessage(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str


class ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    model: str
    messages: list[ChatMessage]
    stream: bool = False
    temperature: float = Field(default=1.0, ge=0.0, le=2.0)
    max_tokens: int | None = Field(default=None, ge=1)


class Usage(BaseModel):
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int


class ChatCompletionChoice(BaseModel):
    index: int = 0
    message: ChatMessage
    finish_reason: str = "stop"


class ChatCompletionResponse(BaseModel):
    id: str = Field(default_factory=lambda: f"chatcmpl-{uuid.uuid4().hex[:24]}")
    object: str = "chat.completion"
    created: int = Field(default_factory=lambda: int(time.time()))
    model: str
    choices: list[ChatCompletionChoice]
    usage: Usage
    # Gateway metadata extensions alongside the OpenAI completion schema.
    gateway_provider: str
    gateway_fallback: bool = False
    gateway_cache_hit: bool = False
    gateway_routing_reason: str | None = None
    gateway_cost_usd: float | None = None
    gateway_trace: dict | None = None


class ModelCard(BaseModel):
    id: str
    object: str = "model"
    created: int = 0
    owned_by: str
    role: str | None = None
    cost_per_1k_input: float | None = None
    cost_per_1k_output: float | None = None


class ModelListResponse(BaseModel):
    object: str = "list"
    data: list[ModelCard]
