"""OTLP/HTTP JSON bodies in the shape Infinitary 0.8.20 posts for its standard usage format.

The shape is the one src/core/usageReport/usageReportFormats.ts (`standardBodies`) builds: a
delta sum `infinitary.cost.usage` in USD, a delta histogram `gen_ai.client.token.usage` with one
point per token type, `user.email` on every point (the personal connection's `person`), and one
client span per call. The attribute names and the histogram bounds are copied from there.
"""

import json
import urllib.request

TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]
SCHEMA = "https://opentelemetry.io/schemas/1.37.0"
SCOPE = {"name": "infinitary.usage-report", "version": "1"}
EMAIL = "someone@example.test"


def _value(value):
    if isinstance(value, str):
        return {"stringValue": value}
    return {"intValue": str(value)} if isinstance(value, int) else {"doubleValue": value}


def _attributes(record):
    return [{"key": k, "value": _value(v)} for k, v in record.items() if v is not None]


def _nanos(seconds):
    return str(int(seconds * 1000) * 1_000_000)


def call(provider, model, role, usd, input, output, cache_read, cache_creation, work_kind=None, served=False):
    """One model call, as the ledger row the report groups."""
    return dict(
        provider=provider, model=model, role=role, usd=usd, work_kind=work_kind, served=served,
        tokens={"input": input, "output": output, "cache_read": cache_read, "cache_creation": cache_creation},
    )


def _labels(c):
    return {
        "user.email": EMAIL,
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": c["provider"],
        "gen_ai.response.model" if c["served"] else "gen_ai.request.model": c["model"],
        "infinitary.role": c["role"],
        "infinitary.work_kind": c["work_kind"],
    }


def _heartbeat(at):
    """A metric that is not spend, as the app's other reports carry."""
    return {"name": "infinitary.heartbeat", "unit": "1", "gauge": {"dataPoints": [{
        "attributes": _attributes({"user.email": EMAIL, "infinitary.computer": "firstmate"}),
        "timeUnixNano": _nanos(at), "asInt": "1"}]}}


def body(calls, at, since=None, extra_metric=False, resource_email=False, only_unrelated=False):
    """The metrics and traces bodies of one batch of `calls`, finished at `at` (Unix seconds).

    A batch sends one point per attribute set, so calls with the same labels are summed here.
    `work_kind` is one of Infinitary's USAGE_WORK_KINDS, or None when the ledger row has none, in
    which case the attribute is absent. `only_unrelated` leaves the two spend metrics out."""
    since = at - 600 if since is None else since
    costs, tokens = {}, {}
    for c in calls:
        key = json.dumps(_labels(c), sort_keys=True)
        costs.setdefault(key, [_labels(c), 0.0])[1] += c["usd"]
        for kind, count in c["tokens"].items():
            labels = {**_labels(c), "gen_ai.token.type": kind}
            tokens.setdefault(json.dumps(labels, sort_keys=True), [labels, []])[1].append(count)
    histograms = []
    for labels, values in tokens.values():
        buckets = [0] * (len(TOKEN_BUCKETS) + 1)
        for v in values:
            index = next((i for i, bound in enumerate(TOKEN_BUCKETS) if v <= bound), len(TOKEN_BUCKETS))
            buckets[index] += 1
        histograms.append({
            "attributes": _attributes(labels), "startTimeUnixNano": _nanos(since), "timeUnixNano": _nanos(at),
            "count": str(len(values)), "sum": sum(values), "min": min(values), "max": max(values),
            "bucketCounts": [str(b) for b in buckets], "explicitBounds": TOKEN_BUCKETS,
        })
    sums = [{
        "attributes": _attributes(labels), "startTimeUnixNano": _nanos(since), "timeUnixNano": _nanos(at),
        "asDouble": usd,
    } for labels, usd in costs.values()]
    metrics = [
        {"name": "gen_ai.client.token.usage", "unit": "{token}", "description": "Number of input and output tokens used.",
         "histogram": {"aggregationTemporality": 1, "dataPoints": histograms}},
        {"name": "infinitary.cost.usage", "unit": "USD", "description": "Estimated cost of model calls in US dollars.",
         "sum": {"aggregationTemporality": 1, "isMonotonic": True, "dataPoints": sums}},
    ]
    if extra_metric:
        metrics.append(_heartbeat(at))
    if only_unrelated:
        metrics = metrics[2:] or [_heartbeat(at)]
    resource = {"attributes": _attributes({"service.name": "infinitary", **({"user.email": EMAIL} if resource_email else {})})}
    spans = [{
        "traceId": "0af7651916cd43dd8448eb211c80319c", "spanId": f"{i + 1:016x}", "name": f"chat {c['model']}", "kind": 3,
        "startTimeUnixNano": _nanos(at - 5), "endTimeUnixNano": _nanos(at),
        "attributes": _attributes({"user.email": EMAIL, "gen_ai.provider.name": c["provider"], "infinitary.cost.usd": c["usd"]}),
        "status": {},
    } for i, c in enumerate(calls)]
    return {
        "metrics": {"resourceMetrics": [{"resource": resource, "schemaUrl": SCHEMA, "scopeMetrics": [{"scope": SCOPE, "schemaUrl": SCHEMA, "metrics": metrics}]}]},
        "traces": {"resourceSpans": [{"resource": resource, "schemaUrl": SCHEMA, "scopeSpans": [{"scope": SCOPE, "schemaUrl": SCHEMA, "spans": spans}]}]},
    }


def post(url, payload):
    """Posts one OTLP/HTTP JSON body the way Infinitary does and returns the status."""
    request = urllib.request.Request(url, json.dumps(payload).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=30) as answer:
            return answer.status
    except urllib.error.HTTPError as error:
        return error.code
