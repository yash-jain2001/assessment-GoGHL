# Design Decisions

## What We Built
- **Webhook ingestion & Level 4 hardening (`scaffold/server/src/routes/webhooks.ts`, `services/pigeon.ts`):** Raw-body HMAC-SHA256 verification, 300s replay window check, `400` on invalid JSON (with router error handler so malformed payloads never `5xx`), `200` ignore for unknown workspaces/event types/unknown `client_ref` statuses, unique `{workspace, messageId}` deduplication, and monotonic status transitions (`delivered`/`failed` never overwritten by late `sent`).
- **Crash-safe & multi-instance outbox (`services/outbox.ts`):** Replies are durably inserted in MongoDB (`{workspace, clientRef}` unique index) before answering `202`. Workers acquire short Mongo leases (`18s`, well under the 60s failover target), send with `Idempotency-Key: <workspace>:<clientRef>`, and coordinate per-workspace rate limits (`7` capacity, `3.8/s` refill) plus shared `Retry-After` / `503` cool-offs in Redis.
- **Atomic claiming (`services/conversations.ts`):** Single `findOneAndUpdate` guarding `$or: [{assignee: null}, {assignee: agent}]` with duplicate-key retry on concurrent upsert.
- **Auth, isolation, and real-time (`routes/auth.ts`, `routes/api.ts`, `services/ws.ts`):** OIDC PKCE (`S256`) with Redis-stored PKCE state and sessions (`sb_session`), RS256 JWKS verification, strict workspace membership checks on every API route and WebSocket upgrade, and ordered per-workspace `seq` replay (`?after=`) over Mongo + Redis Pub/Sub.
- **Frontend & E2EE Private Notes (`scaffold/web/src/`, `PROTOCOL.md`):** React inbox with login, workspace switcher, status filters, cursor pagination, claim/close/reopen, live message/status updates, and Web Crypto (`RSA-OAEP` + `AES-GCM`) private agent notes.

## What We Cut and Why
- **Elasticsearch search & Paybox billing:** Intentionally omitted to stay focused on core reliability (Levels 1–5), tenant isolation, E2EE notes, and tests within the 2-hour window.
- **UI polish beyond core workflow:** Kept styling minimal and functional rather than building custom design systems or notification sounds.

## Assumptions Where the Brief Was Silent
- **Role permissions:** Both `admin` and `agent` roles can view, claim, close/reopen, reply, and leave E2EE notes in their workspace; non-members always receive `403`.
- **Closing a conversation:** Closing sets `status: 'closed'` and clears `assignee` to `null` so a reopened conversation can be claimed fresh.
- **Client-side E2EE key lifecycle:** Public keys are registered per `(workspace, sub)` on login; notes encrypt for currently registered workspace members.

## Known Limitations / Caveats
- **Native Windows `npm run check` (Levels 2–3):** `harness/check.js` uses `process.kill(-pid, 'SIGKILL')`, which fails to kill child process trees on Windows and causes `EADDRINUSE` on restart. Running `check:full` in Linux (`node:22-alpine` container) exercises the real POSIX process-group kills and passes all levels (`75/75`).
- **WebSocket concurrent `seq` ordering:** Under extreme multi-instance concurrency, `ws.ts` waits `45ms` and queries MongoDB if a `seq` gap appears; if a concurrent `insertOne` takes longer than `45ms` before publishing, an intermediate event could be delayed until the next event or skipped by `lastSentSeq`.
- **E2EE key rotation / onboarding:** Agents who have not yet logged in from a browser have no public key registered, so prior notes cannot be decrypted by newly onboarded devices without a key-sharing/re-wrap step.
