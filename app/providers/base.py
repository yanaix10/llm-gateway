"""Common interface every provider wrapper implements, so the router can
treat OpenAI, Anthropic and Ollama interchangeably.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass

from app.models import ChatMessage


class ProviderResult:
    def __init__(self, content: str, prompt_tokens: int, completion_tokens: int):
        self.content = content
        self.prompt_tokens = prompt_tokens
        self.completion_tokens = completion_tokens


@dataclass
class StreamChunk:
    """Chunk emitted by Provider.stream(). Usage fields are populated on the
    final chunk when the upstream provider reports streaming token counts."""

    delta: str = ""
    prompt_tokens: int | None = None
    completion_tokens: int | None = None


class ProviderError(Exception):
    """Raised for any provider failure the router should treat as a reason
    to trip that provider's circuit breaker and try the next one in the
    fallback chain."""

    def __init__(
        self,
        message: str = "",
        *,
        retryable: bool = False,
        status_code: int | None = None,
    ):
        super().__init__(message)
        self.retryable = retryable
        self.status_code = status_code


class Provider(ABC):
    name: str

    @abstractmethod
    async def complete(
        self, model: str, messages: list[ChatMessage], **kwargs
    ) -> ProviderResult: ...

    @abstractmethod
    async def stream(
        self, model: str, messages: list[ChatMessage], **kwargs
    ) -> AsyncIterator[str | StreamChunk]:
        """Yield response text (or StreamChunk) incrementally."""

    async def aclose(self) -> None:
        """Release underlying HTTP connection pools cleanly on shutdown."""
        return None
