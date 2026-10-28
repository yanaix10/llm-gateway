"""Metrics: Prometheus client for the /metrics endpoint Grafana scrapes,
OpenTelemetry for distributed tracing of each request.
"""
from __future__ import annotations

from fastapi import FastAPI
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, ConsoleSpanExporter
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest
from starlette.responses import Response

REQUEST_LATENCY = Histogram(
    "gateway_request_latency_seconds",
    "End-to-end latency per request",
    ["team", "provider", "model"],
)
REQUEST_ERRORS = Counter(
    "gateway_request_errors_total",
    "Errors per provider",
    ["team", "provider", "reason"],
)
REQUEST_COST_USD = Counter(
    "gateway_cost_usd_total",
    "Spend per team/provider",
    ["team", "provider"],
)
FALLBACKS = Counter(
    "gateway_fallbacks_total",
    "Times a request had to fail over to a non-primary provider",
    ["team", "from_provider", "to_provider"],
)
REQUESTS_TOTAL = Counter(
    "gateway_requests_total",
    "Total requests handled by status",
    ["team", "provider", "model", "status"],
)
CACHE_HITS = Counter(
    "gateway_cache_hits_total",
    "Total response cache hits",
    ["team", "model"],
)
CACHE_MISSES = Counter(
    "gateway_cache_misses_total",
    "Total response cache misses",
    ["team", "model"],
)
COST_SAVED_USD = Counter(
    "gateway_cost_saved_usd_total",
    "Estimated USD saved by response cache",
    ["team", "model"],
)
TOKENS_TOTAL = Counter(
    "gateway_tokens_total",
    "Total tokens processed per team/provider/model",
    ["team", "provider", "model", "token_type"],
)
BREAKER_STATE = Gauge(
    "gateway_circuit_breaker_state",
    "Circuit breaker state (0=closed, 1=half_open, 2=open)",
    ["provider"],
)
BUDGET_SPENT_USD = Gauge(
    "gateway_budget_spent_usd",
    "Current window spend in USD per team",
    ["team"],
)
BUDGET_CAP_USD = Gauge(
    "gateway_budget_cap_usd",
    "Configured budget cap in USD per team",
    ["team"],
)
ACTIVE_STREAMS = Gauge(
    "gateway_active_streams",
    "Currently open SSE streaming responses",
)

_BREAKER_NUMERIC = {"closed": 0, "half_open": 1, "open": 2}


def setup_tracing(
    app: FastAPI,
    otlp_endpoint: str | None = None,
    console_traces: bool = False,
) -> None:
    """Configure OpenTelemetry tracing.

    Uses OTLP HTTP exporter when OTEL_EXPORTER_OTLP_ENDPOINT is set, optional
    ConsoleSpanExporter when OTEL_CONSOLE_TRACES=true, and instruments FastAPI.
    """
    resource = Resource.create({"service.name": "llm-gateway"})
    provider = TracerProvider(resource=resource)
    endpoint = (otlp_endpoint or "").strip()
    if endpoint:
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint)))
    elif console_traces:
        provider.add_span_processor(BatchSpanProcessor(ConsoleSpanExporter()))
    trace.set_tracer_provider(provider)
    FastAPIInstrumentor.instrument_app(app)


def sync_breaker_gauges(snapshot: dict[str, str]) -> None:
    for provider, state in snapshot.items():
        BREAKER_STATE.labels(provider).set(_BREAKER_NUMERIC.get(state, 0))


def sync_budget_gauges(team_id: str, spent_usd: float, cap_usd: float) -> None:
    BUDGET_SPENT_USD.labels(team_id).set(spent_usd)
    BUDGET_CAP_USD.labels(team_id).set(cap_usd)


def metrics_endpoint() -> Response:
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)
