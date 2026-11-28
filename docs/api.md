# HTTP API Reference

> **Status:** living spec (as-built). Source of truth for the HTTP surface of `apps/api` —
> the cross-cutting request/response rules every endpoint obeys, and the full endpoint
> catalog. Follows the [spec conventions](./README.md#conventions).

## Purpose

Give every client — the web console, the MCP server, the watcher, and operator scripts —
one authoritative contract for talking to the API. The API is the system's only writer of
record: it owns Postgres, enqueues all generative work, and exposes pure retrieval/routing
callbacks the watcher calls back into. This spec numbers the **cross-cutting normative
rules** (auth, errors, validation, pagination, CORS, rate limits, the enqueue-and-202
pattern, service-principal callbacks) as clauses `API1…`, then catalogs the endpoints as
reference tables/sections — a per-endpoint clause id would be noise for a surface this
large, so endpoints stay as reference and the *rules that govern all of them* carry the
stable ids.

The API is a [Hono](https://hono.dev) app served under `/api`. It listens on `PORT`
(default `4000`); in local development the base URL is `http://localhost:4000/api`.

> ⚠️ Drift corrected: earlier revisions of this doc described the API as "a plain Node HTTP
> server." It is a Hono app (`apps/api/src/app.ts`), fronted by `@hono/node-server`. The
> observable JSON contract is unchanged, but the framing was stale.

## Cross-cutting rules

### Transport & conventions

- **API1** — All requests and responses are JSON (`content-type: application/json`).
  Every API path is mounted under `/api`. Feature modules each own one prefix and declare
  relative paths internally; the mount map is [`app.ts`](../apps/api/src/app.ts) (see
  [Mount map](#mount-map) below).
- **API2** — An absent or empty request body deserialises to `{}` (all fields optional),
  but a body that is **present yet unparseable** is a client error: `400 invalid_json`
  (`apps/api/src/http/body.ts`), never silently swallowed into `{}`.
- **API3** — Request bodies are capped at **4 MiB**; an oversized body is rejected with
  `413 payload_too_large` before any handler runs (`bodyLimit` in `app.ts`).

### Authentication & authorization

- **API4** — When auth is enabled (`settings.auth.required`), every `/api/*` route except
  the public liveness/readiness/version probes (API5) sits behind `requireAuth`, which
  verifies an OIDC **Bearer** token (`Authorization: Bearer <jwt>`). A missing/invalid
  token is `401 unauthorized`. When auth is disabled (local dev), requests pass through
  with no principal.
- **API5** — `GET /api/health`, `GET /api/ready`, and `GET /api/version` are **public** —
  registered *before* the auth middleware so orchestrator probes need no token.
- **API6** — Endpoints declare required **scopes** via `requireScopes(...)`, which **fails
  closed**: a principal-absent request is allowed only when auth was *explicitly* disabled;
  otherwise it is `401`. A principal lacking the scope is `403 forbidden`. The scope set:

  | Scope | Grants |
  | --- | --- |
  | `read:knowledge` | Read-only reads (lists, snapshots, insights, workers, prompts, reconciliations) |
  | `ask:knowledge` | Ask / retrieve / route / questionnaire creation |
  | `feedback:questions` | Record answer feedback / gap flags on questions |
  | `manage:knowledge` | Mutating knowledge ops (questionnaire approval, indexing where required) |
  | `manage:jobs` | Enqueue/manage jobs, run maintenance triggers, watcher callbacks |
  | `manage:admin` | Runtime config read/switch and the destructive reset |

- **API7** — Scope is coarse; **flow-scoped capability** authorization (`assertCan(ctx, c,
  capability, flow)`, `apps/api/src/auth/capabilities.ts`) is the fine grain. Capabilities
  are `ask` / `read` / `manage` per flow and `admin` / `ops` on `*` only. On Entra
  (delegated scopes are not per-user) the privileged routes — config writes, question
  purge, reset, job/schedule management and maintenance triggers — additionally require
  `admin` or `ops` from a human principal's roles (`requirePrivilege`;
  [authorization.md](./authorization.md) AZ27). A flow-less/`"auto"` request
  is the wildcard case: only a `*`-scoped principal (or a genuine service principal, e.g.
  the watcher) may run it unpinned; a single-flow principal must name their flow. A flow
  the caller cannot see reads as **404** (never a cross-flow-enumerating 403).
- **API8** — **On-behalf-of delegation.** A trusted gateway holding `act:on-behalf-of`
  (the MCP service) MAY forward a verified end-user identity via the
  `X-On-Behalf-Of-Subject` / `X-On-Behalf-Of-Roles` headers; the API then authorizes as
  that user (`resolveEffectivePrincipal`). A no-op for every other caller. See
  [authorization.md](./authorization.md).

### Errors

- **API9** — Errors return a JSON body with an `error` code, e.g.
  `{ "error": "question_required" }`; some add a human-readable `message`
  (`{ "error": code, "message": "…" }`). `HttpError` (`apps/api/src/http/errors.ts`)
  carries the status, code, optional message, and optional extra response headers (e.g.
  `Retry-After`). An uncaught failure is logged server-side and returned as
  `500 { "error": "internal_error" }` — internal detail is never leaked.
- **API10** — **Validation** is standardised on `@hono/zod-validator`
  (`zValidator("json", schema, hook)`) with schemas in `features/*/schema.ts`; simpler
  routes use the `readJsonBody` helper. Both converge on the same failure shape: a
  malformed body is `400 invalid_json` (the global `onError` translates Hono's
  `HTTPException` for unparseable JSON into the standard `{ error }` shape), and a
  schema-invalid body returns the route's own `400 <code>` (e.g. `question_required`,
  `invalid_job_input`).

### Pagination, CORS, headers, rate limits

- **API11** — **Pagination.** List endpoints accept a `limit` query parameter, clamped to
  `1…200` (`parseLimit`, defaulting per-route). Paginated lists also accept `offset`
  (default `0`). Where a text filter narrows a list, `total` is the unfiltered live count
  and `matching` the count within the filter, so `offset` pages within the matches.
- **API12** — **CORS.** Defaults to open (`access-control-allow-origin: *`); `OPTIONS`
  preflight returns `204`. Set `CORS_ALLOWED_ORIGINS` (comma-separated) to restrict origins;
  with `NODE_ENV=production` the open default is refused at startup (API17). Allowed methods
  are `GET, POST, PATCH, DELETE, OPTIONS` (`PATCH` serves the seed-plan, source-conflict
  and asserted-claim edits); allowed request headers `content-type, authorization`.
- **API13** — **Security headers.** Every response carries `X-Content-Type-Options:
  nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, and
  `Strict-Transport-Security` (`secureHeaders`, run before CORS so they cover the
  short-circuited preflight). HSTS is only honoured by browsers over HTTPS; TLS termination
  is assumed upstream. The MCP HTTP server and web app emit the same headers.
- **API14** — **Rate limiting.** Two tiers throttle traffic: `ask` (cheap-but-metered ask
  traffic) and `trigger` (expensive manual maintenance triggers). Every response on a
  limited route carries `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`; an
  over-limit request is `429 rate_limited` with a `Retry-After` header. Limiting keys on
  the authenticated subject, falling back to client IP (or a shared `anon` bucket) so an
  unauthenticated route is still throttled. Disabled when `settings.rateLimit.enabled` is
  false. See [rate-limiting.md](./rate-limiting.md).

### Queue-only work & service-principal callbacks

- **API15** — **Enqueue-and-202.** Generative (chat) AI work is never run inline in a
  request — the API enqueues a job and returns **202** with `{ job, links }` (embeddings
  are the sanctioned inline exception; see [ai-jobs.md](./ai-jobs.md)). `links` always
  offers `job`/`wait`/`cancel` (`/api/jobs/:id[/wait|/cancel]`) plus a route-specific
  resource link. The client blocks on `links.wait` until the job is terminal, then reads
  the result from the resource link. Enqueue-only routes are **idempotent while queued**:
  a repeat request for a resource with a job already in flight reuses that job rather than
  enqueueing a duplicate.
- **API16** — **Service-principal callbacks.** The watcher (a service principal) calls
  back into the API for the scoped context a job needs and to record results. These are ordinary HTTP endpoints, not a side channel: the pure
  retrieval/routing callbacks (`POST /api/retrieve`, `POST /api/route`), the job
  lifecycle callbacks (`claim` / `heartbeat` / `complete` / `fail`), the maintenance
  orchestration triggers (`/api/fix-patrol/*`, `/api/source-sync/run`,
  `/api/scheduled-tasks/:key/run`), and the closure callback
  (`/api/proposals/:id/verify-closure`). The watcher itself has **no database access**.
  With auth on, the job lifecycle callbacks accept **only** a service principal — a human
  `manage:jobs` holder gets 403 ([authorization.md](./authorization.md) AZ29).
- **API26** — **Database restarts are survived, not fatal.** The shared store pool
  (`createDbPool`) MUST handle `error` events both on the pool (an idle connection dropped)
  and on every client it opens (a checked-out connection dropped, e.g. one holding an
  advisory lock): they are logged and the process carries on. A Postgres restart therefore
  fails the in-flight queries and `/api/ready` (API27) until the database is back, then the
  pool reconnects on the next checkout — it no longer crashes the API with an unhandled
  `error` event. pg-boss forwards its own pool's errors to its `error` event, which the
  broker logs.
- **API27** — **Readiness includes the knowledge index.** `GET /api/ready` is `503` until
  the knowledge index has hydrated from Postgres (`checks.knowledgeIndex`), in addition to
  the database and broker checks. A failed startup hydrate is retried in the background
  ([ingestion.md#IN28](./ingestion.md)), so the probe turns green on its own once the store
  is reachable, instead of a replica answering from an empty index while reporting ready.
- **API28** — **Long-polls stop with their client.** `GET /api/jobs/:id/wait` MUST stop
  polling the broker as soon as the request is aborted (the client disconnected): the wait
  observes the request's abort signal and clears its poll timer, rather than polling for the
  rest of `JOB_WAIT_TIMEOUT_MS` on behalf of nobody. An aborted wait answers `204` with no
  body (nobody is there to read it).
- **API31** — **Job lifecycle routes say 404 only when the job does not exist.**
  `POST /api/jobs/:id/{heartbeat,fail,cancel,retry,accept-failure}` map exactly the
  broker's `JobNotFoundError` to `404 job_not_found`; any other failure is a `500` (the
  generic `internal_error` body), so a watcher can tell "this job is gone" (stop) from "the
  API failed" (retry). They used to turn every error into a 404. The watcher retries
  `fail()` on a 5xx, 408, 429 or network error exactly as it retries `complete()`
  ([ai-jobs.md](./ai-jobs.md) J61).
- **API32** — **`POST /api/jobs` takes an allowlist of types**; internal-only types are
  `400 job_type_not_submittable` and a metered type is AI-admission-controlled
  ([ai-jobs.md](./ai-jobs.md) J67, [rate-limiting.md](./rate-limiting.md) RL30).
- **API33** — **Watcher lifecycle calls are fenced to the claimed attempt.** Heartbeat,
  complete and fail take an optional `attempt` (the job's `retryCount` at claim); heartbeat
  answers `{ job, cancelled, active }`, and a completion that did not persist (this attempt no
  longer holds the job) is `409 job_not_active` with no side effects
  ([ai-jobs.md](./ai-jobs.md) J60–J62).
- **API36** — **Release.** `POST /api/jobs/:id/release` (`{ "workerName"?, "attempt"? }`) is the
  watcher's shutdown hand-back and belongs to the same service-only lifecycle set as
  API16: it returns an `active` job to the queue, claimable at once, **without spending a
  retry**, and marks the named watcher idle ([ai-jobs.md](./ai-jobs.md) J53). It is a
  no-op `200` (the job unchanged) on a job that is not `active`, so it can never resurrect
  a cancelled, completed or failed job. With `attempt` it is fenced like the other
  lifecycle calls (API33): only the attempt the watcher claimed is released; `404 job_not_found` for an unknown id.

### Process lifecycle (shutdown)

- **API37** — **SIGTERM drains in-flight HTTP requests before teardown.** On the first
  SIGTERM or SIGINT the server stops accepting connections, closes idle keep-alive sockets,
  and lets every request already being handled finish; each such response is sent with
  `Connection: close` so the client reconnects elsewhere rather than reusing a socket on a
  stopping process. The drain is bounded by `API_SHUTDOWN_DRAIN_MS` (default 10 s); a
  handler still running at the deadline — e.g. a `GET /api/jobs/:id/wait` long-poll,
  which can wait up to `JOB_WAIT_TIMEOUT_MS` (25 s) — has its connection force-closed. In-process
  background work (merge cascades, manual task runs) is then awaited within **the same**
  window, so the total drain stays bounded by `API_SHUTDOWN_DRAIN_MS`.
- **API38** — **Teardown order, and forced exit.** Only after the drain: stop the job
  broker, then end the shared store pool (after the broker, so no store query is
  mid-flight when its connections go), then flush telemetry (last, so spans from the drain
  export). Each step runs even if an earlier one failed; the process then exits 0. A
  **second** SIGTERM/SIGINT exits 1 at once, and a backstop exits 1 if teardown has not
  finished 10 s after the drain window. The container's stop grace period MUST exceed
  `API_SHUTDOWN_DRAIN_MS` + that backstop (compose: `stop_grace_period: 30s`), and node
  MUST receive the signal directly — the image runs `tini` as PID 1 and execs node in exec
  form, never under `npm run` or a shell.

### Startup safety & flow-scoped reads

- **API17** — **Production safety.** With `NODE_ENV=production` the API MUST refuse to
  start with `AUTH_REQUIRED=false`, with any store resolving to `memory`, or with CORS
  allowing any origin, unless the matching override (`MAGPIE_ALLOW_UNAUTHENTICATED_PRODUCTION`,
  `MAGPIE_ALLOW_MEMORY_STORAGE_IN_PRODUCTION`, `MAGPIE_ALLOW_ANY_CORS_ORIGIN_IN_PRODUCTION`)
  is exactly `true` — all problems reported in one startup error
  ([configuration.md](./configuration.md#production-safety)). In every environment it MUST
  refuse to start when `MAGPIE_CHECKOUT_ROOT` or `MAGPIE_SNAPSHOT_ROOT` is not writable,
  and MUST log one `event=security_posture` line (auth required/provider/issuer/audience,
  memory-backed stores, CORS policy, overrides) plus a warning per insecure posture.
- **API18** — **Flow-scoped reads.** The `read:knowledge` reads of questions, snapshots,
  indexed knowledge (repositories and stats included), jobs, source-sync runs,
  reconciliation decisions, maintenance runs and questionnaires (plus their imports and
  seed plans) apply the flow-scoped capabilities: lists are filtered to the caller's
  readable flows with totals over the visible set, a cross-flow id is a `404`, and job
  content from other flows is redacted rather than hidden
  ([authorization.md](./authorization.md) AZ30–AZ34, AZ37). Unchanged when no
  `KNOWLEDGE_ROLE_GRANTS` are configured, with auth off, and for service principals.

## Mount map

Verified against [`apps/api/src/app.ts`](../apps/api/src/app.ts). Each prefix is one
feature module under `apps/api/src/features/<name>/routes.ts`.

| Prefix | Module | Surface |
| --- | --- | --- |
| `/health`, `/ready`, `/version` | (inline in `app.ts`) | Public probes (API5) |
| `/config`, `/admin` | `config` | Runtime config read/switch, destructive reset |
| `/ask` | `ask` | Enqueue an answer (202) |
| `/retrieve`, `/route` | `retrieve`, `route` | Pure watcher callbacks (see [retrieval.md](./retrieval.md)) |
| `/knowledge` | `knowledge` | Search, sections, indexing, repos/documents/stats |
| `/questions` | `questions` | Question logs, parked queue, feedback, gap flags |
| `/gaps` | `gaps` | Gap candidates, clusters, reconcile |
| `/questionnaires` | `questionnaires` | Bulk question batches; `POST` body `{name, flowId, questions[], direction?}` (direction ≤2000 chars, set at creation and immutable — see [questionnaires.md](./questionnaires.md) Q4a) |
| `/flows`, `/seed-plans` | `seed` | Seeding plans (outline → approve) |
| `/proposals` | `proposals` | Draft/review/publish/merge/verify |
| `/source-sync` | `source-sync` | Source-change sync runs |
| `/source-map` | `source-map` | Navigation hints for source-grounded jobs |
| `/source-conflicts` | `source-conflicts` | Register of disagreements between sources |
| `/fix-patrol` | `patrol` | Correctness/editorial patrol triggers |
| `/maintenance-runs` | `maintenance-runs` | Run history |
| `/scheduled-tasks` | `scheduled-tasks` | Schedule list, settings, run-now |
| `/jobs` | `jobs` | Job CRUD + watcher lifecycle callbacks |
| `/workers` | `workers` | Connected-watcher registry |
| `/prompts` | `prompts` | Static prompt catalog |
| `/snapshots` | `snapshots` | Per-flow fetched snapshots |
| `/reconciliations` | `reconciliations` | Reconciler clustering decisions |
| `/insights` | `insights` | Read-only aggregation series |

---

# Endpoint catalog

## Health & Config

### `GET /api/health`

Liveness check. Public (API5).

```json
{ "ok": true, "service": "markdown-magpie-api" }
```

### `GET /api/ready`

Deep readiness check, in contrast to `/health`'s shallow liveness. Verifies the running
process can actually serve traffic: Postgres is reachable (`SELECT 1` via the shared
connection pool), the pg-boss job broker has started, and the knowledge index has hydrated
from storage (API27). Public (API5), so orchestrator probes need no token. Returns `200`
when ready and `503` otherwise, with a body reporting each dependency:

```json
{ "ready": true, "checks": { "database": true, "broker": true, "knowledgeIndex": true } }
```

Use `/ready` for readiness/startup probes (gate traffic on dependencies) and `/health`
for liveness probes (restart on a hung process). An all-in-memory build (e.g. tests) has
no Postgres dependency, so `database` is reported `true`.

### `GET /api/version`

Identity of the running build, so clients can tell which commit is live. Public (API5).
The values are baked into the container image at build time (see the Dockerfile `ARG`s and
`.github/workflows/publish-image.yml`): `sha` is the deployed commit's short SHA,
`commitMessage` its subject line, and `committedAt` the commit's committer date (i.e. the
merge time) as an ISO-8601 string. All three are `null` when the image was built without
those args (local development), in which case the console shows a "Development" build.

```json
{
  "sha": "a97380b",
  "commitMessage": "fix: write folded content into a changeset survivor's primary entry",
  "committedAt": "2026-06-29T22:14:03+01:00"
}
```

### `GET /api/config` · `POST /api/config`

Scope `manage:admin`; on a provider without per-user scopes (Entra) both also need the
`admin` role ([authorization.md](./authorization.md) AZ27).

`GET` returns the resolved runtime configuration: API settings, storage backends (with the
database URL masked), configured knowledge repositories, provider settings and secret
presence (`set` / `not set`), the AI runtime (current provider plus the available
providers), the parsed `AI_PRICING` token-price table (`aiPricing.entries`, echoed
verbatim — prices are not secrets, and this is how an operator verifies the table the API
actually loaded), watcher settings, and retrieval settings including `retrieval.mode`
(`hybrid` or `keyword`) and a plain-language `reason`.

`POST` switches the active AI provider at runtime. Accepts either a flat or nested shape:

```json
{ "aiProvider": "openai-compatible" }
```

```json
{ "ai": { "provider": "openai-compatible" } }
```

- `200` — returns the updated config (same shape as `GET`).
- `400 valid_ai_provider_required` — provider missing or unrecognised.
- `400 unsupported_ai_provider` — the provider is not configured by environment variables.

See [chat-providers.md](chat-providers.md) for provider configuration.

### `POST /api/admin/reset`

Resets the application to its fresh-from-`.env` state. Intended for demos. Requires the
`manage:admin` scope **and** the `admin` capability (`assertCan(ctx, c, "admin",
undefined)`) — `admin` is only ever granted on the `*` flow (a super-admin role), so a
routine admin cannot erase everyone's knowledge base by scope alone.

> ⚠️ Drift corrected: earlier revisions of this doc claimed this endpoint is
> "unauthenticated." That is stale — it sits behind `requireAuth` and now requires
> `manage:admin` + the `admin` capability (`apps/api/src/features/config/routes.ts`). It
> remains **destructive** and should still not be casually exposed in production.

Clears all questions (and their citations), proposals, gap clusters, jobs, and the indexed
knowledge (sections, documents, repositories); resets the runtime AI provider to the
`.env` default; then re-syncs the configured git checkouts and re-indexes the configured
knowledge sources.

Request body: none.

Response `200`:

```json
{
  "ok": true,
  "reindexed": 1,
  "failures": [],
  "stats": { "repositoryCount": 1, "documentCount": 12, "sectionCount": 48 }
}
```

`failures` lists any configured source that could not be re-indexed (`{ "target": "<flow
or repository id>", "message": "<reason>" }`); the clear still completes fully even if
re-indexing a source fails.

## Knowledge

### `POST /api/ask`

Scope `ask:knowledge`, rate tier `ask`, flow-scoped via `assertCan(…, "ask", flow)`.
Answers a question from indexed Markdown context.

```json
{ "question": "How do I rollback a hotfix?", "flow": "docs", "conversationId": "..." }
```

- `flow` (optional) pins the question to a configured flow id; absent/`"auto"` lets the
  watcher route. An unknown id is a `400 unknown_flow`.
- `conversationId` (optional, #239) attaches a **follow-up** to a prior exchange for a
  multi-turn conversation. Pass the `conversationId` returned by the previous ask; a
  malformed (non-UUID) value is rejected. Absent starts a new conversation (the API mints
  an id and returns it either way).
- `400 question_required` — empty or missing question.
- `202` — `{ "questionId": "...", "conversationId": "...", "job": Job, "links": {
  "question": "/api/questions/:id", "job": "/api/jobs/:id", "wait": "/api/jobs/:id/wait",
  "cancel": "/api/jobs/:id/cancel" } }`. An `answer_question` job is enqueued for a watcher
  and the question log is written immediately with unknown confidence (API15). Block on
  `links.wait` until the job is terminal, then read the answer from `links.question`. The
  watcher answers via an agentic retrieval loop: it routes the question to a flow, retrieves
  scoped context (weak matches below a relevance floor are dropped, so a question nothing
  answers yields no citations), and may run bounded follow-up searches within that flow
  before answering — citing only the sections it used. See [retrieval.md](./retrieval.md),
  [ai-jobs.md](ai-jobs.md), and [question-logging.md](question-logging.md).

  **Multi-turn (#239).** When `conversationId` names an existing conversation, the API
  reconstructs the bounded recent Q&A turns (last N, each answer char-capped) and the
  conversation's **sticky flow** (the most recent prior turn's flow), and passes both on
  the job input (`priorTurns`, `conversationFlowId`). The watcher then **condenses** the
  follow-up into a self-contained question — `"what about the EU?"` → `"What is the data
  retention policy for the EU region?"` — and uses it for routing, retrieval, answering, and
  grounding, so terse follow-ups resolve pronouns/ellipsis and retrieve well. Routing is
  sticky within the conversation (an explicit `flow` still overrides it). Condensation
  happens in the watcher, never inline in the API (queue-only). The condensed standalone
  form is stored on the question log so gap candidacy/clustering key off the resolved
  intent, not the terse follow-up. Streaming responses remain out of scope — the `202` +
  `links.wait` model is unchanged.

### `POST /api/retrieve` · `POST /api/route`

Watcher callbacks (API16), scope `ask:knowledge`, rate tier `ask`, flow-scoped via
`assertCan(…, "ask", flow)`. Both are **pure** — no model call beyond query-time embeddings,
no side effects — the watcher's only reach into retrieval/routing. Full behaviour is
specified in [retrieval.md](./retrieval.md#http-endpoints).

- `POST /api/retrieve` — `{ question, flowId?, limit?≤50 }` → `{ "sections": [
  DocumentSection, ... ], "retrievalMode", "candidateCount" }`, or
  `422 { "error": "unknown_flow" }`. Applies the relevance floor; an empty result is a
  knowledge gap, not a weak answer. Each returned section carries an optional
  `lastChanged: { changedAt, cause, summary? }` — the newest knowledge-change-log entry
  for its `(documentId, anchor)`, attached after the floor in one batched lookup and
  absent when the log has nothing for that section (see
  [knowledge-changes.md](./knowledge-changes.md) KC-8). It is context for the answer,
  never a ranking axis.
- `POST /api/route` — `{ question, flows[] }` → `{ "status": "routed", flowId, confidence,
  margin }` or `{ "status": "abstain" }`. Embedding-first; the `routingSummary` is resolved
  server-side from live config, never trusted from the body.

### `GET /api/knowledge/search?q=<query>&limit=<n>`

Searches indexed sections. `limit` defaults to `5`. When hybrid retrieval is active
(Postgres + embeddings configured), results are ranked by Reciprocal Rank Fusion of
pgvector nearest-neighbour and keyword scores; otherwise keyword scoring is used. Each
result carries a `[0,1]` relevance score.

- `400 query_required` — missing `q`.
- `200` — `{ "sections": [ DocumentSection, ... ] }`.

Flow-scoped (API18): only the destinations of flows the caller holds `read` or `ask` on are
searched; a caller with neither on any flow gets an empty result.

### `GET /api/knowledge/sections/:id`

Resolves one indexed section in full — the lookup behind MCP's `kb_citation`, which
expands a citation's excerpt into the complete evidence passage.

- `404 section_not_found` — the id is not in the index (e.g. the section was re-indexed
  away), or it belongs to a flow the caller holds neither `read` nor `ask` on (API18).
- `200` — `{ "section": DocumentSection }`.

### `POST /api/knowledge/repositories/index`

Indexes the destination KB for a configured flow. See [ingestion.md](ingestion.md). Scope
`manage:knowledge`; on Entra also the `ops` role (AZ27), checked before the `trigger`
rate limit.

```json
{ "flowId": "docs" }
```

`flowId` must match an entry in `KNOWLEDGE_FLOWS`. The API indexes that flow's destination
repository/folder, which is the curated KB used by `/ask` and MCP. `repositoryId` remains
accepted as a direct destination ID for compatibility. Arbitrary `localPath` values are
rejected while configured destinations exist.

For older single-repository deployments, `KNOWLEDGE_REPOSITORIES` and `KNOWLEDGE_REPO_PATH`
are still used as fallbacks when `KNOWLEDGE_SOURCES` / `KNOWLEDGE_DESTINATIONS` are unset.

- `400 configured_repository_required` — multiple repositories are configured and no valid ID was supplied.
- `400 local_path_not_allowed` — a client attempted to submit an arbitrary server path.
- `400 local_path_required` — no repository is configured and no legacy path was supplied.
- `200` — an indexed-repository summary: `{ repository, documentCount, sectionCount, commitSha }`.

### `GET /api/knowledge/repositories`

Lists indexed repositories, paginated (API11). Flow-scoped (API18): only the destinations
of flows the caller holds `read` or `ask` on, and `total` counts the same set.

```json
{ "repositories": [ RepositoryRef, ... ], "total": 1 }
```

### `GET /api/knowledge/documents`

Lists indexed documents, sorted by path, paginated (API11). Flow-scoped (API18): only
documents in destinations of flows the caller holds `read` or `ask` on, and `total` counts
the same set.

```json
{ "documents": [ KnowledgeDocument, ... ], "total": 12 }
```

### `GET /api/knowledge/stats`

Index counts. Flow-scoped (API18): a restricted caller's counts cover only the destinations
of flows it holds `read` or `ask` on.

```json
{ "repositoryCount": 1, "documentCount": 12, "sectionCount": 84 }
```

### `GET /api/knowledge/citation-usage`

How often each part of the knowledge base has actually been cited by an answer, so a
knowledge-base trim has evidence behind it. See
[question-logging.md](question-logging.md#citation-usage) for what counts as a use.

| query | default | meaning |
| --- | --- | --- |
| `group` | `section` | `section` or `document`. The document rollup is the trim unit — files are what get deleted. |
| `sort` | `least` | `least` (never-cited first, then coldest), `most`, or `recent`. |
| `limit` / `offset` | `50` / `0` | Page over the ranked set; `total` is the unpaginated count. |
| `repositoryId` | — | Narrow to one indexed destination. |

Flow-scoped (API18): the report covers only destinations of flows the caller holds `read` or
`ask` on, and then omits usage of documents no longer indexed.

- `400 invalid_group` / `400 invalid_sort` — unrecognised value.
- `200` —

```json
{
  "summary": {
    "indexedSections": 84, "citedSections": 31, "uncitedSections": 53,
    "indexedDocuments": 12, "citedDocuments": 7, "uncitedDocuments": 5,
    "totalCitations": 96, "unindexedUsageRows": 2
  },
  "rows": [
    { "key": "kb:onboarding.md", "documentId": "kb:onboarding.md", "path": "onboarding.md",
      "label": "Onboarding", "citationCount": 0, "indexed": true,
      "citedSectionCount": 0, "sectionCount": 6 }
  ],
  "total": 12
}
```

A row's `citationCount` counts distinct questions, not answer writes. `indexed: false`
marks a counter whose section is no longer in the index — a renamed heading, or cited
content that has since been removed; `unindexedUsageRows` totals them. Section rows carry
`anchor` and the section heading as `label`; document rows carry `citedSectionCount` /
`sectionCount` and the document title.

### `GET /api/knowledge/changes`

The knowledge change log: what changed in the destination knowledge base, when, and what
caused it. Written by the index-time diff, so an entry always describes a change that took
effect — including a hand edit or a merge that landed outside Magpie. See
[knowledge-changes.md](knowledge-changes.md). Read-only metadata about the corpus; the log
never enters retrieval.

| query | default | meaning |
| --- | --- | --- |
| `flowId` | — | One flow's feed. Resolved through the flow's destination at write time, so this is an index scan, not a join back through config. |
| `documentId` | — | One document's timeline (`<repositoryId>:<path>`). |
| `sourceId` | — | Only changes attributed to that upstream source. |
| `since` / `until` | — | Half-open window on `changedAt`: `since` inclusive, `until` exclusive. Any parseable instant, including a bare date. |
| `cause` | — | `gap` \| `source_sync` \| `patrol` \| `seed` \| `external`. |
| `kind` | — | `document_added` \| `document_removed` \| `section_added` \| `section_removed` \| `section_changed`. |
| `limit` / `offset` | `50` / `0` | Page over the window, newest first. |

Filters compose (each is an AND), and the summary describes the same filtered window the
rows page through — not the whole table.

- `400 invalid_cause` / `400 invalid_kind` / `400 invalid_since` / `400 invalid_until` —
  an unrecognised enum value or an unparseable instant. A filter is never silently ignored.
- `404 flow_not_found` / `404 document_not_found` — unknown, or in a flow the caller cannot
  read. Cross-flow ids read as 404, not 403 ([authorization.md](authorization.md)).
- `200` —

```json
{
  "changes": [
    { "id": "…", "repositoryId": "billing-kb", "documentId": "billing-kb:rates.md",
      "path": "rates.md", "anchor": "rate-tiers", "heading": "Rate tiers",
      "kind": "section_changed", "changedAt": "2026-08-12T09:14:02.000Z",
      "commitSha": "9f1c…", "cause": "source_sync", "proposalId": "p-42", "jobId": "j-7",
      "sourceId": "product-repo", "sourceFromSha": "a1b2f3", "sourceToSha": "c3d4e5",
      "summary": "Sync docs to product-repo changes", "flowId": "billing",
      "upstream": { "changedFileCount": 1412, "examinedFileCount": 1000 } }
  ],
  "summary": {
    "total": 1, "documentsTouched": 1,
    "byKind": { "document_added": 0, "document_removed": 0, "section_added": 0,
                "section_removed": 0, "section_changed": 1 },
    "byCause": { "gap": 0, "source_sync": 1, "patrol": 0, "seed": 0, "external": 0 },
    "logStartedAt": "2026-08-01T10:00:00.000Z"
  },
  "limit": 50, "offset": 0
}
```

`logStartedAt` is the earliest instant recorded **in the requested scope**, ignoring the
time window — the log starts at install and never backfills, so an empty window reads as
"nothing recorded yet" rather than "nothing changed". It is absent when the scope has
recorded nothing at all.

`upstream` appears on a `source_sync` entry whose sync run still resolves:
`changedFileCount` is the true number of files the commit range touched and
`examinedFileCount` how many of them the run materialized (`SOURCE_SYNC_MAX_CHANGED_FILES`,
default 1000). Where a surface shows the commit range it must show both — a change log that
implies completeness it does not have is the failure mode most worth avoiding.

## Questions & Gaps

See [question-logging.md](question-logging.md) for the recorded fields and lifecycle, and
[gaps-and-maintenance.md](./gaps-and-maintenance.md) for the gap subsystem.

### `GET /api/questions?limit=<n>&offset=<n>&q=<text>`

Lists question logs (newest first), paginated (API11). `limit` defaults to `50` (capped at
`200`), `offset` to `0`. `q` (optional) narrows the list to questions whose text contains
it — a case-insensitive literal substring, not a pattern. `total` is the unpaginated count
of all listable (live) questions; `matching` is the count within the `q` filter (equal to
`total` when `q` is absent), so `offset` pages within the matches. The console's Ask page
drives its search box and Newer/Older pager off this: the pager walks `matching`, the
sidebar badge shows `total`. Flow-scoped (API18): only questions in flows the caller holds
`read` on, and both totals count the same visible set.

```json
{ "questions": [ QuestionLog, ... ], "total": 123, "matching": 7 }
```

### `GET /api/questions/parked?limit=<n>`

Lists questions **parked awaiting a human** — their gap-closure verification failed past
the retry cap, so they are frozen from auto-redrafting (see
[question-logging.md](./question-logging.md)). `limit` defaults to `50`. Registered before
`/:id`, so `parked` is never read as a question id.

```json
{
  "questions": [
    { "questionId": "...", "question": "...", "flowId": "...", "summary": "...", "note": "why the merge still fell short", "parkedAt": "..." }
  ],
  "proposals": [
    { "proposalId": "...", "title": "...", "reason": "triggering_question_deleted" }
  ]
}
```

`questions` are the parked questions an operator can act on (retry / dismiss below).
`proposals` are the edge case where a merged proposal parked (`closure_status =
needs_attention`) but its triggering question log was deleted, so there is no parked
question to act on — surfaced read-only so the escalation is not invisible. Both lists are
filtered to flows the caller holds `read` on (API18).

### `GET /api/questions/:id`

- `404 question_not_found` — no such question, or it is in a flow the caller cannot read
  (API18). The `/:id/feedback` and `/:id/gap*` actions below also 404 a question in a flow
  the caller holds neither `read` nor `ask` on.
- `200` — `{ "question": QuestionLog }`.

### `DELETE /api/questions/:id?scrub=<bool>`

Purges a logged question — e.g. one that contained sensitive information. Requires the
`manage:admin` scope (destructive and irreversible, like the config/reset endpoints). Two
modes:

- default (`scrub` omitted/false) — deletes the question row; the DB cascade takes its
  `answer_citations`, `question_gaps` and (via the gap FK) `gap_cluster_memberships`.
  Downstream clusters and proposals are left untouched.
- `?scrub=true` — also cleans the artifacts the question's text propagated into: any gap
  cluster its gaps belonged to is dismissed and its label overwritten when it empties, or
  its representative embedding cleared (lazy recompute) when other gaps remain; every
  **unpublished** proposal the question seeded (`triggeringQuestionIds`) is deleted, while
  every **published** one (a pushed branch / open PR / merged doc) is left intact and
  returned as a warning.

Deleting only purges Magpie's stored copy; it cannot retract text already sent to the AI
provider or already published to a PR — hence the warnings.

- `404 question_not_found`.
- `200` — `{ "deleted": { "question": true, "gaps": <n>, "clustersDismissed": <n>,
  "clustersRecomputed": <n>, "proposals": <n> }, "warnings": [ { "proposalId": "...",
  "title": "...", "status": "pr-opened", "pullRequestUrl": "..." } ] }`.

### `POST /api/questions/:id/feedback`

Scope `feedback:questions`. Records helpful/unhelpful feedback on an answer.

```json
{ "feedback": "helpful" }
```

- `400 valid_feedback_required` — value is not `helpful` or `unhelpful`.
- `404 question_not_found`.
- `200` — `{ "question": QuestionLog }`.

Feedback is the answer-quality axis. Whether the answer exposed a knowledge gap is tracked
separately (see below) and the two can both be set on the same question.

`unhelpful` on a **confident** (high/medium) live answer additionally raises a server-side
`feedback` gap — the user rejected an answer the system believed in, which enters gap
candidacy the way followup misses do (see [question-logging.md](question-logging.md)).
Flipping the feedback back to `helpful` withdraws the live feedback gap. Low/unknown-
confidence answers raise no feedback gap (their misses already record `auto` gaps).

### `POST /api/questions/:id/gap`

Scope `feedback:questions`. Manually flags a question as a knowledge gap the automatic
detection missed. The optional `summary` becomes the gap summary used for clustering; when
omitted it falls back to the question's existing gap summary, then to the question text.

```json
{ "summary": "Adoption process is undocumented" }
```

- `404 question_not_found`.
- `200` — `{ "question": QuestionLog }`.

### `DELETE /api/questions/:id/gap`

Scope `feedback:questions`. Clears the manual knowledge-gap flag. Any automatically-detected
`gap_summary` is left intact, so un-flagging never removes a gap the system found on its
own.

- `404 question_not_found`.
- `200` — `{ "question": QuestionLog }`.

### `POST /api/questions/:id/gap/retry`

Scope `feedback:questions`. Human **retry** on a parked question: re-admits it to the draft
pipeline with a fresh retry budget (ends the failed verification lineage; re-files the gap
with its note when the underlying gap is gone). No-op (still `200`) if the question exists
but is not parked.

- `404 question_not_found`.
- `200` — `{ "question": QuestionLog }`.

### `POST /api/questions/:id/gap/dismiss`

Scope `feedback:questions`. Human **dismiss** on a parked question: abandons the topic by
dismissing every live gap for the question. No-op (still `200`) if the question exists but
is not parked.

- `404 question_not_found`.
- `200` — `{ "question": QuestionLog }`.

### `GET /api/gaps/candidates?limit=<n>`

Lists knowledge-gap candidates grouped by gap summary. Candidacy keys on the question's
unresolved gap rows, not its answer confidence: `auto` gaps (a declared whole-question
miss — the answer ships at `low`, or at `medium` for a substantive partial answer),
`followup` gaps (raised alongside confident answers), and `manual` flags all qualify.
`limit` defaults to `50`.

```json
{ "gaps": [ GapCandidate, ... ] }
```

### `GET /api/gaps/clusters?limit=<n>`

Returns the **persisted** gap clusters the reconciler maintains — sets of related gaps that
a single proposal could resolve (e.g. "do cats like cheese?", "is cheese bad for cats?" and
"what if a cat eats lots of cheese?" form one cluster). This is a fast read straight from
the store with **no model call**: clustering happens in the background reconciler, not on
this request. Only `active` clusters are returned. `limit` defaults to `50`.

```json
{ "clusters": [ PersistedGapCluster, ... ] }
```

Each `PersistedGapCluster` has `{ id, title, summaries, questionIds, count, rationale?,
flowId?, status, proposalId?, proposalStatus?, lastReconciledAt }`:

- `status` — always `"active"` for clusters returned here (frozen clusters are historical and omitted).
- `proposalId` / `proposalStatus` — the proposal linked to the cluster, if one has been drafted.
- `lastReconciledAt` — when the reconciler last touched the cluster.

### `POST /api/gaps/reconcile`

Scope `manage:jobs`, rate tier `trigger`. Drives one reconcile pass for a flow (holds the
Postgres advisory lock, clusters, and either drafts or — when the cluster set needs
re-judging — enqueues the reshape and returns, leaving drafting to the reshape's
completion). Never waits on an AI job. Body `{ "flowId": string }` (required).
The `process_gaps_to_pull_requests` maintenance job POSTs here on its ~10-minute cron. See
[gaps-and-maintenance.md](./gaps-and-maintenance.md#the-reconciler).

### `POST /api/gaps/clusters/:id/proposal`

Scope `manage:knowledge`, plus `manage` on the cluster's flow. Manually drafts one proposal for a persisted cluster, links the
proposal to the cluster, and queues it for publication. The cluster's own flow routes the
draft, so the body is optional:

```json
{ "targetPath": "optional/path.md", "destinationId": "optional-destination" }
```

Both fields are optional and override the flow's defaults when supplied; `destinationId`
must be the cluster flow's own destination unless the caller holds `manage` on `*`
([authorization.md AZ38](./authorization.md)). Drafting is enqueue-only: the response is
`{ "ok": true, "job": Job }`, and the proposal is created when the watcher completes the
`draft_markdown_proposal` job.

- `404 cluster_not_found` — no active cluster with that id (or one in a flow the caller cannot read).
- `404 destination_not_found` — `destinationId` is not the cluster flow's destination, for a
  caller without `manage` on `*`.

## Seeding (plans)

Seeding is plan-centric — see the Seeding section in [ai-jobs.md](ai-jobs.md#seeding-a-flow)
and [flows-and-seeding.md](./flows-and-seeding.md) for the full lifecycle. All seeding
routes require the `manage:jobs` scope plus `manage` on the plan's flow; unknown/cross-flow
ids read as `404` (API7).

### `POST /api/flows/:flowId/outline`

Proposes a seed plan: enqueues the source-grounded `outline_flow_seed` planning job (no
topic — the body is `{ "notes"?: string }`, an optional steer for this run). Enqueue-only:
returns `{ "ok": true, "jobId": string, "reused": boolean }`; `reused: true` means an
outline run for this flow was already in flight and its job id was returned instead. The
persisted plan is created by the job's completion handler.

### `GET /api/flows/:flowId/seed-plans` · `GET /api/seed-plans/:id`

List a flow's plans (newest first, `{ "plans": [SeedPlan, ...] }`) or fetch one
(`{ "plan": SeedPlan }`). A `SeedPlan` carries `{ id, flowId, status, origin, charter?,
persona?, charterProposed, personaProposed, items, rationale, notes?, outlineJobId,
sourceHash, createdAt, updatedAt }`; each item has a stable `id`, a per-item `status`
(`proposed | approved | dismissed`) and, once approval enqueued its draft, a `draftJobId`.
Every `/api/seed-plans/:id` route needs `manage` on the plan's flow; a plan the caller
cannot manage reads as `404 plan_not_found`, like a missing one (API18).

### `PATCH /api/seed-plans/:id`

Reviewer edits — `{ "charter"?, "persona"?, "items"?: [{ id, title?, targetPath?,
coverage?, questions?, status? }] }`. Only while the plan is `proposed`; afterwards
`409 plan_not_editable`.

### `POST /api/seed-plans/:id/approve`

Flips the plan to `approved` and enqueues one `draft_seed_document` per non-dismissed item
(carrying the plan's run-scoped charter/persona and `seedPlanId`). Returns
`{ "plan": SeedPlan, "jobIds": string[] }`. Replay-safe: items that already recorded a
`draftJobId` are skipped, so re-approving after a mid-loop enqueue failure completes the
remainder. `400 coverage_required` when an approvable item has no coverage;
`409 plan_not_approvable` for dismissed/superseded plans.

### `POST /api/seed-plans/:id/dismiss`

Dismisses a `proposed` plan (`409 plan_not_dismissable` otherwise). Dismissal is sticky for
the sparse-flow bootstrap: the plan's source hash suppresses re-proposal until the flow's
sources change.

### `POST /api/flows/:flowId/seed-bootstrap/run`

Thin orchestration endpoint the maintenance watcher's `seed_bootstrap` runner POSTs (rate
limited on the `trigger` tier). Checks the sparse-flow guards and, when they all pass,
enqueues an auto-origin planning run. Returns `{ "enqueued": boolean, "reason"?: string,
"outlineJobId"?: string }` — `reason` names the guard that no-oped the tick (`no_sources |
kb_populated | plan_pending | outline_in_flight | seed_proposals_open |
dismissed_unchanged`).

> The legacy raw-items `POST /api/flows/:flowId/seed` endpoint is **removed** — plan
> approval is the only drafting entry point.

## Questionnaires

Bulk question batches with verbatim answer reuse — see [questionnaires.md](questionnaires.md)
for the model (match top-N → deterministic fast-path or reconcile → drip → approve → export).

### `POST /api/questionnaires`

`{ "name": string, "flowId": string, "questions": string[] }` (1–500 questions). Creates the
batch, runs matching + the deterministic fast-path check inline (embeddings only — any
candidate the fast-path can't confirm is instead primed into the answer drip for
reconciliation), and starts the answer drip. Returns `201 { "questionnaire": Questionnaire
}`. `404 flow_not_found` for an unknown flow; `ask:knowledge` scope + flow `ask` capability;
`trigger` rate tier.

### `GET /api/questionnaires` / `GET /api/questionnaires/:id`

Summaries (with per-status counts) / the full worksheet. Reading a worksheet also resumes a
stalled answer drip. `read:knowledge` + flow `read`: the list holds only readable flows'
questionnaires, and unknown or cross-flow ids read as 404 — on the export and approve
routes too (API18).

### `GET /api/questionnaires/:id/export?format=md|csv`

The worksheet as a downloadable Markdown or CSV file.

### `POST /api/questionnaires/:id/items/:itemId/approve` / `POST /api/questionnaires/:id/approve-reused`

Approve one answered item (409 `not_answered` otherwise) or every reused item. Approval
admits the answer into the match corpus for future questionnaires and snapshots its citation
fingerprints. `manage:knowledge` + flow `manage`.

## Proposals

See the Proposal Review and Storage sections in [ai-jobs.md](ai-jobs.md) and
[gaps-and-maintenance.md](./gaps-and-maintenance.md). Proposal routes are flow-scoped
(API7): an id the caller cannot read reports `proposal_not_found`; readable but lacking
`manage` on the flow reports `forbidden`.

### `GET /api/proposals?limit=<n>&status=<status>`

Lists proposals, newest first. `limit` defaults to `50`.

By default the list is the active inbox: it omits the **settled** statuses (`merged`,
`rejected`, `superseded`) so nothing terminal lingers there with no available action. Pass
`status=<status>` to fetch exactly one status instead — including the settled ones — so
history stays reachable (e.g. `status=superseded` to audit what was folded away). An
unrecognised `status` is ignored and the default inbox is returned.

```json
{ "proposals": [ Proposal, ... ] }
```

### `POST /api/proposals/from-gap` &nbsp;·&nbsp; `POST /api/proposals/from-gaps`

Drafts **one** `draft_markdown_proposal` from one or more known gap candidates. Use
`from-gaps` with a `summaries` array to draft a single proposal that covers a confirmed
cluster of related gaps; `from-gap` with a single `summary` remains for the one-gap case.
Both routes accept either field — `summary` and `summaries` are merged and de-duplicated —
so a cluster of three cheese gaps produces a single proposal instead of three near-identical
ones. Evidence and triggering questions are unioned across every gap in the request.

```json
{
  "summaries": [
    "whether cats like cheese",
    "health impact of cheese on cats",
    "consequences of cats eating large amounts of cheese"
  ],
  "sourceIds": ["agent", "flowerbi"],
  "destinationId": "flowerbi-docs"
}
```

`sourceIds` and `destinationId` are optional. At least one summary must match an existing
gap candidate. When omitted (or `sourceIds` is empty), the draft uses the resolved flow's own
sources and destination; with no resolved flow, the first three configured sources and the
only configured destination when one exists. Overrides are held to the flow
([authorization.md AZ38](./authorization.md)): unless the caller holds `manage` on `*`, every
`sourceIds` entry must be one of the flow's sources and `destinationId` must be the flow's
destination.

The proposal's location is owned by the system, not the caller: the file lands at
`<destination docs subpath>/<title-slug>.md` (repository root when the destination has no
configured subpath). This keeps every proposal's folder structure consistent on its branch.
A `targetPath` field in the request body is accepted for backward compatibility but no
longer determines where the file is written.

Drafting is **enqueue-only**: the route records the request and enqueues a
`draft_markdown_proposal` job; the watcher runs the generative work and the proposal is
created later by the job-completion path. The route never drafts inline.

- `400 gap_summary_required` — empty or missing summary.
- `403 forbidden` — the caller lacks `manage` on `flowId` (or names no flow without `manage` on `*`).
- `404 gap_candidate_not_found` — no candidate matches the summary.
- `404 source_not_found` / `404 destination_not_found` — an override names a source or
  destination outside the flow (or one that does not exist), for a caller without `manage` on `*`.
- `202` — `{ "job": Job, "links": { "job": "/api/jobs/:id", "wait": "/api/jobs/:id/wait", "cancel": "/api/jobs/:id/cancel", "proposals": "/api/proposals" } }`.

### `POST /api/proposals/bulk`

One review action applied across many proposals — the console's bulk bar. Outcomes are
strictly **per id**: a bad id (unknown, cross-flow, wrong status, PR-tracked) is reported
for that id and never fails the rest of the batch, so the response is always `200` with a
results array (`400` only for a malformed body). Ids are processed sequentially so a batch
of local-git merges contends for the destination checkout lock one at a time.

```json
{ "action": "ready", "ids": ["<proposal-id>", "..."] }
```

`action` is one of `ready`, `publish`, `merge`, `reject`; `ids` holds 1–100 proposal ids.
Each id composes the matching single-item behaviour:

- `ready` — `draft → ready`; any other status reports `invalid_status`.
- `publish` — enqueue-only publication of a `ready` proposal (the same pre-flight and
  `publish_proposal` job as `POST /:id/publish`); the per-id result carries the `job`. Like
  the single route, a proposal whose publish is already in flight reuses that job rather
  than enqueueing a duplicate.
- `merge` — local-git `branch-pushed` proposals git-merge exactly like `POST /:id/merge`;
  hosted `branch-pushed` proposals without a pull request take the manual no-PR merge of
  `POST /:id/status`. A proposal with a live pull request reports
  `proposal_merge_tracked_by_pull_request` (its merge is owned by the PR poller). The merge
  cascade is scheduled once per newly-merged id — a retried batch cannot re-run it.
- `reject` — local-git `branch-pushed` proposals are binned like `POST /:id/reject`; hosted
  `draft` proposals are marked `rejected`.

Per-id auth mirrors the single routes: an id the caller cannot read reports
`proposal_not_found` (no cross-flow enumeration); readable but lacking `manage` on the flow
reports `forbidden`.

- `400 valid_bulk_action_required` — malformed body (unknown action, 0 or >100 ids).
- `200` — `{ "results": [ { "id": string, "ok": boolean, "code"?: string, "proposal"?: Proposal, "job"?: Job }, ... ] }`.

### `GET /api/proposals/:id`

- `404 proposal_not_found`.
- `200` — `{ "proposal": Proposal }`.

### `POST /api/proposals/:id/status`

Sets the proposal status directly. Valid values: `draft`, `ready`, `branch-pushed`,
`pr-opened`, `merged`, `rejected`, `superseded`.

```json
{ "status": "ready" }
```

The `pr-opened → merged` transition is **owned by the PR poller** (the
`refresh_flow_snapshot` job feeds `applyPullRequestTransition`), which marks a proposal
merged only once its real pull request has merged in git — running the merge cascade
(re-index, then enqueue gap-closure verification — see `verify-closure` below) and freezing
its cluster. Hand-asserting `merged` on a proposal that has an open pull request is
therefore rejected. Manually setting `merged` remains available only as the no-PR fallback:
a proposal `branch-pushed` without a pull request to poll (e.g. a deployment with no
`GITHUB_TOKEN`, or a local-git destination), which nothing auto-transitions.

- `400 valid_proposal_status_required`.
- `404 proposal_not_found`.
- `409 proposal_merge_tracked_by_pull_request` — the proposal has an open pull request; it
  will be marked merged automatically when that PR merges.
- `200` — `{ "proposal": Proposal }` (plus `"cascadeScheduled": true` when the new status is `merged`).

### `POST /api/proposals/:id/merge`

**Demo/local only.** Merges a `branch-pushed` proposal whose destination is a local-git
(`file://`) repository: runs `git merge` of the pushed `magpie/proposal-*` branch into the
destination's default branch (directly in that repository's working tree), marks the
proposal `merged`, and schedules the re-index cascade in the background. Hosted (GitHub)
destinations do not use this route — their PR merge is detected by the `refresh_flow_snapshot`
poller.

- Request body: none.
- `404 proposal_not_found`.
- `409 proposal_not_mergeable` — not `branch-pushed`, or no published branch recorded.
- `409 not_local_git_destination` — the destination is not a `file://` repository.
- `409 merge_conflict` — the merge could not be applied; the proposal stays `branch-pushed`
  and the git message is returned.
- `200` — `{ "proposal": Proposal, "cascadeScheduled": true }`.

### `POST /api/proposals/:id/verify-closure`

**Watcher callback** (API16, scope `manage:jobs`; on Entra a human caller also needs the
`ops` role, AZ27 — the watcher's service principal is always admitted). The maintenance runner POSTs here when it
claims a `verify_gap_closure` job (enqueued by the merge cascade for any merged proposal
that had triggering questions). The API **enqueues** a re-ask of each triggering question
through the queued `answer_question` path against the freshly re-indexed knowledge base and
**returns at once** with `closureStatus: "pending"` — it does not wait for the re-asks. Each
re-ask's completion resumes the verification; once every question has an answer the
deterministic closure test is applied — a confident (`high`/`medium`) answer that cites one
of the proposal's target docs. Gaps are resolved only when **every** triggering question
closes; otherwise they are reopened (with the verification detail as a `note`), or flagged
`needs_attention` after repeated failures. The outcome is persisted to
`proposals.closure_status` and each re-ask to `gap_closure_verification`. The endpoint is
re-entrant: calling it again reuses re-asks already in flight or answered, replaces only
ones that died (at most three re-ask jobs per question, then `needs_attention` with no
verdict recorded), and returns the recorded verdict once there is one. See
[gaps-and-maintenance.md](./gaps-and-maintenance.md), [ai-jobs.md](ai-jobs.md), and
[question-logging.md](question-logging.md).

- Request body: none.
- `404 proposal_not_found`.
- `200` — `{ "proposalId": string, "closureStatus": "pending" | "verified_closed" | "reopened" | "needs_attention", "perQuestion": [ { "questionId": string, "reaskedQuestionId": string | null, "verdict": "closed" | "still_open" } ] }`.
  `pending` (with an empty `perQuestion`) means re-asks are outstanding and **no verdict has
  been recorded**: an unanswered or failed re-ask is never reported as `still_open`.

### `POST /api/proposals/:id/publish`

Publication is **enqueue-only**: the route validates the repository pre-flight (the same
checks the old synchronous publisher ran) and then enqueues a `publish_proposal` job. The
git work — committing the Markdown to a new `magpie/proposal-*` branch, pushing it, and
opening a pull request — happens in the watcher publication runner, which fetches
`GET /api/proposals/:id/execution-context` and records the result back via job completion.
Invalid publishes still fail fast with the same status codes before any job is created.

Publication is **idempotent while queued** (API15): the proposal record stays `ready` until
the watcher completes, so a repeated publish request (double click, bulk re-select, replayed
completion side effect) returns the in-flight `publish_proposal` job for the proposal instead
of enqueueing a duplicate. A new job is only created once the previous one settles (completed,
failed, or cancelled). The console mirrors this by disabling Publish and showing "Publish
queued" while a publish job for the proposal is in flight.

- `404 proposal_not_found`.
- `409 proposal_not_ready` — only `ready` proposals can be published.
- `409 proposal_repository_not_found` — no indexed repository matches the target path.
- `409 proposal_repository_not_git` — the matched repository is not a Git checkout.
- `202` — `{ "job": Job, "links": { "job": "/api/jobs/:id", "wait": "/api/jobs/:id/wait", "cancel": "/api/jobs/:id/cancel", "proposal": "/api/proposals/:id" } }`.

### `GET /api/proposals/:id/execution-context`

The non-generative, credential-free context the watcher publication runner fetches before
executing git. Returns the proposal record plus the resolved repository config it needs to
push a branch and open a PR (`id`, `localPath`, `remoteUrl`, `defaultBranch`, `git`). Never
returns credentials. Runs the same repository resolution + validation as the publish path.

- `404 proposal_not_found`.
- `409 proposal_repository_not_found` — no indexed repository matches the target path.
- `409 proposal_repository_not_git` — the matched repository is not a Git checkout.
- `200` — `{ "proposal": Proposal, "repository": { "id", "localPath", "remoteUrl"?, "defaultBranch", "git"? } }`.

## Jobs & workers

Generative (chat) AI work runs through the pg-boss queue; embeddings are computed inline by
the API (API15). The full job contract — payload shapes, job states, the client flow, the
watcher model, and provider configuration — lives in [ai-jobs.md](ai-jobs.md). Job types
include `answer_question`, `draft_markdown_proposal`, `publish_proposal`, and the
maintenance jobs. Job states: `created`, `retry`, `active`, `completed`, `cancelled`,
`failed`, `blocked`.

### `POST /api/jobs`

Creates a job. Requires the `manage:jobs` scope.

```json
{ "type": "correctness_patrol", "input": { "flowId": "docs" } }
```

Only the hand-submittable types are accepted (API32): `process_gaps_to_pull_requests`,
`source_change_sync`, `correctness_patrol`, `editorial_patrol`, `seed_bootstrap`,
`refresh_flow_snapshot`, `verify_document`, `summarize_gap`.

`input` is validated against the job type's own `inputSchema` at creation (#285), so a
payload that does not match the contract — including a source descriptor whose git `url`
uses a disallowed transport (`ext::`, `git://`) or a `-`-prefixed value — is rejected
before it is persisted or dispatched.

- `400 invalid_job` — unknown/missing type, or a body that is not `{ type, input }`.
- `400 job_type_not_submittable` — an internal-only type (API32).
- `429 ai_capacity` (+ `Retry-After`) — a metered type while AI capacity is full (RL30).
- `400 invalid_job_input` — `input` failed the job type's `inputSchema`.
- `400 unconfigured_job_source` — `input.sources` contains a descriptor that is not exactly
  one the API builds from the operator's configured sources (an unknown id, or a different
  path, url, subpath, name or fetch allowlist). Callers reference sources; they never
  author them ([ai-jobs.md](ai-jobs.md) J52).
- `202` — `{ "job": Job }`.

With auth on and `AUTH_PROVIDER=entra`, a human caller also needs the `ops` capability
([authorization.md](authorization.md) AZ27).

### `GET /api/jobs`

Lists jobs, newest first (by creation time). Optional query: `type`, `state`,
`createdAfter`, `limit` (default 100, max 200), `offset`. Filtering, ordering and paging run
over every retained job, and `total` is the exact number matching the filters across all
pages (see [ai-jobs.md](./ai-jobs.md) J49).

```json
{ "jobs": [ Job, ... ], "total": 1234 }
```

Flow-scoped by **redaction** (API18, AZ34): a job in a flow the caller may not see keeps its
id, type, state and timing but comes back with `input: {}`, no `output`, an error reduced to
its `code`/`category`, and `redacted: true` — so `total` stays exact. `GET /:id` and
`GET /:id/wait` redact the same way; an asker sees its own flow's answer jobs in full.

### `GET /api/jobs/:id`

- `404 job_not_found`.
- `200` — `{ "job": Job }`.

### `GET /api/jobs/:id/wait`

Long-polls until the job is terminal. `200` with `{ "job": Job }` once terminal; `202` with
the current `{ "job": Job }` while still running — re-issue to keep waiting
(`JOB_WAIT_TIMEOUT_MS` bounds each call, `JOB_WAIT_POLL_MS` the server poll cadence).
Polling stops as soon as the client disconnects (API28).

- `404 job_not_found`.

### `GET /api/jobs/schedules`

Lists registered pg-boss cron schedules: `{ "schedules": [ ... ] }`.

### `POST /api/jobs/:id/cancel`

Cancels a job (terminal). `404 job_not_found`; `200` — `{ "job": Job }`.

### `POST /api/jobs/:id/retry`

Retries a `failed` job. `409 job_not_failed` if it is not failed; `404 job_not_found`;
`200` — `{ "job": Job }`.

### Watcher-only endpoints

`POST /api/jobs/claim`, `POST /api/jobs/:id/heartbeat`, `POST /api/jobs/:id/complete`, and
`POST /api/jobs/:id/fail` are driven by the watcher (API16) and, with auth on, require a
service (client-credentials) principal: anyone else gets `403 forbidden` (AZ29). Claim takes `{ "workerName",
"capabilities": [...] }` and returns `{ "job": Job }` or `{ "job": null }`; fail takes a
structured `error` object. Complete takes `{ "output", "executor"?, "usage"?, "provider"?,
"model"? }` — usage is the run's summed provider-reported token spend (#241), and
provider/model are the executing runner's identity so that spend can be priced per model;
all three are best-effort telemetry (malformed values are dropped, never a 400). Heartbeat,
complete and fail also take `attempt` (API33): heartbeat returns `{ "job", "cancelled",
"active" }`, and complete answers `409 job_not_active` when this attempt no longer holds the
job. Only an unknown id is a 404 (API31).
`POST /api/jobs/:id/release` (`{ "workerName"?, "attempt"? }` → `{ "job": Job }`) is the same
service-only set: a shutting-down watcher's hand-back of its claim (API36). See
[ai-jobs.md](ai-jobs.md).

### `GET /api/workers`

Scope `read:knowledge`. The connected-watcher view behind the Jobs screen's Workers panel —
read-only (the registry is populated as a side effect of the watcher's own claim/heartbeat
calls). Returns `{ "workers": [...], "uncoveredJobTypes": [...] }`, where `uncoveredJobTypes`
is the fleet's capability gap (job types no connected watcher can run), computed server-side
so the console needn't ship the job catalog to the browser.

### `GET /api/source-conflicts?flowId=&status=&limit=`

Scope `read:knowledge`. The source-conflict register: places where the sources disagree with
each other about something the knowledge base asserts (`docs/source-conflicts.md`). Filtered
to flows the principal can read. `status` is `open | resolved | dismissed`.

**Response (200):** `{ "conflicts": [ { "id", "flowId", "documentPath", "anchor", "topic",
"summary", "claim", "positions": [ { "sourceId", "path", "statement", "lines" } ], "status",
"firstSeenAt", "lastSeenAt", "seenCount", "annotatedProposalId", "agreedStatement",
"dismissalNote" } ] }`

### `PATCH /api/source-conflicts/:id`

Scope `manage:knowledge` plus the `manage` capability on the conflict's flow. Body is
`{ "status": "dismissed", "note"?: string }` — dismissing a conflict a reviewer judges not
real. Any other status is a **400**: resolution is evidence-based and comes from the verify
agent reporting that the sources agree again, so there is deliberately no hand-resolve. A
conflict in a flow the principal cannot read returns **404**, not 403.

### `GET /api/source-map?sourceIds=…`

Scope `manage:jobs`; on a provider without per-user scopes (Entra) a human also needs the
`ops` capability on `*` ([authorization.md](./authorization.md) AZ27). Callers are the
watcher and the console's Source Map page. Retrieves navigation hints for source-grounded
job execution. Query
parameter `sourceIds` is required and accepts a comma-separated list of source IDs to fetch
hints for. Read cap: 100 entries per requested source per request.

**Response (200):**

```json
{
  "entries": [
    {
      "id": "b0c1…",
      "sourceId": "agent",
      "topic": "authentication flow",
      "paths": ["src/auth/login.ts", "src/auth/oauth.ts"],
      "description": "OAuth2 login and token refresh implementation",
      "observedSha": "abc123de",
      "consensusCount": 3,
      "createdAt": "2026-07-01T12:00:00.000Z",
      "updatedAt": "2026-07-08T09:30:00.000Z"
    }
  ]
}
```

`consensusCount` is how many agents have independently contributed the same topic → paths
mapping (capped at 5) — a credibility signal, not currency.

**Error cases:**

- `400 missing_source_ids` — `sourceIds` query parameter is missing.
- `400 invalid_source_ids` — `sourceIds` is malformed (e.g. not comma-separated).

## Maintenance & scheduling

The scheduled-task model, the patrols, and the reconciler are specified in
[gaps-and-maintenance.md](./gaps-and-maintenance.md); source-sync in
[source-sync.md](./source-sync.md). These HTTP endpoints are the orchestration triggers the
maintenance watcher POSTs on its crons (API16) plus the read-only run/decision history.

> **Naming note (intentional, not drift):** the patrol job types were renamed
> (`fix_patrol` → `correctness_patrol`, `improve_patrol` → `editorial_patrol`), but the HTTP
> surface is still `/api/fix-patrol/*`. Both facts are true — do not "fix" the path to match
> the job type.

### `POST /api/fix-patrol/run` · `POST /api/fix-patrol/improve/run`

Scope `manage:jobs`, rate tier `trigger`. Thin orchestration endpoints the maintenance
watcher's `correctness_patrol` / `editorial_patrol` runners POST. `run` selects the next
batch of documents, **enqueues** a `verify_document` check for each, advances the cursor,
records a maintenance run (`running` until its verifies settle) and returns
`{ "runId", "selectedCount", "findingCount", "pendingVerifyCount" }` without waiting — each
verify's completion applies its own verdict and adds its findings to the run, so
`findingCount` is normally `0` here.
`improve/run` fans one `improve_document` job per selected doc, returning `{ "runId",
"selectedCount", "enqueuedCount" }`. Body optional (`{ "flowId"? }`); an absent flowId
patrols the default (unscoped) flow. `400 <code>` on a guard failure.

### `POST /api/source-sync/run` · `GET /api/source-sync/runs` · `GET /api/source-sync/runs/:id`

`run` (scope `manage:jobs`, rate tier `trigger`) is the orchestration endpoint the
`source_change_sync` runner POSTs: the heavy gather (checkout/diff/candidate retrieval) runs
here and the generative step is enqueued (the plan job's completion finishes the run). Body optional
(`{ "flowId"? }`); an absent flowId watches every configured git source. Returns
`{ "runIds": string[] }`. `runs` / `runs/:id` (scope `read:knowledge`) are the read-only run
history (`404 source_sync_run_not_found`), flow-scoped (API18): only runs in flows the
caller can `read` are listed, an all-sources run (no `flowId`) needs `read` on `*`, and any
other run reads as 404.

### `GET /api/maintenance-runs?limit=<n>&taskType=<t>&flowId=<f>`

Scope `read:knowledge`. Read-only run history for the scheduled maintenance tasks, surfaced
on the Schedules page. Newest-first; `limit` defaults to `30`. Optional `taskType` (one of
`correctness_patrol`, `editorial_patrol`, `process_gaps_to_pull_requests`; an unknown value
is ignored) and `flowId` filters. Returns `{ "runs": [ ... ] }`, flow-scoped (API18): only
runs in flows the caller can `read` (a flow-less run needs `*`).

### `GET /api/scheduled-tasks` · `POST /api/scheduled-tasks/:key/settings` · `POST /api/scheduled-tasks/:key/run`

- `GET` (scope `read:knowledge`) — the registered scheduled tasks with their current
  enabled/cron state: `{ "tasks": [ ScheduledTask, ... ] }`.
- `POST /:key/settings` (scope `manage:jobs`) — updates a task's `{ enabled?, cron? }`.
  `400 valid_cron_required` when `cron` is not a standard 5-field expression;
  `404 <code>` for an unknown key. Returns the refreshed task list.
- `POST /:key/run` (scope `manage:jobs`, rate tier `trigger`) — fires the task's orchestrator
  job now. `202` with `{ "job", "links": { job, wait }, "tasks" }`;
  `409 already_running` when a job for the task is already in flight; `404 <code>` for an
  unknown key.

### `GET /api/reconciliations?limit=<n>`

Scope `read:knowledge`. The reconciler's recent clustering decisions (merges/splits) with
the model's rationale and the critic's verdict — most recent first, limited to the flows the
caller can `read` (an un-routed decision needs `*`; API18). `limit` defaults to `50`.
Returns `{ "decisions": [ ... ] }`.

### `GET /api/snapshots` · `GET /api/snapshots/:flowId`

Scope `read:knowledge`. Every flow's latest downloaded snapshot (gaps, in-flight proposals,
polled PR state) so a reviewer can see the context the fetch job assembled. `GET /` returns
`{ "snapshots": [ ... ] }`; `GET /:flowId` returns one flow's `{ "snapshot": ... }`
(`404 snapshot_not_found`). The un-routed/default flow is addressed as `default`.
Flow-scoped (API18): only flows the caller holds `read` on; the `default` snapshot needs
`read` on `*`, and any other flow's is a `404`.

### `GET /api/prompts`

Scope `read:knowledge`. Serves the static, build-time prompt catalog (`@magpie/prompts`)
verbatim: `{ "prompts": promptCatalog }`. Reads no stores.

## Insights

Read-only aggregation endpoints powering the web console's Insights page. All require the
`read:knowledge` scope and return a named-key JSON envelope of already-bucketed,
**zero-filled** series (every bucket in the window is present even when its counts are `0`,
so clients render a continuous line without gap-filling). Time params are shared:
`?from=<ISO>&to=<ISO>&bucket=day|week|month`, defaulting to the last 30 days with
`bucket=day`; `flow` narrows to a single flow where supported. Response shapes live in
`packages/core/src/index.ts`. See [insights-charts.md](./insights-charts.md).

### `GET /api/insights/gaps/backlog?from&to&bucket&flow`

Open-gap backlog trend. Buckets `question_gaps` by `date_trunc(bucket, ...)`, counting each
lifecycle transition (`opened`/`resolved`/`dismissed`/`parked`) per bucket plus the running
net-open total. `flow` narrows to a single flow.

```json
{ "series": [ GapBacklogBucket, ... ] }
```

`GapBacklogBucket` = `{ bucketStart, opened, resolved, dismissed, parked, openTotal }`.
`openTotal` is the cumulative net (opened − closed) **within the requested window** — it
does not carry a baseline of gaps opened before `from`.

### `GET /api/insights/journey?from&to&flow`

Branching question-journey Sankey: a `{ nodes, links }` graph of the path a question takes
over the window — from being asked (split by `questions.confidence`) through gaps, clusters,
proposals, and merge/verification — where each link's `value` is a real count and the
branches show where volume leaks at each stage. Four segments, each windowed on its own entry
timestamp: **answer** (questions on `questions.asked_at`, each confidence into "no gap" or
into the gap segment), **gap** (gaps on `question_gaps.created_at`, partitioned into
dismissed / parked / clustered / open by their terminal columns and an active
`gap_cluster_memberships` row), **proposal** (proposals on `proposals.created_at`, split by
`status` into in-progress / rejected / superseded / merged), and **verify** (merged proposals
split by `closure_status`). The unit of flow shifts question → gap → proposal at the segment
boundaries; each segment is internally conserved. Only positive-value links (and the nodes
they reference) are returned.

- `400 invalid_insights_query` — malformed query.
- `200` — `{ "nodes": JourneyNode[], "links": JourneyLink[] }` (`JourneySankey`).

### `GET /api/insights/jobs/throughput?from&to&bucket&type`

Job throughput & health. Buckets pg-boss jobs by their `created_on` timestamp and splits them
into `completed` / `failed` / `active` / `retry` counts per bucket. pg-boss v12 keeps every
job — live and finished — in the partitioned `"<schema>".job` table until retention purges it
(there is no separate `archive` table), so the rollup reads `job` alone. `active` folds
pg-boss's `created` (queued) and `active` (executing) states together. `type`, when given,
narrows to a single job type (resolved server-side to that type's pg-boss queue names); an
unknown type matches nothing.

```json
{ "series": [ JobThroughputBucket, ... ] }
```

`JobThroughputBucket` = `{ bucketStart, completed, failed, active, retry }`.

### `GET /api/insights/answers/latency?from&to`

Answer-latency histogram (C4). Bins completed answers by how long they took end to end into
fixed latency ranges. Returns `{ "bins": LatencyBin[] }` (7 fixed bins, `0–5s` through `5m+`,
always present and zero-filled). Binned by latency range, not time, so it takes only the
window bounds. Source: pg-boss's own `job` table — completed `answer_question` job rows
(`state = 'completed'`), latency = `completed_on - created_on`, windowed on `created_on`.

### `GET /api/insights/verification/success?from&to&bucket`

Verification success rate (C5). Returns `{ "totals": VerificationSummary, "series":
VerificationBucket[] }`, splitting gap-closure verification outcomes into `closed` vs
`stillOpen` overall and per bucket. Source: the `gap_closure_verification` table (`verdict`
∈ `closed` / `still_open`, `created_at`).

### `GET /api/insights/jobs/errors?from&to`

Job error breakdown (C6). Returns `{ "byCategory": JobErrorBreakdown[], "byType":
JobErrorBreakdown[] }`, counting failed jobs over the window split by error category and by
job type (both ordered most-frequent-first). Window-only (no time axis). Source: pg-boss's
`job` table — failed rows (`state = 'failed'`), windowed on `created_on` (enqueue time,
matching C2's creation-time axis — not failure time). The `JobError` payload pg-boss stores
in the job's `output` JSONB column supplies the category (`output->>'category'`, falling back
to `unknown`); the queue `name` supplies the job type after its `__<capability>` fan-out
suffix is stripped (`split_part(name, '__', 1)`).

### `GET /api/insights/freshness`

Knowledge-base freshness (C7). A point-in-time snapshot, so it takes no query params. Returns
`{ "documents": DocumentFreshness, "sources": SourceFreshness }`. `documents` classifies each
active document that carries a review cadence (`review_cycle_days IS NOT NULL`) by its next
review date (`last_verified + review_cycle_days`): `overdue` (past due, or never verified),
`due` (within 7 days), `fresh` (further out). `sources` splits every `source_sync_state` row
by `last_checked_at`: `stale` if not synced for 7 days, else `fresh`. Source: `documents`
(`status`, `last_verified`, `review_cycle_days`) and `source_sync_state` (`last_checked_at`).

### `GET /api/insights/patrols?from&to`

Maintenance patrol impact (C8). Returns `{ "runs": PatrolImpact[] }`, one row per
`maintenance_runs.task_type` over the window (windowed on `started_at`). `runs` counts
executions; `findings` sums the verify-lens findings patrol runs record (`details.findings`
JSONB array length); `proposals` sums the proposals the gap→PR reconciler drafts
(`details.proposalsDrafted`). A task type only contributes to the metric its runs actually
record; the other stays zero. Source: `maintenance_runs` (`task_type`, `details` JSONB,
`started_at`).

### `GET /api/insights/feedback?from&to&bucket&flow`

Answer feedback (C10). Returns `{ "totals": FeedbackSummary, "series": FeedbackBucket[] }`,
splitting live questions' helpful/unhelpful feedback overall and per bucket, with
`unhelpfulConfident` calling out the `unhelpful` subset whose answer was confident
(high/medium) — the strongest quality signal (the user rejected an answer the system believed
in; these also raise a `feedback` gap, see `POST /api/questions/:id/feedback`). Windowed and
bucketed on `feedback_at` (when the verdict was given); a question's feedback is single-valued
and mutable, so the series reflects each question's current verdict. Verification re-asks
(`purpose != 'live'`) are excluded. `flow` narrows to a single flow. Source: `questions`
(`feedback`, `feedback_at`, `confidence`).

### `GET /api/insights/ai-usage?from&to`

AI token usage priced into cost (C11, #241). Returns `{ "usage": AiUsageBreakdown[] }`, one
row per (job type, provider, **model**) triple that completed at least one AI job in the
window, ordered by `totalTokens` (heaviest first). `jobs` counts every completed job of the
triple; `jobsWithUsage` counts the subset whose completion carried provider-reported usage.
`estimatedCost` is money, computed at read time from the token sums × the operator's
`AI_PRICING` table (input × `inputPerMTok` + output × `outputPerMTok`, per million) — never
persisted, so correcting a price re-values history. It is present **only** when a price entry
matches the triple's (provider, model); its absence spans two states the caller keeps apart
via `jobsWithUsage` and must never render as `$0`:

- **priced** — `estimatedCost` present.
- **unpriced** — `jobsWithUsage > 0` but no matching price entry (unknown-cost usage).
- **unmetered** — `jobsWithUsage === 0` (CLI providers emit raw text and report nothing).

Window-only (grouped by triple, not time), windowed on `created_on` (enqueue time, matching
C2/C6). Source: pg-boss's `job` table — completed rows on the provider-fanned AI work queues,
whose persisted `{ result, executor, usage?, provider?, model? }` completion envelope carries
the watcher's summed usage and execution identity; the queue-name → (type, provider) mapping
is derived from the `@magpie/jobs` catalog and `model` from `output->>'model'`.

### `GET /api/insights/ai-cost/by-flow?from&to&flow`

Per-flow AI cost. Returns `{ "flows": AiCostByFlow[] }` — the same rollup grouped additionally
by the flowId on the job input (`data->'input'->>'flowId'`), aggregated to one cost summary
per flow, ordered by `estimatedCost` (heaviest first). `flow` narrows to a single flow id (the
shared insights flow-filter convention). Jobs whose input carries no flowId — `answer_question`
and the `fold_*` jobs never do — form the **unattributed** bucket (`flowId` absent). The three
cost states survive as counts: `pricedJobs` (metered jobs that matched a price entry, summed
into `estimatedCost`), `jobsWithUsage − pricedJobs` (unpriced), `jobs − jobsWithUsage`
(unmetered). Window-only. Flow display names are resolved by the console from config, not here.

### `GET /api/insights/ai-cost/by-schedule?from&to`

Per-schedule AI cost (approximate attribution). Returns `{ "schedules": AiScheduleCost[] }` —
each scheduled task's windowed spend, summed over the AI job types its orchestrator fans out
to (the task registry's `aiJobTypes`, derived from the enqueue sites) filtered to the task's
own flow. `key` matches `ScheduledTask.key` so the Schedules page joins it on. Tasks that
spend no model tokens (the GitHub snapshot refresh) are omitted. Attribution is approximate:
only job types that carry a flowId on their input are counted, and second-order proposal folds
(triggered by a later completion, and carrying no flowId) are not attributed. Same three-state
cost fields as `AiCostByFlow`. Window-only.

## Type Reference

The response shapes referenced above (`AnswerResult`, `Citation`, `DocumentSection`,
`KnowledgeDocument`, `RepositoryRef`, `QuestionLog`, `GapCandidate`, `Proposal`,
`ProposalPublication`, `GapBacklogBucket`, `LatencyBin`, `VerificationSummary`,
`VerificationBucket`, `JobErrorBreakdown`, `DocumentFreshness`, `SourceFreshness`,
`FreshnessSummary`, `PatrolImpact`, `AiUsageBreakdown`, `AiCostByFlow`, `AiScheduleCost`) are
defined in `packages/core/src/index.ts`. The `Job` shape (`JobView`) is defined in
`packages/jobs/src/types.ts`.

## Code map

| Concern | Code |
| --- | --- |
| App assembly & mount map | `apps/api/src/app.ts` |
| Server + graceful shutdown (API37/API38) | `apps/api/src/shutdown.ts`, wired in `apps/api/src/main.ts`; container signals: `Dockerfile`, `docker-compose*.yml` |
| Endpoint modules | `apps/api/src/features/<name>/routes.ts` (+ `service.ts`, `schema.ts`) |
| Error model & `onError` | `apps/api/src/http/errors.ts` |
| JSON body reading (`invalid_json`) | `apps/api/src/http/body.ts` |
| Rate limiting & `RateLimit-*` headers | `apps/api/src/http/rate-limit.ts` |
| Request logging | `apps/api/src/http/logging.ts` |
| Auth middleware, scopes, delegation | `apps/api/src/auth/middleware.ts` |
| Flow-scoped capability checks (`assertCan`, `canAny`, `readableFlowIds`) | `apps/api/src/auth/capabilities.ts` |
| Job read redaction (API18) | `apps/api/src/features/jobs/visibility.ts` |
| Production safety checks (API17) | `apps/api/src/platform/config.ts` (`productionSafetyIssues`) |
| Startup security-posture log, data-root writability (API17) | `apps/api/src/platform/security-posture.ts`, `apps/api/src/platform/preflight.ts`, `apps/api/src/main.ts` |
| Limit/offset/link helpers | `apps/api/src/platform/paths.ts` |
| CORS / body-limit / security headers | `apps/api/src/app.ts` (Hono middleware) |
| Response types | `packages/core/src/index.ts`, `packages/jobs/src/types.ts` |

## Tests (behavioural contract)

Representative route-level tests (`apps/api/src/features/**/routes*.test.ts`):
`ask` (via `service.test.ts` + `retrieve/route` flow-scope tests),
`retrieve/routes.flow-scope.test.ts`, `route/routes.flow-scope.test.ts`,
`knowledge/routes.test.ts`, `questions/routes.test.ts`, `gaps/routes.test.ts`,
`gaps/routes.flow-scope.test.ts`, `questionnaires/routes.test.ts`, `seed/routes.test.ts`,
`proposals/routes.{bulk,flow-scope,merge,merge-guard,merge-idempotency,validation}.test.ts`,
`jobs/routes.test.ts`, `source-map/routes.test.ts`, `source-sync/routes.test.ts`,
`snapshots/routes.test.ts`, `scheduled-tasks/routes.test.ts`, `insights/routes.test.ts`,
`config/routes.flow-scope.test.ts`, `apps/api/src/auth/read-routes.flow-scope.test.ts`
(API18). Cross-cutting HTTP concerns: `apps/api/src/http/{errors,logging,rate-limit}.test.ts`,
`apps/api/src/app.test.ts` (CORS incl. `PATCH` preflight). Startup safety (API17):
`apps/api/src/platform/{config,security-posture,preflight}.test.ts`. Release (API36):
`apps/api/src/features/jobs/release.test.ts`. Shutdown drain (API37/API38):
`apps/api/src/shutdown.test.ts`.

## Provenance (design history)

Consolidates, and supersedes as a behavioural description:
`docs/superpowers/specs/2026-06-16-api-decomposition-design.md` (the routes→service→schema
per-feature decomposition and one-prefix-per-module mount model),
`2026-06-30-request-validation-standardization-design.md` (the `zValidator` canonical
adapter and the `HTTPException` → `400 invalid_json` translation in `onError`),
`2026-06-30-api-startup-config-validation-design.md` (config-validation-at-boot backing the
`/api/config` surface). Endpoint-specific behaviour is provenance-linked from the subsystem
specs cross-referenced above ([retrieval.md](./retrieval.md),
[gaps-and-maintenance.md](./gaps-and-maintenance.md),
[proposals-and-publishing.md](./proposals-and-publishing.md),
[source-sync.md](./source-sync.md), [flows-and-seeding.md](./flows-and-seeding.md),
[insights-charts.md](./insights-charts.md), [ai-jobs.md](./ai-jobs.md),
[rate-limiting.md](./rate-limiting.md), [authorization.md](./authorization.md)).
