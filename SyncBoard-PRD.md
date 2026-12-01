# SyncBoard --- Product Requirements Document

**Version:** 1.0\
**Product type:** Real-time collaborative Kanban project management
application\
**Tagline:** Work together. Stay synchronized.\
**Primary stack:** React, TypeScript, Node.js, Express, Socket.IO,
MongoDB, Redis/Valkey, Docker

## 1. Product vision

SyncBoard is a collaborative Kanban application in which multiple
authorized users can work on the same board simultaneously. Card
changes, presence and activity updates are delivered in real time
without page refreshes.

The project demonstrates WebSockets, event-driven architecture,
authorization, optimistic UI, concurrency control, testing,
containerization and CI/CD.

## 2. Problem statement

Traditional task boards can show stale state, hide concurrent activity
and silently overwrite simultaneous edits. SyncBoard provides live
synchronization while validating all operations on the server and
detecting stale writes.

## 3. Target users

-   Small teams coordinating project work.
-   Developers managing tasks and releases.
-   Project owners assigning and tracking work.
-   Viewers who need read-only project visibility.

## 4. Goals and non-goals

### Goals

-   Create boards, columns and cards.
-   Invite users and enforce owner/editor/viewer roles.
-   Synchronize card changes through Socket.IO.
-   Display online presence and typing indicators.
-   Provide optimistic UI with rollback/reconciliation.
-   Detect stale concurrent updates.
-   Maintain an activity feed.
-   Demonstrate Redis Pub/Sub across multiple Socket.IO servers.
-   Run locally using Docker Compose.
-   Validate changes with GitHub Actions.

### Non-goals for MVP

-   Full CRDT or Google-Docs-style simultaneous text editing.
-   Video/audio meetings.
-   Complex enterprise identity management.
-   Offline-first synchronization.
-   Billing and subscription management.

## 5. Roles and permissions

  Capability           Owner   Editor   Viewer
  -------------------- ------- -------- -----------------
  View board/cards     Yes     Yes      Yes
  Create/edit cards    Yes     Yes      No
  Move/reorder cards   Yes     Yes      No
  Comment              Yes     Yes      Optional policy
  Invite members       Yes     No       No
  Change roles         Yes     No       No
  Delete board         Yes     No       No

Authorization must be enforced on both REST and Socket.IO operations.
Hiding controls in the frontend is not authorization.

## 6. User stories

1.  As a user, I can register and log in.
2.  As an owner, I can create a board and invite collaborators.
3.  As an owner, I can assign owner, editor and viewer roles.
4.  As an editor, I can create, edit and move cards.
5.  As a collaborator, I can see changes without refreshing.
6.  As a collaborator, I can see who is online.
7.  As a user, I can see recent board activity.
8.  As a user, I receive a conflict response if I edit stale data.
9.  As a viewer, I cannot mutate board state.

## 7. Functional requirements

### 7.1 Authentication

-   Registration and login.
-   Secure password hashing.
-   Access-token/session management.
-   Protected REST routes.
-   Authenticated Socket.IO handshake.
-   Revalidate board membership and role for each sensitive event.

### 7.2 Board management

Users can create, list, rename and delete boards according to
permissions. Board details include name, owner, members, columns and
timestamps.

Membership must be represented explicitly, not inferred from a
client-supplied board ID.

### 7.3 Kanban workflow

Default columns:

`BACKLOG -> TO DO -> IN PROGRESS -> REVIEW -> DONE`

Users with edit permission can: - Create, edit and delete cards. - Move
cards between columns. - Reorder cards within a column. - Assign
members. - Set priority, labels and due dates. - Add descriptions and
comments. - Search and filter cards.

Card fields: - Title and description. - Board and column IDs. -
Position/order key. - Priority. - Assignee. - Labels. - Due date. -
Creator and timestamps. - Version number.

Use stable ordering values or a deliberate reindexing strategy. Avoid
relying on array index as the only persistent position.

### 7.4 Real-time synchronization

Use Socket.IO rooms scoped to a board. Suggested events:

  Event               Direction            Purpose
  ------------------- -------------------- ----------------------------
  `board:join`        Client -\> server    Request board subscription
  `board:leave`       Client -\> server    Leave board
  `card:create`       Client -\> server    Create card
  `card:update`       Client -\> server    Update card
  `card:move`         Client -\> server    Move/reorder card
  `card:delete`       Client -\> server    Delete card
  `card:changed`      Server -\> clients   Broadcast persisted change
  `presence:update`   Server -\> clients   Presence state
  `typing:start`      Client -\> server    Start typing indicator
  `typing:stop`       Client -\> server    Stop typing indicator
  `activity:new`      Server -\> clients   New activity entry

Server workflow:

1.  Authenticate socket.
2.  Validate requested board membership.
3.  Check role and payload schema.
4.  Apply an atomic database operation.
5.  Persist the activity record.
6.  Emit the resulting canonical state to authorized room members.
7.  Acknowledge the initiating client.

Persist before broadcasting so clients do not see a change that failed
to save.

Every mutation should include an `operationId` for deduplication. Use
acknowledgements with structured success/error responses.

### 7.5 Presence

-   Display active board members.
-   Track multiple sessions per user.
-   Use heartbeat or ping/pong.
-   Expire stale presence after a configurable timeout.
-   Handle disconnects and reconnects.
-   Do not treat a browser tab close event as guaranteed.
-   Keep presence ephemeral where possible; do not persist it as
    authoritative business state.

### 7.6 Optimistic UI

When a user moves a card: 1. Update the local UI immediately. 2. Send
mutation with operation ID and expected version. 3. Receive server
acknowledgement. 4. Confirm the canonical state on success. 5. Roll back
or reconcile on failure. 6. Apply remote events without applying the
same operation twice.

### 7.7 Concurrency control

Use optimistic concurrency control with a monotonically increasing
version.

Example:

``` json
{
  "cardId": "card_123",
  "expectedVersion": 4,
  "operationId": "op_456",
  "changes": {
    "title": "Updated task title"
  }
}
```

The database update must match both the card ID and expected version. If
the current version differs, return a conflict response containing the
latest permitted state or enough information for the client to refetch.

Requirements: - Atomic compare-and-update. - Increment version on
successful mutation. - Reject stale writes. - Deduplicate operation
IDs. - Reconcile remote events and local optimistic state. - Test
simultaneous edits and moves.

A CRDT is not required for the MVP. Version-based conflict detection is
sufficient for this scope.

### 7.8 Activity feed

Record: - Member joined or left (where appropriate). - Card created,
edited, moved or deleted. - Card assigned. - Due date or priority
changed. - Comment added. - Membership or role changed.

Each activity includes actor, board, entity, action, timestamp and safe
display metadata. Do not expose private fields in activity payloads.

### 7.9 Redis Pub/Sub and horizontal scaling

Use `@socket.io/redis-adapter` with a compatible Redis/Valkey
deployment.

-   Socket.IO rooms remain the logical board channels.
-   Redis adapter distributes broadcasts between server instances.
-   MongoDB remains the source of truth.
-   Do not use Redis Pub/Sub as durable event storage.
-   Configure sticky sessions if using HTTP long-polling across multiple
    instances; alternatively evaluate WebSocket-only transport and its
    trade-offs.
-   Test two local backend instances and verify cross-instance broadcast
    delivery.

The free Render deployment may remain single-instance. Demonstrate
multi-instance behavior locally with Docker Compose and document the
production scaling requirement.

## 8. Technical architecture

``` text
React + TypeScript + Vite
       |             |
     REST         Socket.IO
       |             |
       Node.js + Express + Socket.IO
                    |
          Auth + RBAC + Event handlers
               |          |
           MongoDB      Redis Adapter
               |          |
        Boards/Cards    Pub/Sub
               |
       Activity and versions
               |
      Multiple local API instances
```

## 9. Data model

  -----------------------------------------------------------------------
  Collection                          Important fields
  ----------------------------------- -----------------------------------
  `users`                             `name`, `email`, `passwordHash`

  `boards`                            `name`, `ownerId`, `createdAt`

  `boardMembers`                      `boardId`, `userId`, `role`,
                                      `joinedAt`

  `columns`                           `boardId`, `name`, `position`

  `cards`                             `boardId`, `columnId`, `title`,
                                      `position`, `version`, `assigneeId`

  `comments`                          `cardId`, `authorId`, `content`,
                                      `createdAt`

  `activities`                        `boardId`, `actorId`, `action`,
                                      `entityId`, `createdAt`

  `processedOperations`               `operationId`, `boardId`, `userId`,
                                      `result`, `createdAt`
  -----------------------------------------------------------------------

Recommended indexes: - Unique `{ boardId: 1, userId: 1 }` on
`boardMembers`. - `{ boardId: 1, columnId: 1, position: 1 }` on cards. -
`{ boardId: 1, createdAt: -1 }` on activities. - Unique or appropriately
scoped index for operation IDs.

Presence can be held in Redis with expiry rather than a permanent
MongoDB collection.

## 10. API requirements

  Method   Endpoint                            Purpose
  -------- ----------------------------------- ------------------------
  POST     `/api/auth/register`                Register
  POST     `/api/auth/login`                   Login
  POST     `/api/boards`                       Create board
  GET      `/api/boards`                       List accessible boards
  GET      `/api/boards/:id`                   Get board
  PATCH    `/api/boards/:id`                   Update board
  DELETE   `/api/boards/:id`                   Delete board
  POST     `/api/boards/:id/members`           Invite/add member
  PATCH    `/api/boards/:id/members/:userId`   Change role
  POST     `/api/boards/:id/cards`             Create card
  PATCH    `/api/cards/:id`                    Update card
  POST     `/api/cards/:id/move`               Move card
  DELETE   `/api/cards/:id`                    Delete card
  GET      `/api/boards/:id/activity`          Get activity feed

Socket.IO handles live event delivery and acknowledgements separately.

## 11. Docker and CI/CD

Docker Compose should start the complete local development stack:

-   React frontend.
-   Node.js backend.
-   MongoDB.
-   Redis or Valkey.

Command:

``` bash
docker compose up --build
```

Include: - Dockerfiles for client and server. - Health checks and
service dependencies. - Environment variable examples. - MongoDB
initialization or seed scripts. - Persistent local development
volumes. - GitHub Actions workflow for lint, type-check, unit tests,
integration tests and build.

The Compose setup must be reproducible from a clean checkout.

## 12. Non-functional requirements

-   Enforce membership and role checks on every mutation.
-   Use atomic MongoDB updates for version checks.
-   Handle reconnects and stale presence.
-   Use bounded payload sizes and event rate limits.
-   Validate all socket event payloads.
-   Avoid broadcasting private user or card fields.
-   Use structured logs and correlation/operation IDs.
-   Gracefully close sockets and database connections on shutdown.
-   Keep secrets out of source control.

## 13. Testing strategy

Use Vitest, Supertest, Socket.IO client tests and k6.

Test: - Board membership and role permissions. - Socket authentication
and room authorization. - Live card creation/update/move across
clients. - Simultaneous stale writes. - Duplicate operation delivery. -
Reconnect and presence expiry. - Activity-feed consistency. - Redis
adapter broadcast between two local server instances. - API and socket
payload validation. - Docker Compose startup and health checks.

### Target metrics (targets, not claims)

  Metric                                                  Initial target
  --------------------------------- ------------------------------------
  Concurrent simulated users                                          50
  P95 event delivery latency          \< 250 ms in controlled test setup
  API test coverage                                              \>= 80%
  Unauthorized mutations                                               0
  Unintended duplicate operations                                      0
  Stale writes                                        Correctly rejected

Measure event latency from one client operation to receipt by another
client. Report test environment, payload size, client count, p50 and
p95.

## 14. Deployment

-   Frontend: Netlify.
-   Backend: Render Node.js Web Service.
-   Database: MongoDB Atlas.
-   Redis adapter: compatible Redis/Valkey provider.
-   Local multi-instance test: Docker Compose.

Render supports WebSockets, but free services can spin down and do not
provide free horizontal scaling. A sleeping service can cause delayed
initial connections. Use a single instance for the free demo and
document multi-instance validation separately.

## 15. Definition of done

-   [ ] Authentication works.
-   [ ] Board and column management works.
-   [ ] Card CRUD and drag-and-drop work.
-   [ ] Owner/editor/viewer permissions are enforced server-side.
-   [ ] Live updates work across browser sessions.
-   [ ] Presence and typing indicators work.
-   [ ] Optimistic UI rollback/reconciliation works.
-   [ ] Stale concurrent updates are detected.
-   [ ] Activity feed is persisted.
-   [ ] Redis adapter broadcasts across two local instances.
-   [ ] Docker Compose starts the full stack.
-   [ ] GitHub Actions checks pass.
-   [ ] Load-test results and architecture documentation are published.
