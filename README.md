# SyncBoard

Real-time collaborative Kanban board: React + TypeScript (Vite), Node.js + Express + Socket.IO, MongoDB, Redis/Valkey. Spec: [SyncBoard-PRD.md](SyncBoard-PRD.md).

## Run it

```bash
docker compose up --build
```

- App: http://localhost:8080. Log in as `alice@example.com` (owner), `bob@example.com` (editor) or `carol@example.com` (viewer), password `password123`. These demo users come from the seed script.
- Invitation inbox: http://localhost:8025 ([Mailpit](https://mailpit.axllent.org/) catches every email the app sends).

The stack runs:

- MongoDB
- Valkey
- a one-shot seed job
- Mailpit
- **two API instances** (`server1` and `server2`, also exposed directly on ports 4001 and 4002)
- nginx, which serves the client and round-robins `/api` and `/socket.io` across both instances

MongoDB and Valkey are not published on host ports, so they don't clash with a local install.

Running without Docker (needs local MongoDB and Redis):

```bash
cd server && npm i && JWT_SECRET=dev REDIS_URL=redis://localhost:6379 npm run dev
cd client && npm i && npm run dev     # http://localhost:5173, proxies to :4000
```

Environment variables are listed in [.env.example](.env.example).

## Architecture

```text
Browser ── REST /api ──┐                 ┌── MongoDB (source of truth: users, boards, boardMembers, invitations,
        └─ WebSocket ──┤ nginx ─┬─ server1 ─┤             columns, cards, comments, activities, processedOperations, refreshTokens)
                       │        └─ server2 ─┴── Valkey (Socket.IO redis-adapter: fan-out between instances only)
```

- **One service layer** ([server/src/service.ts](server/src/service.ts)) backs both the REST routes and the Socket.IO events. Every mutation runs the same steps: validate the payload (zod), read the caller's membership and role from MongoDB, apply an atomic write, persist an activity record, broadcast to the `board:<id>` room, then return the result (HTTP response or socket ack `{ ok, data | error }`).
- **Sessions** ([server/src/auth.ts](server/src/auth.ts)):
  - Access tokens are 15-minute JWTs, kept only in memory in the browser.
  - Refresh tokens are random 32-byte values in an httpOnly cookie scoped to `/api/auth`. They are stored hashed and rotate on every use.
  - Presenting a refresh token that was already rotated revokes its whole family, since that suggests the token was stolen.
  - On page load the client trades the cookie for an access token. A 401 triggers one refresh and a retry. Socket reconnects present the current token.
  - Open sockets stay connected after their token expires, but every sensitive event re-checks membership.
- **Authorization**: membership lives in `boardMembers` and is re-read for every sensitive operation, so role changes and removals take effect immediately. Non-members get `404`, so they can't tell whether a board exists. A removed member's open sockets are told `board:removed` and taken out of the room, on whichever instance they live.
- **Invitations**:
  - Inviting a registered email adds that person straight away.
  - Any other address gets a single-use link, emailed over SMTP when `SMTP_URL` is set. Without it, the owner sees the link to send themselves.
  - The token is stored hashed and expires after 7 days. Re-inviting an address replaces its earlier link.
  - Whoever opens the link and signs in joins with the invited role, because the token itself proves the email was received. There is no account email verification.
- **Concurrency**: each card has a `version`. Updates, moves and deletes use `findOneAndUpdate({ _id, version: expectedVersion }, { $set, $inc: { version: 1 } })`. A stale write gets `409 CONFLICT` with the latest card.
- **Deduplication**: mutations carry an `operationId`. A unique `{ userId, operationId }` row in `processedOperations` is claimed *before* the write, and the result is stored with it. A duplicate gets the stored result back, without being applied or broadcast again. Rows expire after 24h through a TTL index.
- **Ordering**:
  - Clients say where a card goes (`beforeId`, or the end of the column), and the server picks the position key: the midpoint between the neighbours.
  - When a gap shrinks below 1e-6, or two cards share a key after concurrent moves, the server respaces that column 1000 apart. Every respaced card gets a version bump and a broadcast.
- **Optimistic UI** ([client/src/state.ts](client/src/state.ts)): local changes keep the old version, so the server's canonical copy (from the ack or the broadcast) always replaces them. Older or repeated events are ignored by version. Failures roll back unless a newer version has already arrived. Conflicts load the latest card. Temp cards for creates are replaced when the matching `operationId` comes back.
- **Presence**: derived from live sockets in the room using `io.in(room).fetchSockets()`, which works across instances through the adapter. Nothing is persisted. Multiple tabs per user are counted as sessions. Dead clients expire through Socket.IO's ping/pong after `PRESENCE_TIMEOUT_MS`, so tab-close events are never relied on. Typing indicators also expire on the client.
- **Columns** can be added, renamed and deleted. Only empty columns can be deleted, so a card never disappears with its column, and a board always keeps at least one column.
- **Limits**: 16 KB JSON bodies and socket messages, 30 socket events per second per connection, and length caps on every field.
- **Ops**: JSON-line logs with `requestId` (honours `X-Request-Id`) and `operationId`. `GET /health` pings MongoDB. On SIGTERM/SIGINT the server closes sockets, Redis and MongoDB.

### Socket events

| Client → server (with ack) | Server → room |
|---|---|
| `board:join`, `board:leave` `{ boardId }` | `card:changed` `{ type: created\|updated\|moved\|deleted, card \| cardId, operationId? }` |
| `card:create` `{ boardId, operationId, card }` | `presence:update` `{ boardId, users: [{ userId, name, sessions }] }` |
| `card:update` `{ cardId, expectedVersion, operationId, changes }` | `activity:new`, `comment:new`, `typing:update` |
| `card:move` `{ cardId, expectedVersion, operationId, columnId, beforeId? }` | `column:changed` `{ type: created\|updated\|deleted }`, `member:changed`, `board:changed`, `board:deleted` |
| `card:delete` `{ cardId, expectedVersion?, operationId }` | `board:removed` (only to a member who was just removed) |
| `typing:start`, `typing:stop` `{ boardId, cardId? }` (no ack) | |

### REST endpoints

The endpoints from PRD §10, plus:

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/auth/refresh`, `/api/auth/logout` | Rotate or revoke the refresh cookie |
| DELETE | `/api/boards/:id/members/:userId` | Remove a member (owner), or leave (yourself) |
| DELETE | `/api/boards/:id/invitations/:inviteId` | Cancel a pending invitation |
| GET | `/api/invitations/:token` | Preview an invitation (no login needed) |
| POST | `/api/invitations/:token/accept` | Join the board |
| POST, PATCH, DELETE | `/api/boards/:id/columns`, `/api/columns/:id` | Add, rename or delete a column |
| GET, POST | `/api/cards/:id/comments` | List or add comments |

`POST /api/boards/:id/members` answers `{ status: "added", members }` or `{ status: "invited", emailed, link, invitations }`.

### Roles

| | Owner | Editor | Viewer |
|---|---|---|---|
| View board, cards, comments | Yes | Yes | Yes |
| Cards, columns, comments | Yes | Yes | No |
| Invite, change roles, remove members, cancel invitations | Yes | No | No |
| Rename or delete the board | Yes | No | No |
| Leave the board | Yes, unless last owner | Yes | Yes |

The PRD left viewer comments as an "optional policy"; viewers can't comment.

## Interface

The client UI follows the [Hallmark](https://github.com/nutlope/hallmark) design rules, applied as an app UI in its modern-minimal genre:

- **Colour and type**: every colour and font goes through `:root` tokens, all in OKLCH, with green-tinted neutrals and a dark theme derived from them rather than inverted. Two families: Schibsted Grotesk for headings, Public Sans for text.
- **Restraint**: the accent is used only for primary actions, focus and presence. Labels are sentence case with no tracked capitals, and there are no status dots, middle-dot strings, emoji icons or card-in-card nesting.
- **Controls**: one control height (36px, or 44px on touch screens), constant 1px borders, an instant `:focus-visible` outline on everything interactive, and disabled states at 0.55 opacity.
- **Motion**: only `transform` moves, and `prefers-reduced-motion` turns it off. `overflow-x: clip` keeps the page from scrolling sideways.
- **Copy**: errors say what happened and what to do next, and empty columns say what to do.
- **Keyboard**: cards can move between columns from the card dialog as well as by drag and drop.

Hallmark's `sloplint` script was not run, because it means executing a third-party download. The gates were checked by hand. The two waivers (app chrome nav, no marketing hero) are recorded at the top of [client/src/styles.css](client/src/styles.css).

## Horizontal scaling

The Socket.IO rooms are the logical channels. `@socket.io/redis-adapter` relays broadcasts between instances, and MongoDB remains the only durable store. Clients use **WebSocket-only transport**, so no sticky sessions are needed. The trade-off is that there is no long-polling fallback for networks that block WebSockets. To enable polling, add sticky sessions at the load balancer (for example nginx `ip_hash`).

Cross-instance delivery is verified two ways:

- [server/test/redis.test.ts](server/test/redis.test.ts) spawns two server processes and checks that a card created on one reaches a client on the other, and that presence counts sessions on both.
- The Compose stack itself load-balances every connection across `server1` and `server2`.

## Deploy (Netlify + Render + Atlas)

- **API**: [render.yaml](render.yaml) is a Render Blueprint for a single free instance. Set these values:
  - `MONGO_URL`: your Atlas connection string
  - `APP_URL` and `CORS_ORIGIN`: your Netlify URL
  - `SMTP_URL` (optional): to send invitation emails

  `JWT_SECRET` is generated for you. Leave `REDIS_URL` unset while there is only one instance. Free instances sleep when idle, so the first request after a pause is slow.
- **Frontend**: [netlify.toml](netlify.toml) builds `client/` and proxies `/api/*` to Render, so the refresh cookie stays first-party. Browsers block more and more cross-site cookies, so a direct cross-site setup would be fragile. Netlify's proxy cannot carry WebSockets, so set `VITE_SOCKET_URL` to the Render URL in Netlify's environment; the socket authenticates with the bearer token, not the cookie. If your Render hostname differs from `syncboard-api.onrender.com`, update the redirect.
- If you serve the API cross-site without a proxy instead, set `VITE_API_URL` on the client and `COOKIE_SAMESITE=none` on the server, which also makes the cookie `Secure`.

## Tests

The server tests need MongoDB and Redis. These throwaway containers avoid any local install:

```bash
docker run -d --rm --name sb-test-mongo -p 27018:27017 mongo:8
docker run -d --rm --name sb-test-redis -p 6380:6379 valkey/valkey:8-alpine
cd server && TEST_MONGO_URL=mongodb://localhost:27018 TEST_REDIS_URL=redis://localhost:6380 npm test
cd client && npm test
```

Without the variables, the tests use `localhost:27017` and `localhost:6379`, which is what CI provides.

- **Server** (Vitest, Supertest, socket.io-client), 24 tests:
  - auth, protected routes, refresh rotation, reuse detection and logout
  - owner/editor/viewer permissions over REST and sockets
  - last-owner protection
  - invitations: invite, preview, accept once, revoke, and owner-only visibility
  - member removal and leaving: cards are unassigned, and the removed user's socket is kicked and stops receiving events
  - column deletion rules
  - 80 inserts into the same gap stay in order with distinct keys, which exercises reindexing
  - payload validation, including bad JSON and oversized bodies
  - stale writes, and two simultaneous writes at the same version (exactly one wins)
  - duplicate operation delivery (applied and broadcast once)
  - live create/move/delete across clients
  - activity feed, including that it holds no private fields
  - multi-session presence, disconnect, and heartbeat expiry
  - typing indicators
  - Redis broadcast between two instances
- **Client** (Vitest): reconciliation rules and position keys.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint (Biome), type-check, tests and build for both packages, then brings up the Compose stack with `--wait` and checks `/health`.

## Load test

[k6/load.js](k6/load.js) speaks the Socket.IO wire protocol directly. Each of N clients joins the demo board, creates a card and updates it every 2 seconds. Latency is measured from one client's emit until another client receives the broadcast.

```bash
docker compose up -d --wait
docker run --rm -i --network syncboard_default -e BASE=http://client grafana/k6 run - < k6/load.js
```

Results (2026-12-01):

| Setting | Value |
|---|---|
| Environment | Windows 11, Docker Desktop, full Compose stack with 2 API instances behind nginx |
| Clients | 50 concurrent WebSocket clients |
| Duration | 60 s (150 sessions of 25 s) |
| Payload | about 300 B per `card:changed` |
| Messages | about 2,900 received per second |
| Delivery latency | **p50 8 ms, p90 82 ms, p95 97 ms**, max 186 ms |
| Unexpected conflicts | 0 |

These numbers come from one controlled local run, not from production.

## Known limits

- **Rate limiting** is a fixed one-second window per socket. A shared Redis limiter would be needed if abuse spreads across many connections.
- **Email addresses are not verified** at registration. Invitations rely on the link's token instead.
- **Column order** can't be changed yet. New columns are added at the end.
