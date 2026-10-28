# LLM Gateway

[![CI](https://github.com/yanaix10/llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/yanaix10/llm-gateway/actions/workflows/ci.yml)

Self-hosted, OpenAI-compatible LLM reverse proxy and control plane built with FastAPI and Redis. Point any OpenAI SDK client at `/v1/chat/completions` to enforce SHA-256 API key auth, per-team budgets, distributed token-bucket rate limits, prompt routing, response caching, circuit-breaker failover, and SSE streaming across Groq, Google Gemini, local Ollama, OpenAI, and Anthropic.

Control plane preview: https://llm-gateway-96c4.onrender.com/

![LLM Gateway Control Plane](docs/dashboard.png)

## Features

- **Shared Redis State**: SHA-256 hashed API keys, window-based team spend counters, atomic Lua token-bucket rate limits, and exact-match response caching.
- **Smart Routing & Failover**: Routes short vs. code/long prompts (`auto`) and fails over across configured providers (`groq-capable -> gemini-flash -> llama3.2`) via per-provider closed/open/half-open circuit breakers.
- **SSE Streaming Accounting**: Streams `chat.completion.chunk` responses with pre-stream `429` budget/rate checks, cached stream replay, and post-stream token and cost tracking.
- **Observability**: Exposes `/metrics` for Prometheus, OpenTelemetry spans (OTLP HTTP or stdout), JSON logs with secret/prompt redaction, and a live WebSocket-fed React control plane at `/dashboard`.

## Request Pipeline

```text
POST /v1/chat/completions
  -> auth          (Bearer -> SHA-256 lookup in Redis -> team)
  -> budget check  (reject 429 before upstream call when over window cap)
  -> rate limit    (Redis atomic Lua token bucket per team)
  -> smart router  (short prompt -> fast model, code/long -> capable model)
  -> cache lookup  (SHA-256 on model + messages + temperature + max_tokens)
  -> provider call (sync or SSE, bounded retries with backoff)
       |-- ok   -> record telemetry + cache -> return response
       +-- fail -> increment breaker -> try next model in fallback_chain
```

## Quick Start

### Docker Compose

Runs FastAPI, Redis 7, Prometheus, and pre-provisioned Grafana together:

```bash
cp .env.example .env    # add GROQ_API_KEY and/or GEMINI_API_KEY
docker compose up --build
```

- Control plane UI: `http://localhost:8000/dashboard`
- Prometheus: `http://localhost:9090`
- Grafana: `http://localhost:3000` (`admin` / `admin`)

### Local Development

```bash
cp .env.example .env
docker run -d --name llm-gateway-redis -p 6379:6379 redis:7-alpine
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

For Vite hot reload on the frontend:

```bash
cd frontend && npm install && npm run dev
```

### Client Usage

Point any OpenAI SDK client or HTTP call at `/v1`:

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8000/v1", api_key="sk-team-a-demo")
resp = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explain circuit breakers concisely."}],
)
print(resp.choices[0].message.content)
```

```bash
curl http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer sk-team-a-demo" \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "hello"}]}'
```

## Configuration & API

- Environment variables are documented in `.env.example` (provider keys, `REDIS_URL`, `CORS_ORIGINS`, `ADMIN_API_KEY`, `OTEL_EXPORTER_OTLP_ENDPOINT`).
- Team budgets, RPM limits, model pricing, fallback order, and breaker thresholds live in `config/providers.yaml`.

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completion (`stream: true` for SSE). |
| `GET` | `/v1/models` | Configured models plus `auto` smart router. |
| `GET` | `/metrics` | Prometheus metrics endpoint. |
| `GET` | `/health`, `/readyz` | Liveness and Redis readiness probes. |
| `GET` | `/debug/breakers` | Circuit breaker state per provider. |
| `GET` | `/admin/state`, `/admin/config` | Live telemetry snapshot and sanitized config. |
| `GET/POST` | `/admin/keys`, `/admin/keys/{id}/revoke\|restore` | Key management (`ADMIN_API_KEY` gated when set). |
| `POST` | `/admin/cache/clear`, `/admin/teams/{id}/budget/reset` | Flush cache or reset team spend window. |
| `POST` | `/admin/simulate/{provider}/fail\|recover` | Manually open or reset a circuit breaker. |
| `WS` | `/ws/admin` | 1 Hz control-plane state stream. |

## Tests & Benchmarks

Run the unit and FastAPI integration test suite:

```bash
pytest -v
```

Gateway overhead measured with `locust -f load_test/locustfile.py` against Redis 7 and `load_test/mock_upstream.py` (3 ms mock upstream delay, 15 users, 10 s, 834 requests, 0% failures, 87.04 req/s):

| Workload | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| `[easy/cache]` | 484 | 4 ms | 6 ms | 10 ms |
| `[hard]` | 233 | 4 ms | 6 ms | 15 ms |
| `[stream]` | 117 | 3 ms | 4 ms | 6 ms |
| **Aggregated** | **834** | **4 ms** | **6 ms** | **10 ms** |
