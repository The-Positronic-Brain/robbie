# Observability

**Not implemented.** Structured logs carry the correlation IDs today; OpenTelemetry export
comes with the first multi-process deployment (spec §24).

Every flow carries: `trace_id`, `request_id`, `command_id`, `event_id`, `job_id`,
`mission_id`, `organization_id`, `space_id`, `action_id`, `model_attempt_id`.

**IDs are recorded; sensitive content is not.** `brain-api` replaces Fastify's default request
serializer for exactly this reason — the default would happily log a request body containing
captured text.

Planned dashboards (§24): API latency and errors, queue age and retries, ingestion throughput,
model latency/cost/failure, search and context latency, **RLS denials**, action
approvals and failures, backup age and restore status, client sync lag, useful interruption
rate.
