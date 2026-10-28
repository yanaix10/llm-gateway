from __future__ import annotations

import json
from collections.abc import AsyncIterator

import httpx

from app.models import ChatMessage
from app.providers.base import Provider, ProviderError, ProviderResult, StreamChunk


class OllamaProvider(Provider):
    """Local Ollama provider over HTTP."""

    name = "ollama"

    def __init__(
        self,
        base_url: str,
        timeout: float = 30.0,
        max_connections: int = 100,
        max_keepalive_connections: int = 20,
    ):
        self._client = httpx.AsyncClient(
            base_url=base_url,
            timeout=timeout,
            limits=httpx.Limits(
                max_connections=max_connections,
                max_keepalive_connections=max_keepalive_connections,
            ),
        )

    @staticmethod
    def _build_payload(model: str, messages: list[ChatMessage], stream: bool, kwargs: dict) -> dict:
        payload: dict = {
            "model": model,
            "messages": [m.model_dump() for m in messages],
            "stream": stream,
        }
        options: dict = {}
        if kwargs.get("temperature") is not None:
            options["temperature"] = kwargs["temperature"]
        if kwargs.get("max_tokens") is not None:
            options["num_predict"] = kwargs["max_tokens"]
        if options:
            payload["options"] = options
        return payload

    @staticmethod
    def _classify_http_error(exc: httpx.HTTPError) -> ProviderError:
        if isinstance(exc, httpx.HTTPStatusError):
            code = exc.response.status_code
            return ProviderError(
                str(exc),
                retryable=(code in (408, 429) or code >= 500),
                status_code=code,
            )
        return ProviderError(str(exc), retryable=True)

    async def complete(self, model: str, messages: list[ChatMessage], **kwargs) -> ProviderResult:
        try:
            resp = await self._client.post(
                "/api/chat",
                json=self._build_payload(model, messages, False, kwargs),
            )
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise self._classify_http_error(exc) from exc
        data = resp.json()
        return ProviderResult(
            content=data["message"]["content"],
            prompt_tokens=data.get("prompt_eval_count", 0),
            completion_tokens=data.get("eval_count", 0),
        )

    async def stream(
        self, model: str, messages: list[ChatMessage], **kwargs
    ) -> AsyncIterator[StreamChunk]:
        try:
            async with self._client.stream(
                "POST",
                "/api/chat",
                json=self._build_payload(model, messages, True, kwargs),
            ) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if not line:
                        continue
                    chunk = json.loads(line)
                    piece = chunk.get("message", {}).get("content") or ""
                    done = bool(chunk.get("done", False))
                    if piece or done:
                        yield StreamChunk(
                            delta=piece,
                            prompt_tokens=chunk.get("prompt_eval_count") if done else None,
                            completion_tokens=chunk.get("eval_count") if done else None,
                        )
        except httpx.HTTPError as exc:
            raise self._classify_http_error(exc) from exc

    async def aclose(self) -> None:
        await self._client.aclose()
