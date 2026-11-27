# Switchboard

Multi-tenant shared team inbox built on Node.js, Express, TypeScript, React, MongoDB, and Redis.

## Prerequisites

- Node.js `>= 22`
- Docker with Compose (or local MongoDB + Redis + `npm run mocks`)

## Running from a clean clone

1. Start backing services (MongoDB, Redis, Pigeon, Mock IdP, Paybox):
   ```bash
   npm run up
   npm run doctor
   ```
2. Install server and web dependencies:
   ```bash
   npm run scaffold:install
   ```
3. Start the backend API & WebSocket server (reads `PORT`, defaults to `4000`):
   ```bash
   npm run scaffold:server
   ```
4. Start the React frontend (`http://localhost:5173`, proxies `/api`, `/auth`, `/healthz`, `/ws` to `:4000`):
   ```bash
   npm run scaffold:web
   ```

## Tests & Grader Checks

- Unit & Level-4 webhook/grader integration tests:
  ```bash
  npm --prefix scaffold/server test
  ```
- Stop your dev server before running the harness checks:
  ```bash
  npm run check
  npm run check:full
  ```
  *(Note: on Windows hosts, `harness/check.js` uses POSIX `process.kill(-pid, 'SIGKILL')` in Levels 2 and 3; running `check:full` in Linux/Devcontainer/Docker exercises crash and multi-instance process-group kills accurately.)*

## Architecture Overview

- **Inbound webhooks (`POST /webhooks/pigeon`):** Verifies `x-pigeon-signature` HMAC-SHA256 against the raw request buffer and rejects signatures older than 5 minutes (`401`), returns `400` on malformed JSON, deduplicates `message.inbound` via unique `{workspace, messageId}` index, sorts by `occurred_at`, and updates outbound statuses monotonically (`queued -> sent -> delivered | failed`).
- **Durable outbox (`scaffold/server/src/services/outbox.ts`):** Persists replies in MongoDB before returning `202`, claims jobs via timed Mongo leases (`18s`) for `kill -9` and multi-instance failover, sends with `Idempotency-Key`, and enforces per-workspace token-bucket + `Retry-After` cool-offs in Redis.
- **Auth & WebSockets:** OIDC Authorization Code + PKCE (`S256`) with Redis-backed PKCE transactions and sessions, strict backend workspace isolation, and `/ws?workspace=<id>&after=<seq>` backed by per-workspace Redis `seq` counters, Mongo `ws_events` replay, and Redis Pub/Sub.
- **E2EE Private Notes:** Client-side `RSA-OAEP-2048` + `AES-GCM-256` notes documented in [`PROTOCOL.md`](./PROTOCOL.md).
