from __future__ import annotations

from collections.abc import AsyncIterator

from openai import (
    APIConnectionError,
    APIError,
    APIStatusError,
    APITimeoutError,
    AsyncOpenAI,
    BadRequestError,
    RateLimitError,
)

from app.models import ChatMessage
from app.providers.base import Provider, ProviderError, ProviderResult, StreamChunk


def _is_retryable(exc: APIError) -> tuple[bool, int | None]:
    if isinstance(exc, (APITimeoutError, APIConnectionError, RateLimitError)):
        code = getattr(exc, "status_code", None)
        return True, code
    if isinstance(exc, APIStatusError):
        code = exc.status_code
        return code in (408, 409, 429) or code >= 500, code
    return False, getattr(exc, "status_code", None)


class OpenAIProvider(Provider):
    def __init__(
        self,
        api_key: str | None,
        base_url: str | None = None,
        timeout: float = 30.0,
        *,
        name: str = "openai",
        env_var_name: str = "OPENAI_API_KEY",
    ):
        self.name = name
        self._env_var_name = env_var_name
        clean_key = (api_key or "").strip()
        self._configured = bool(clean_key and clean_key not in ("sk-...", "gsk_...", "AIza..."))
        self._client = (
            AsyncOpenAI(
                api_key=clean_key,
                base_url=base_url or None,
                timeout=timeout,
                max_retries=0,
            )
            if clean_key
            else None
        )

    def _require_client(self) -> AsyncOpenAI:
        if self._client is None:
            raise ProviderError(
                f"{self._env_var_name} is not configured",
                retryable=False,
                status_code=401,
            )
        return self._client

    async def complete(self, model: str, messages: list[ChatMessage], **kwargs) -> ProviderResult:
        client = self._require_client()
        params: dict = {
            "model": model,
            "messages": [m.model_dump() for m in messages],
        }
        if kwargs.get("temperature") is not None:
            params["temperature"] = kwargs["temperature"]
        if kwargs.get("max_tokens") is not None:
            params["max_tokens"] = kwargs["max_tokens"]
        try:
            resp = await client.chat.completions.create(**params)
        except APIError as exc:
            retryable, code = _is_retryable(exc)
            raise ProviderError(str(exc), retryable=retryable, status_code=code) from exc

        choice = resp.choices[0].message
        usage = resp.usage
        return ProviderResult(
            content=choice.content or "",
            prompt_tokens=usage.prompt_tokens if usage else 0,
            completion_tokens=usage.completion_tokens if usage else 0,
        )

    async def stream(
        self, model: str, messages: list[ChatMessage], **kwargs
    ) -> AsyncIterator[StreamChunk]:
        client = self._require_client()
        params: dict = {
            "model": model,
            "messages": [m.model_dump() for m in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if kwargs.get("temperature") is not None:
            params["temperature"] = kwargs["temperature"]
        if kwargs.get("max_tokens") is not None:
            params["max_tokens"] = kwargs["max_tokens"]
        try:
            try:
                stream = await client.chat.completions.create(**params)
            except BadRequestError:
                # Some OpenAI-compatible endpoints omit stream_options support.
                params.pop("stream_options", None)
                stream = await client.chat.completions.create(**params)

            async for chunk in stream:
                delta = ""
                if chunk.choices:
                    delta = chunk.choices[0].delta.content or ""
                usage = getattr(chunk, "usage", None)
                if delta or usage is not None:
                    yield StreamChunk(
                        delta=delta,
                        prompt_tokens=usage.prompt_tokens if usage else None,
                        completion_tokens=usage.completion_tokens if usage else None,
                    )
        except APIError as exc:
            retryable, code = _is_retryable(exc)
            raise ProviderError(str(exc), retryable=retryable, status_code=code) from exc

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.close()
