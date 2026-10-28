"""Local OpenAI + Anthropic + Ollama compatible mock upstream server for
reproducible load testing, streaming tests, and failover verification without
spending live vendor credits.

Run:
    python load_test/mock_upstream.py --port 9100
"""
from __future__ import annotations

import argparse
import asyncio
import json
import time
import uuid

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
import uvicorn

app = FastAPI(title="Mock LLM Upstreams")
state = {
    "fail_openai": False,
    "fail_groq": False,
    "fail_gemini": False,
    "fail_anthropic": False,
    "fail_ollama": False,
    "delay_ms": 5,
}


@app.post("/admin/toggle/{provider}/{mode}")
async def toggle(provider: str, mode: str):
    key = f"fail_{provider}"
    if key not in state:
        raise HTTPException(404, f"Unknown provider {provider}")
    state[key] = mode == "fail"
    return {provider: "failing" if state[key] else "healthy"}


async def _openai_compat(provider_label: str, fail_key: str, request: Request):
    if state[fail_key]:
        raise HTTPException(503, f"Simulated {provider_label} upstream outage")
    body = await request.json()
    model = body.get("model", "gpt-4o")
    await asyncio.sleep(state["delay_ms"] / 1000)

    if body.get("stream"):
        async def gen():
            words = ["Hello ", "from ", f"mock-{provider_label} ", f"({model}) ", "ok."]
            for w in words:
                await asyncio.sleep(0.005)
                yield f"data: {json.dumps({'id': f'chatcmpl-{uuid.uuid4().hex[:8]}', 'object': 'chat.completion.chunk', 'created': int(time.time()), 'model': model, 'choices': [{'index': 0, 'delta': {'content': w}, 'finish_reason': None}]})}\n\n"
            yield f"data: {json.dumps({'id': 'chatcmpl-usage', 'object': 'chat.completion.chunk', 'created': int(time.time()), 'model': model, 'choices': [], 'usage': {'prompt_tokens': 12, 'completion_tokens': 5, 'total_tokens': 17}})}\n\n"
            yield "data: [DONE]\n\n"
        return StreamingResponse(gen(), media_type="text/event-stream")

    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": f"Mock {provider_label} ({model}) reply."}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 14, "completion_tokens": 8, "total_tokens": 22},
    }


@app.post("/openai/v1/chat/completions")
async def openai_chat(request: Request):
    return await _openai_compat("OpenAI", "fail_openai", request)


@app.post("/groq/v1/chat/completions")
async def groq_chat(request: Request):
    return await _openai_compat("Groq", "fail_groq", request)


@app.post("/gemini/v1beta/openai/chat/completions")
async def gemini_chat(request: Request):
    return await _openai_compat("Gemini", "fail_gemini", request)


@app.post("/anthropic/v1/messages")
async def anthropic_messages(request: Request):
    if state["fail_anthropic"]:
        raise HTTPException(503, "Simulated Anthropic upstream outage")
    body = await request.json()
    model = body.get("model", "claude-sonnet")
    await asyncio.sleep(state["delay_ms"] / 1000)

    if body.get("stream"):
        async def gen():
            msg_id = f"msg_{uuid.uuid4().hex[:10]}"
            yield f"event: message_start\ndata: {json.dumps({'type': 'message_start', 'message': {'id': msg_id, 'type': 'message', 'role': 'assistant', 'model': model, 'content': [], 'stop_reason': None, 'stop_sequence': None, 'usage': {'input_tokens': 15, 'output_tokens': 1}}})}\n\n"
            yield f"event: content_block_start\ndata: {json.dumps({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}})}\n\n"
            for piece in ["Mock ", "Anthropic ", "stream."]:
                await asyncio.sleep(0.005)
                yield f"event: content_block_delta\ndata: {json.dumps({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': piece}})}\n\n"
            yield f"event: content_block_stop\ndata: {json.dumps({'type': 'content_block_stop', 'index': 0})}\n\n"
            yield f"event: message_delta\ndata: {json.dumps({'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 6}})}\n\n"
            yield f"event: message_stop\ndata: {json.dumps({'type': 'message_stop'})}\n\n"
        return StreamingResponse(gen(), media_type="text/event-stream")

    return {
        "id": f"msg_{uuid.uuid4().hex[:12]}",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": f"Mock Anthropic ({model}) reply."}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 15, "output_tokens": 7},
    }


@app.post("/api/chat")
async def ollama_chat(request: Request):
    if state["fail_ollama"]:
        raise HTTPException(503, "Simulated Ollama upstream outage")
    body = await request.json()
    model = body.get("model", "llama3")
    await asyncio.sleep(state["delay_ms"] / 1000)

    if body.get("stream"):
        async def gen():
            for piece in ["Mock ", "Ollama ", "local."]:
                yield json.dumps({"model": model, "message": {"role": "assistant", "content": piece}, "done": False}) + "\n"
            yield json.dumps({"model": model, "message": {"role": "assistant", "content": ""}, "done": True, "prompt_eval_count": 10, "eval_count": 5}) + "\n"
        return StreamingResponse(gen(), media_type="application/x-ndjson")

    return {
        "model": model,
        "message": {"role": "assistant", "content": f"Mock Ollama ({model}) reply."},
        "done": True,
        "prompt_eval_count": 10,
        "eval_count": 6,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=9100)
    parser.add_argument("--delay-ms", type=int, default=5)
    args = parser.parse_args()
    state["delay_ms"] = args.delay_ms
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
