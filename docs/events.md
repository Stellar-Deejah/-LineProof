# Events Reference

LineProof uses events for auditability. Integrators should listen to events, verify contract state when making decisions, and preserve enough history for participants to inspect queue outcomes.

## Topics

- `lineproof.factory`
- `lineproof.queue`
- `lineproof.enrollment`
- `lineproof.escrow`
- `lineproof.identity`

## Expected Event Families

| Family | Examples |
|--------|----------|
| Factory | queue registered, implementation version registered. |
| Queue | enrollment opened, enrollment closed, position advanced, queue closed. |
| Enrollment | participant enrolled, enrollment cancelled. |
| Escrow | deposit recorded, funds released, funds refunded, hold expired. |
| Identity | identity bound, transfer rejected. |

## Consumer Guidance

- Do not store personal data in event fields.
- Treat event order and contract storage together when reconstructing state.
- Design indexers for pagination and replay.
- Alert on unexpected admin activity, duplicate failures, and rejected transfer attempts.

## Multi-Instance SSE Fan-Out (Redis Pub/Sub)

The backend streams live queue mutations over Server-Sent Events (`GET /api/v1/queues/:id/events`) by subscribing to the in-process `serviceEmitter`. When running multiple horizontally scaled backend pods, set `REDIS_URL` (and optionally `REDIS_EVENTS_CHANNEL`, default `lineproof:events`) to bridge `serviceEmitter` across instances via Redis Pub/Sub:

- **Bridged events:** `queue.status_changed`, `queue.advanced`, `enrollment.created`, and `enrollment.cancelled`.
- **Self-echo suppression:** Each pod tags published envelopes with a unique `instanceId` and ignores its own echoes, while remote-replayed emissions carry `{ remote: true, origin }` metadata so they are never re-published in a loop.
- **Webhook deduplication:** `webhookDispatcher` ignores `{ remote: true }` replays so registered webhooks fire exactly once from the originating pod rather than once per replica.
- **Single-instance default:** Leaving `REDIS_URL` unset keeps SSE delivery strictly in-process with zero external Redis dependency.

