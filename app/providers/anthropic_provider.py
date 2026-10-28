from __future__ import annotations

from collections.abc import AsyncIterator

import anthropic
from anthropic import (
    APIConnectionError,
    APIError,
    APIStatusError,
    APITimeoutError,
    AsyncAnthropic,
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


class AnthropicProvider(Provider):
    name = "anthropic"

    def __init__(
        self,
        api_key: str | None,
        base_url: str | None = None,
        timeout: float = 30.0,
    ):
        clean_key = (api_key or "").strip()
        self._configured = bool(clean_key and clean_key != "sk-ant-...")
        self._client = (
            AsyncAnthropic(
                api_key=clean_key,
                base_url=base_url or None,
                timeout=timeout,
                max_retries=0,
            )
            if clean_key
            else None
        )

    def _require_client(self) -> AsyncAnthropic:
        if self._client is None:
            raise ProviderError(
                "ANTHROPIC_API_KEY is not configured",
                retryable=False,
                status_code=401,
            )
        return self._client

    @staticmethod
    def _split_system(messages: list[ChatMessage]) -> tuple[str | None, list[dict]]:
        """Anthropic takes the system prompt as its own field, not as a
        message with role="system"."""
        system_parts: list[str] = []
        rest: list[dict] = []
        for m in messages:
            if m.role == "system":
                system_parts.append(m.content)
            else:
                rest.append({"role": m.role, "content": m.content})
        return ("\n\n".join(system_parts) if system_parts else None), rest

    def _build_params(self, model: str, messages: list[ChatMessage], kwargs: dict) -> dict:
        system, rest = self._split_system(messages)
        max_tokens = kwargs.get("max_tokens") or 1024
        params: dict = {
            "model": model,
            "messages": rest,
            "max_tokens": max_tokens,
            "system": system if system is not None else anthropic.omit,
        }
        temperature = kwargs.get("temperature")
        if temperature is not None and float(temperature) != 1.0:
            params["extra_body"] = {"temperature": float(temperature)}
        return params

    async def complete(self, model: str, messages: list[ChatMessage], **kwargs) -> ProviderResult:
        client = self._require_client()
        params = self._build_params(model, messages, kwargs)
        try:
            resp = await client.messages.create(**params)
        except APIError as exc:
            retryable, code = _is_retryable(exc)
            raise ProviderError(str(exc), retryable=retryable, status_code=code) from exc

        text = "".join(block.text for block in resp.content if getattr(block, "type", None) == "text")
        return ProviderResult(
            content=text,
            prompt_tokens=resp.usage.input_tokens,
            completion_tokens=resp.usage.output_tokens,
        )

    async def stream(
        self, model: str, messages: list[ChatMessage], **kwargs
    ) -> AsyncIterator[StreamChunk]:
        client = self._require_client()
        params = self._build_params(model, messages, kwargs)
        try:
            async with client.messages.stream(**params) as stream:
                async for text in stream.text_stream:
                    if text:
                        yield StreamChunk(delta=text)
                final = await stream.get_final_message()
                if getattr(final, "usage", None) is not None:
                    yield StreamChunk(
                        delta="",
                        prompt_tokens=final.usage.input_tokens,
                        completion_tokens=final.usage.output_tokens,
                    )
        except APIError as exc:
            retryable, code = _is_retryable(exc)
            raise ProviderError(str(exc), retryable=retryable, status_code=code) from exc

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.close()
