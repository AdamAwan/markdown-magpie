# AI Job Contract & Capability Model

> **Status:** living spec (as-built). Source of truth for how Markdown Magpie represents
> generative AI work as queued jobs, how watchers claim and complete them by capability,
> and the completion/usage/repair contract around a job. Follows the
> [spec conventions](./README.md#conventions).

## Purpose

Keep every *chat*/generative model call out of the request path and behind a durable queue,
so Markdown Magpie can drive hosted model APIs or local CLI tools (Codex, Claude Code)
interchangeably, survive restarts, meter and price spend, and never pay twice for the same
generation. The API enqueues typed jobs onto a pg-boss queue in Postgres; a capability-matched
watcher claims one, runs a provider, and posts a validated result back. Embeddings are the
sole inline exception. The domain *workflows* that enqueue these jobs live in their own
specs — retrieval ([retrieval.md](./retrieval.md)), gaps/patrols/reconciler
([gaps-and-maintenance.md](./gaps-and-maintenance.md)), proposals/publishing, seeding — this
spec owns the **contract** they all share.

## Boundaries & execution model

- **J1** — The API MUST NOT call a *chat*/generative model inline. All generative work is
  represented as a job: the API enqueues, a watcher claims and completes it. Every
  job-backed endpoint returns **202** with the created job, never a synchronous generation.
- **J2** — **Embeddings are the sanctioned inline exception.** The API holds an embedding
  provider and computes embeddings synchronously for indexing and for query-time retrieval,
  routing, and gap clustering. There is no `embed_*` job type; embeddings are configured
  separately from the chat provider (OpenAI-compatible or Azure embedding endpoints).
- **J3** — The watcher has **no database access**. It talks to the API only: claim a job,
  run a provider adapter, complete or fail, poll again — one job at a time. This keeps
  Codex, Claude Code, and hosted APIs behind the same contract.
- **J4** — Jobs and schedules are owned entirely by **pg-boss** (the `JobBroker`), which
  manages its own Postgres tables, claiming, retries, and overlap protection so multiple
  watchers can safely poll the same queues. The legacy custom job table and its
  queue-selection override are removed. Storage backend is `STORAGE_BACKEND=postgres`.

## Job states

- **J5** — A job moves through pg-boss states: `created` → `active` → `completed`
  (terminal). Other states: `retry` (queued for another attempt after a recoverable
  failure), `failed` (terminal, retries exhausted, dead-lettered), `cancelled` (terminal,
  operator-cancelled), and `blocked` (waiting on a dependency / singleton key — surfaced
  when pg-boss marks a `created`/`retry` row `blocked`). `JobView.output` is populated only
  in the `completed` state; `error` only in `retry`/`failed`.

## Reading jobs: listing, lookup & in-flight guards

pg-boss 12 keeps every job, whatever its state, in one `job` table (partitioned by queue
name; there is no archive table — the retention sweep deletes rows). Its public
`findJobs(queue)` is a list read capped at `LIMIT 1000` ordered **oldest**-first, so the
broker does not read through it: with 14–30 days of retained completed jobs a busy queue
passes 1000 rows, and a `findJobs`-based listing then saw only the oldest 1000 — stale
console pages and blind dedupe guards that double-enqueued paid AI work.

- **J49** — `JobBroker.list` is **direct SQL** over the job table: the job type maps to its
  queue-name set (provider/destination fan-out + dead letters), and the `state` /
  `createdAfter` filters, `ORDER BY created_on DESC`, `LIMIT`/`OFFSET`, and an exact
  `COUNT` for `total` all run in Postgres. The page is therefore the true newest `limit`
  (≤ 200) jobs and `total` is exact, however large the queue. `state=blocked` selects
  `created`/`retry` rows pg-boss flags `blocked`; `created`/`retry` exclude them (matching
  the state the returned `JobView` reports). `list` is a console/report read — no "already
  in flight?" guard may be built on a page of it.
- **J50** — `JobBroker.findMatchingJobs({type, inFlight?, input?})` is the guard primitive:
  every job of the type on its **work** queues (a dead-lettered copy is finished work, not a
  second job), optionally only in-flight states (`created`/`retry`/`active`, incl.
  `blocked`), optionally only those whose input carries each given field verbatim (`data @>
  {"input": …}` containment), newest first and **unpaged**. Every dedupe/overlap guard uses
  it: the patrol's `verify_document` reuse and `correct_document` replay guard, the
  reconciler's in-flight reshape reuse and in-flight-draft cluster set, the manual
  scheduled-task overlap check, the seed outline reuse, and the proposals service's
  verify-closure / regeneration / publish dedupes. Where the reuse key is a function of the
  whole input, the caller narrows in SQL (in-flight state and/or a field such as `path`)
  and matches the key in code over the complete candidate set.
- **J51** — `JobBroker.get(id)` (and so heartbeat/complete/fail/cancel/retry and the
  `waitForJob` poll) resolves a job with **one** query over the job table pinned to the
  catalog's queue names — the `(name, id)` primary key serves it — rather than probing
  each queue in turn. A non-uuid id is simply not found.

## Client flow

- **J6** — The standard request/await pattern for any job-backed endpoint is: (1) `POST` the
  work → **202** with the created job and links; (2) `GET /api/jobs/:id/wait` long-polls,
  returning **200** once the job is terminal or **202** if still running (re-issue to keep
  waiting; `JOB_WAIT_TIMEOUT_MS` bounds each call, `JOB_WAIT_POLL_MS` the server poll
  cadence); (3) `GET /api/jobs/:id` fetches a snapshot at any time without blocking.

## The job catalog

- **J7** — The job catalog (`packages/jobs/src/catalog.ts`, keyed to `JOB_TYPES` in
  `types.ts`) is the **single source of truth** for every job type's input/output schema,
  routing capability, queue name, policy, and repairability. Nothing outside the catalog may
  hand-maintain a parallel list of job types, queues, or capabilities. Input/output shapes
  live in `packages/jobs/src/schemas.ts` and MUST validate at enqueue (J20) and at
  completion (J24).
- **J8** — Each type routes one of three ways: a **bare capability** (one statically-named
  queue), **`provider`** (fans out over the four AI providers, keyed off `input.provider`,
  metered), or a **fan-out spec** (fans out over an explicit capability set keyed off an
  input field, with an optional default). The concrete queue name is `type` for a
  single-capability job and `type__capability` (dashes → underscores) when it fans out;
  every work queue also provisions a `__dead_letter` sibling.

| Job type | Routing | Expiry | Runner | Metered (AI) | Interactive | Repairable |
| --- | --- | --- | --- | --- | --- | --- |
| `answer_question` | provider | 5 min | generative (chat/CLI) | ✓ | ✓ | ✓ |
| `answer_question_batch` | provider | 5 min | generative (chat/CLI) | ✓ | — | ✓ |
| `summarize_gap` | provider | 10 min | generative | ✓ | — | ✓ |
| `draft_markdown_proposal` | provider | 15 min | source-grounded | ✓ | — | — |
| `draft_seed_document` | provider | 15 min | source-grounded | ✓ | — | — |
| `outline_flow_seed` | provider | 10 min | source-grounded | ✓ | ✓ | ✓ |
| `revise_seed_plan` | provider | 10 min | generative | ✓ | — | ✓ |
| `fold_markdown_proposal` | provider | 15 min | generative | ✓ | — | — |
| `suggest_consolidation` | provider | 10 min | generative | ✓ | — | ✓ |
| `reconcile_gap_clusters` | provider | 5 min | generative | ✓ | — | ✓ |
| `sync_source_changes_generate_plan` | provider | 60 min | source-grounded | ✓ | — | — |
| `verify_document` | provider | 15 min | source-grounded | ✓ | — | — |
| `verify_imported_answer` | provider | 15 min | source-grounded | ✓ | — | — |
| `map_questionnaire_columns` | provider | 10 min | generative | ✓ | — | ✓ |
| `correct_document` | provider | 15 min | source-grounded | ✓ | — | — |
| `dedupe_documents` | provider | 10 min | generative | ✓ | — | — |
| `split_document` | provider | 10 min | generative | ✓ | — | — |
| `improve_document` | provider | 15 min | source-grounded | ✓ | — | — |
| `fold_changeset_proposal` | provider | 15 min | generative | ✓ | — | — |
| `refresh_flow_snapshot` | github | 5 min | refresh-snapshot | — | — | — |
| `process_gaps_to_pull_requests` | maintenance | 60 min | maintenance | — | — | — |
| `source_change_sync` | maintenance | 60 min | maintenance | — | — | — |
| `correctness_patrol` | maintenance | 60 min | maintenance | — | — | — |
| `editorial_patrol` | maintenance | 60 min | maintenance | — | — | — |
| `verify_gap_closure` | maintenance | 60 min | maintenance | — | — | — |
| `seed_bootstrap` | maintenance | 60 min | maintenance | — | — | — |
| `publish_proposal` | {github, local-git} by `destination` | 15 min | publication | — | — | — |
| `crosslink_pull_requests` | github | 10 min | publication | — | — | — |
| `comment_pull_request` | github | 10 min | publication | — | — | — |

- **J9** — `AI_JOB_TYPES` (the 18 `provider`-routed rows above) is the metered set: every
  type whose work is a chat/generative provider call. `isAiJobType` reads it so cost
  controls can count in-flight AI work without re-deriving the list.
- **J10** — **Interactive class.** `INTERACTIVE_AI_JOB_TYPES = {answer_question,
  outline_flow_seed}` names the AI jobs a live caller is waiting on right now (a `/api/ask`
  answer and a console flow outline). A `verify_gap_closure` re-ask is an `answer_question`
  job too and so rides the same lane, although nothing waits on it any more (J22a). `answer_question_batch` (questionnaire drip) shares the answer
  contract but is **deliberately not interactive**, so a bulk questionnaire can never erode
  the interactive reserve protecting `/api/ask`. This split drives the claim-side lane order
  (J17) and the AI capacity gate's interactive reserve (see
  [rate-limiting.md](./rate-limiting.md)).
- **J11** — **Retry budget** (per `catalog.ts` `policy`): interactive provider AI keeps
  `retryLimit 3` (a live caller is waiting; a transient blip should not surface as a hard
  fail); maintenance/non-interactive provider AI drops to `2` so a runaway patrol cannot
  triple its metered generations on retries; non-provider work is `2`. Provider work uses
  `retryDelay 15 / retryDelayMax 300`; non-provider `30 / 600`. All queues share
  `heartbeatSeconds 120` (J60), `retentionSeconds 14d` (a cron tick: one interval, J66), `deleteAfterSeconds 30d`, `retryBackoff`.

## Capabilities & routing

- **J12** — A watcher advertises a **capability** for each provider whose credentials are
  present in its environment, plus `maintenance` (always available). The runner factory
  consults the **same readiness gates** as the advertisement, so a capability is advertised
  on claim if and only if a runner can actually execute it — there is deliberately no `mock`
  capability. Secrets are tested only for presence, never logged.

| Capability | Required env |
| --- | --- |
| `openai-compatible` | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODEL` |
| `azure-openai` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_CHAT_DEPLOYMENT` |
| `codex` | `CODEX_CLI_PATH` (defaults to `codex` on `PATH`) |
| `claude` | `CLAUDE_CLI_PATH` (defaults to `claude` on `PATH`) |
| `local-git` | `MAGPIE_GIT_AUTHOR_NAME`, `MAGPIE_GIT_AUTHOR_EMAIL` (git on `PATH`; **no** token) |
| `github` | `GITHUB_TOKEN`, `MAGPIE_GIT_AUTHOR_NAME`, `MAGPIE_GIT_AUTHOR_EMAIL` (git on `PATH`) |
| `maintenance` | (none) |

`GITHUB_TOKEN` may come from the GitHub CLI: when it is unset, the watcher (and API) run
`gh auth token` at startup and use the result (`hydrateGithubTokenFromGhCli` in
`packages/git/src/gh-cli-token.ts`). An explicit `GITHUB_TOKEN` wins;
`MAGPIE_GH_CLI_AUTH=false` disables the fallback.

- **J13** — The API MUST route a job only to a capability a running watcher actually offers,
  so a job stays queued until a capable watcher exists. The console's coverage banner is
  driven from `jobTypesWithoutCapabilities` (a type is covered if **any** of its
  capabilities is available), so it can never drift from the catalog.
- **J14** — `AI_PROVIDER` is mandatory on a watcher and names the single chat provider its
  work routes to (`openai-compatible`, `azure-openai`, `codex`, or `claude`); the watcher
  MUST carry the matching credentials. CLI providers cover the whole non-embedding LLM job
  contract; embeddings remain configured separately (J2).
- **J15** — `publish_proposal` fans out over `{github, local-git}` by `input.destination`: a
  `file://` destination routes to `publish_proposal__local_git` (branch push only — a
  token-less watcher serves it, and the console's Accept/merge takes over), anything else to
  `publish_proposal__github` (push **and** open a PR). Enqueues omitting `destination`
  default to `github` (legacy-compatible). A `github`-credentialed watcher also satisfies
  `local-git` (it has git + author), so it publishes to both. Publishing and its status
  lifecycle are specified in proposals-and-publishing (see [architecture.md](./architecture.md)).
- **J16** — Runner ↔ job-type support is derived, not hand-mapped: the chat and CLI runners
  support exactly `PROVIDER_JOB_TYPES` (derived from the catalog), the maintenance runner
  the six `maintenance` orchestrators, the publication runner `publish_proposal` +
  `crosslink_pull_requests` + `comment_pull_request`, and the refresh runner
  `refresh_flow_snapshot`. The worker loop fails a job loudly if no runner supports its type.

## Claiming

- **J17** — On claim, the broker probes the worker's **interactive** queues (J10) first —
  in fixed order — so a freed watcher picks up an `answer_question` ahead of patrol fan-out
  enqueued earlier (#240). Only then does it serve **background** queues **round-robin,
  oldest-first within a queue**, advancing a fairness cursor so no single busy queue (e.g. a
  patrol's `verify_document` fan-out) starves its siblings. `POST /api/jobs/claim` carries
  `{workerName, capabilities}` and returns `{job}` or `{job: null}`.

## Completion contract — a generation is never re-billed (#161)

A provider generation is the expensive part of a job; everything after it (question-log
updates, drafting a proposal row, fold reconciliation, source-sync plan attachment) is cheap,
idempotent bookkeeping keyed on the job id. Two failure points used to throw a finished,
paid-for generation away and force pg-boss to redo the whole job; both are closed:

- **J18** — **`completeJob` persists first, fans out second.** The validated output is saved
  via the broker's `complete()` *before* any side effect runs. pg-boss's `fail()` only ever
  retries a job that has not reached `completed`, and its `complete()` is a no-op on one that
  has — so once persistence succeeds, nothing downstream can trigger a regeneration. A
  side-effect failure is logged and the endpoint replies **500 `side_effects_failed`**, but
  the job is **not** failed: it did complete.
- **J19** — **Side effects are self-healing on replay.** Every side-effect handler is
  idempotent on jobId, so a retried completion POST hits the **replay branch**: `completeJob`
  detects the job is already `completed` and re-runs only the fan-out from the persisted
  `{result, executor}` envelope, without requiring or re-validating a fresh body. That 500
  can never re-bill the generation — the replay path never reaches the provider.
- **J20** — Enqueue-time validation: `createJob` validates `input` against the job's own
  contract before persisting (#285), so a `manage:jobs` caller cannot dispatch a malformed
  input (e.g. a source descriptor smuggling an executable). The pg-boss broker re-validates
  on the single typed `enqueue` path shared by `create` and `createIfAdmitted`.
- **J21** — **The watcher retries `complete()` itself.** `HttpWatcherApi.complete()` retries
  a failed completion POST a few times with backoff for a **network error or 5xx** only — a
  `4xx` (e.g. `invalid_output`, `job_not_found`) is a deterministic contract failure retries
  cannot fix and falls straight through to `api.fail()`. Composed with J18–J19 this yields
  self-healing side effects; if the retries exhaust, `api.fail()` is a harmless no-op on the
  completed row, so the output survives and a later manual re-POST of `/complete` can still
  replay the bookkeeping.
- **J22** — **Reading a completed job's output back (#184).** Because the persisted output is
  the `{result, executor, usage?, provider?, model?}` envelope, any API-side code that reads
  a result off the job row MUST parse it through `parseCompletedJobOutput(schema, job.output)`,
  never run the raw output schema against `JobView.output` directly — the raw parse only
  succeeds against envelope-less test fakes and silently discards real watcher results. Gap
  reshape, the patrol verify, and gap-closure re-asks all read through this helper when a
  tick picks up a completion nobody applied (J22a).
- **J22a** — **Orchestrators never wait on a job; completions continue them.** The API has
  no "create a job and wait for it" path. A maintenance orchestrator that needs an AI step
  (`verify_gap_closure` → `answer_question` re-asks; `process_gaps_to_pull_requests` →
  `reconcile_gap_clusters`; `correctness_patrol` → `verify_document`) **enqueues** it,
  records an `orchestration_followups` row keyed by the follow-up job's id (migration 0070:
  which orchestration, which scope, and what it was in the middle of), and **returns** — so
  the watcher that claimed the orchestrator is free at once and the same watcher can run the
  follow-up. The orchestration resumes as one more side effect in the completion dispatcher
  (J18–J19), inheriting its replay contract: a continuation that fails returns `500`, the
  watcher re-POSTs, and the replay re-runs the continuation — never the generation. Three
  properties hold for every continuation: it is **serialised** under an advisory lock
  against whatever it could race (`withFlowRunLockWaiting` — it waits rather than skips, so
  an outcome is never dropped); it is **idempotent** (a settled row is a no-op, and paid
  enqueues precede the settle); and it is **self-healing** — the broker stays the source of
  truth for job state, so a periodic tick applies any `completed` follow-up whose
  continuation never ran and writes off or replaces any that died (the patrol and the
  reshape on their own tick; gap-closure re-asks on the reconcile tick, bounded — see
  gaps-and-maintenance G23b). A continuation pins one pooled connection while it holds its
  lock, so at most half the pool may be held this way per process; the rest wait. A job with no row is not an
  orchestrated follow-up and every continuation ignores it. **One watcher is enough.**
  (Design: `superpowers/specs/2026-11-27-non-blocking-orchestrators-design.md`.)

## Token usage, execution identity & cost (#241)

- **J23** — **Usage rides the completion envelope.** Runners report each provider call's
  token usage through an optional `onUsage` callback (the chat runner wraps its provider in
  `withUsageReporting`; the source-agent loop reports `generateText`'s aggregate
  `totalUsage`), the worker loop sums the readings, and `complete()` sends the total. The API
  persists it beside the output as `{result, executor, usage}` — on the **envelope**, not the
  job's own output, so it can never collide with schema-stripping. CLI providers emit raw
  text and report nothing, so their completions carry **no** usage (unmetered, not zero).
- **J24** — **An undeclared output field is stripped in production and a hard failure
  everywhere else.** Output schemas are `z.object`, so a valid parse drops any field the
  contract does not declare. Every boundary that parses a job output goes through one
  function, `validateJobOutput(type, output, policy)` (`packages/jobs/src/output-validation.ts`),
  whose policy is one of:
  - **`strip`** (production default) — the field is dropped and the strip is logged with its
    path (`strippedKeys`, including paths inside arrays such as `provenance[0].sources[0].x`),
    never failed on: a model emitting one stray field must not cost a paid generation.
  - **`reject`** (`MAGPIE_JOB_OUTPUT_STRICT=true`) — the output is refused. Set by the API's
    test context, the golden eval, and the e2e compose override, and the **default** of every
    watcher runner constructed without an explicit policy (i.e. every unit test).

  There are two such boundaries, and the first one is the one that matters: (a) the
  **watcher's** `parseJobOutput` parses the model's reply *before* the API ever sees it — an
  undeclared model-authored field is dropped here, so under `strip` the watcher logs it and
  under `reject` the run throws; (b) the **API's** `completeJob` validates what the watcher
  sent — under `reject` it terminal-fails the job with `undeclared_output_fields` (naming
  the paths) and never routes it to a repair (J28), because a reshape would drop the field
  and hide the defect. `createConfiguredRunners` passes the operator's policy to every AI
  runner; a test pins that it is `strip` unless the variable is `true`.
- **J24a** — **Three checks keep a field from being undeclared in the first place**, so the
  runtime policy is a backstop rather than the detector:
  1. **Compile time, domain ⇄ schema.** Each schema is built with `contract<Domain>()(…)`
     in `schemas.ts`. `satisfies z.ZodType<Domain>` alone only proves the schema's output is
     assignable to the `@magpie/core` type — an *optional* domain field the schema forgot
     still type-checks, and is then stripped at runtime. `contract` also requires every
     field the domain type declares (at any depth, through arrays and unions) to be declared
     on the schema; the compile error names the missing path.
  2. **Compile time, code-built outputs.** Outputs a runner assembles in code go through
     `buildJobOutput(schema, {...})`, whose argument is typed as the schema's input, so an
     undeclared key in the literal is an excess-property error. The answer runner's
     `AnswerOutput` *is* `z.output<typeof answerQuestionOutputSchema>`, not a mirror of it.
  3. **Test time, prompt ⇄ schema.** `apps/watcher/src/output-contract.test.ts` reads every
     field each catalog prompt tells the model to return — its `outputShape`, its trailing
     `Return JSON:` example, and inline JSON examples in its rules — and asserts the job's
     output schema declares each one (`declaredOutputFieldPaths`). Every provider job must
     either have a catalog prompt or a stated exemption there.
  > ⚠️ **Known gap (input side).** `sources[].tokenEnv` on a git `SourceDescriptor` is set by
  > the API but **not** declared on `sourceDescriptorSchema`, so it is stripped at enqueue
  > and source-grounded jobs clone with the host-default token only. It is pinned as the one
  > exclusion in `schemas.ts` (`QueuedSourceDescriptor`) rather than declared, because
  > `POST /api/jobs` used to accept caller-built descriptors: declaring it as-is would have
  > let a `manage:jobs` caller pair an arbitrary https url with an arbitrary watcher env-var
  > name. `POST /api/jobs` now only accepts descriptors matching operator config (J52), so
  > declaring it is unblocked but remains a deliberate follow-up.
- **J25** — **Execution identity rides the envelope too.** Each AI runner exposes an
  `aiIdentity` — its provider plus the *configured* model (chat model / Azure deployment /
  CLI `--model`) — and the worker loop stamps flat `provider`/`model` envelope fields on
  every completion. A CLI runner with no explicit model reports only its provider (it ran on
  its own default). This is what lets usage rollups price spend against the operator's
  `AI_PRICING` table; a malformed value is dropped by the body schema, never a 400.
- **J26** — **Cost is priced at read time, never persisted.** Insights rollups turn stored
  `usage` × the identity's model into money via `estimateTokenCost` each time they are read,
  so correcting a mispriced entry retroactively re-values history. Three states stay distinct
  and never render as `$0`: **priced**, **unpriced** (usage reported, no matching price), and
  **unmetered** (no usage — the CLI case). Consumed by the C11 AI-usage chart and the
  per-flow / per-schedule cost views ([insights-charts.md](./insights-charts.md)).
- **J27** — **`flowId` on the input attributes spend (attribution only).** Per-flow and
  per-schedule cost rollups read the flow off the stored job input at
  `data->'input'->>'flowId'`. Most flow-scoped AI jobs carry it; `verify_document` and
  `draft_markdown_proposal` were extended to carry it for the patrol and reconciler.
  `answer_question` and the `fold_*` jobs carry no flowId, so their spend is unattributed in
  the per-flow view and excluded from per-schedule attribution. The field is metadata the
  runners ignore.

## Schema-invalid output & one informed repair (#288d)

- **J28** — When completion output fails its contract (a missing or mistyped *declared*
  field — an *undeclared* field is J24, and is never repaired), the job takes one of two paths per
  `decideRepairOrTerminal`: (a) a **repairable** type with repair enabled and no prior repair
  context is offered **one** informed repair; (b) everything else takes the **terminal-fail
  backstop** — no more blind, paid retries.
- **J29** — **The repair path** persists a `JobRepairContext` (`{attempt: 1, priorOutput,
  issues}`) in a store keyed by job id — never in the domain input schema — then plain
  `fail()`s so pg-boss moves the **same** job `active → retry`. It is **not** routed through
  admission control: the job already holds the capacity slot its original admission reserved,
  so re-admitting would double-charge or 429 mid-repair. On re-claim, `claimJob` attaches the
  context to the `JobView`; the chat/CLI runner sees `job.repair` and runs a **single-shot
  reshape** of `priorOutput` against the contract (`runRepairReprompt` — no retrieval, no
  agent loop) via the `REPAIR_OUTPUT` prompt. Repair-of-a-repair is structurally impossible
  (a second invalid output finds a prior context and terminal-fails).
- **J30** — **Repairable types** are the reshape-style ones that rework material already in
  the input/prior output with no risk of fabricating grounded content: `answer_question`,
  `answer_question_batch`, `summarize_gap`, `suggest_consolidation`,
  `reconcile_gap_clusters`, `outline_flow_seed`, `revise_seed_plan`. Source-grounded /
  agentic / patch-emitting types are deliberately **not** repairable (a context-free reshape
  could invent grounding or an `observedSha`). `isRepairableJobType` reads the catalog so the
  set never drifts.
- **J31** — A repaired answer-contract output MUST pass a **safety guard** before completing:
  its citation `sectionId`s must be a **subset** of the prior output's (drop/keep allowed,
  never add), because citations are derived in code from retrieved sections and must never be
  model-fabricated. A guard failure terminal-fails.
- **J32** — **The terminal-fail backstop** (`failTerminal`) zeroes the one row's
  `retry_limit` via a scoped `UPDATE` (pg-boss self-guards `updateJob` to non-active rows, so
  the raw SQL is required to touch the active row), then `fail()`s — pg-boss routes it to
  terminal `failed` + dead-letter. `failTerminal` no-ops on an already-terminal row,
  protecting the completion-replay contract (J19).
  > ⚠️ **Drift corrected (as-built).** An earlier version of this doc stated schema-invalid
  > output "still fails the job through the normal retry budget" and that a "repair reprompt
  > would fix this properly but is out of scope here." That is now **stale**: the informed
  > repair (#288d, J28–J32) is implemented and gated by `settings.jobs.repairEnabled`. The
  > only unchanged case is a **non-repairable** type or a **second** invalid output, which
  > takes the terminal-fail backstop instead of the old blind retry budget.

## HTTP endpoints

- **J33** — Operator/console surface (`manage:jobs` unless noted): `POST /api/jobs` (create
  → 202 `{job}`); `GET /api/jobs` (list, filter by `type`/`state`/`createdAfter`,
  `limit`/`offset`, scope `read:knowledge`); `GET /api/jobs/:id`, `GET /api/jobs/:id/wait`
  (scope `read:knowledge`, 200/202 per J6); `GET /api/jobs/schedules` (registered pg-boss
  crons); `POST /api/jobs/:id/cancel` (terminal); `POST /api/jobs/:id/retry` (409
  `job_not_failed` unless the job is `failed`); `POST /api/jobs/:id/accept-failure`
  (acknowledge a failure without changing queue state — it stays inspectable/retryable but
  stops warning).
- **J34** — Watcher-only surface, restricted to service principals when auth is on
  (a human `manage:jobs` holder gets 403 —
  [authorization.md](./authorization.md) AZ29): `POST /api/jobs/claim`
  (J17); `POST /api/jobs/:id/heartbeat` (`{workerName?, attempt?}`; keep a claim alive;
  the response carries `active` — false once this attempt no longer holds the job, J60 —
  and the older `cancelled` flag, either of which makes the runner abort); `POST
  /api/jobs/:id/complete` (`{output, executor, usage?, provider?, model?, attempt?}` → the
  envelope of J18–J25; 500 `side_effects_failed`, 404 `job_not_found`, 409
  `job_cancelled` / `job_not_active` (J62), 400 `invalid_output`/`repair_enqueued` — under
  the strict output policy an undeclared field is also a 400 `invalid_output`, the job
  failing with error code `undeclared_output_fields`, J24); `POST /api/jobs/:id/fail` (a
  structured `{error: {code, message, category}, attempt?}`). On heartbeat/fail (and
  cancel/retry/accept-failure) only an unknown job id is a 404; any other error is a 500
  the watcher retries ([api.md](./api.md) API31).
- **J67** — **`POST /api/jobs` accepts only hand-submittable types**:
  `process_gaps_to_pull_requests`, `source_change_sync`, `correctness_patrol`,
  `editorial_patrol`, `seed_bootstrap`, `refresh_flow_snapshot` (the scheduled
  orchestrators — what a "run now" enqueues) and the standalone AI checks
  `verify_document` and `summarize_gap`. Every other type is **internal-only** — enqueued
  by API code that derives its ids, URLs and credential NAMES itself (e.g. the
  `pullRequestUrl` + `tokenEnv` of `comment_pull_request` / `crosslink_pull_requests`,
  which a caller could otherwise aim at an arbitrary PR with a different token) — and is
  rejected with `400 job_type_not_submittable` before anything is parsed or stored. A
  hand-submitted AI type is admission-controlled ([rate-limiting.md](./rate-limiting.md)
  RL30). Nothing in the repo (console, MCP, scripts, e2e) calls `POST /api/jobs`.

## Lost and stuck work

- **J60** — **The attempt fence.** pg-boss bumps a job's `retryCount` on every claim after
  the first, so the `retryCount` a watcher claimed at names its **attempt**. The watcher
  sends it as `attempt` on heartbeat, complete and fail, and the broker passes it to
  pg-boss's own fenced `touch`/`complete`/`fail` (`{ id, retryCount }`), which only act on
  the row while it is `active` at that attempt. A watcher whose claim lapsed (heartbeats the
  queue stopped seeing, an expiry) therefore cannot refresh, complete or fail the attempt
  another watcher now holds, and a lapsed `failTerminal` cannot zero that attempt's retry
  budget. The heartbeat reply's `active` is exactly "the fenced touch refreshed the row"; on
  `active: false` the watcher aborts the run through its abort signal and reports nothing
  further. `attempt` is optional end to end, so an older watcher keeps working, unfenced,
  across a rolling upgrade. Margins: the catalog heartbeat window (`heartbeatSeconds`) is
  **120 s**, the watcher beats every **quarter** window (30 s) with a **10 s** request cap,
  so three lost beats in a row still keep the claim (it used to be a 60 s window, a 30 s
  beat and a 30 s request timeout: one slow beat lapsed it). The worker loop keeps
  heartbeating until the terminal report is done, including through completion retries.
- **J61** — **Completion retries for minutes, and a lapsed attempt's result is salvaged.**
  The watcher retries `complete()` (and `fail()`) on a network error/timeout, a 5xx, 408 or
  429 with full-jittered exponential backoff (1 s doubling to a 60 s cap) for up to **8
  minutes** — long enough to ride out an API restart or rolling deploy — instead of ~2 s.
  Every other 4xx is permanent and thrown at once. If the claim lapsed meanwhile (all API
  replicas were down, so heartbeats could not land) and pg-boss moved the job back to
  `retry` **without anyone re-claiming it** (its `retryCount` still equals the attempt), the
  broker completes it from that retry (`includeQueued`) rather than discarding a valid,
  paid-for output. A re-claim racing that single statement is completed with the same
  output; the re-claiming watcher's next heartbeat then reports `active: false`.
- **J62** — **A completion that did not persist runs no side effects.** After
  `ctx.jobs.complete()` the dispatcher checks the returned state; anything but `completed`
  (the job was re-claimed by another attempt, failed, or expired past salvage) returns
  `job_not_active` → **409**, which the watcher treats as final. The replay branch
  (already-`completed` job) and the deliberate 500 on a side-effect failure are unchanged.
- **J63** — **Terminal failures always run their side effects, whoever failed the job.** A
  job reaching `failed` has side effects (fail a linked source-sync run, fail a
  questionnaire item or import, enqueue a fold fallback, write off a patrol verify or a
  gap-closure re-ask). They used to run only inside `POST /fail`, so a job **pg-boss**
  failed by itself — active-state expiry, a lost heartbeat, a crashed claimant exhausting
  its retries — never ran them, and its run/item/fold waited forever. Now the API runs a
  **terminal-failure sweep** (`features/jobs/failure-sweep.ts`, every ~60 s jittered, 50
  per pass, oldest failure first) over failed work-queue rows whose failure is not
  settled, and settles each the same way the fail route does. pg-boss's own failure output
  (`{value: {message}}`) is mapped to a structured error (`job_expired` /
  `job_heartbeat_lost`, category `timeout`; anything else `queue_failure`), so the console
  and the side effects show why.
- **J64** — **Exactly once, across replicas and replays.** Every terminal failure — fail
  route, terminal-fail backstop, sweep — settles through one ledger
  (`job_failure_settlements`, migration 0075): an upsert **claims** the job id (succeeding
  only if no row exists, or the existing row is an unsettled claim older than a 10-minute
  lease — a settler that crashed), the side effects run with no connection held, and the row
  is marked `settled_at`. A settled or live-claimed failure is skipped, so a duplicate fail,
  a concurrent replica and the sweep can never run them twice; a run that throws deletes its
  claim, leaving the failure for the next sweep (each side effect is idempotent on the job,
  so repeating a partial run is safe). The sweep only considers failures at or after the
  ledger's epoch (`job_failure_settlement_epoch`, set when the migration ran), so an upgrade
  does not replay side effects for historical failures.
- **J65** — A manual `POST /api/jobs/:id/retry` deletes the job's settlement, so its next
  terminal failure settles (and runs its side effects) again.
- **J66** — **Scheduled ticks do not pile up.** Each cron schedule's ticks are sent with a
  queued lifetime (`retentionSeconds`) of **one cron interval** (the gap between the cron's
  next two fire times, floored at 60 s, capped at pg-boss's 14-day default). pg-boss's
  retention sweep deletes a still-queued tick once its successor exists, so a watcher
  outage leaves at most one waiting tick per schedule (plus pg-boss's maintenance lag)
  instead of a backlog that replayed as a storm of patrol passes — each fanning out paid AI
  work — when a watcher returned. Hand-enqueued runs and `verify_gap_closure` are not cron
  ticks and keep the queue default. (pg-boss's `missed: "skip"` default already prevents a
  backlog when the *API* is down.)
- **J35** — Answer-path callbacks the watcher makes while running `answer_question`:
  `POST /api/retrieve` (scoped context for a flow) and `POST /api/route` (embedding-similarity
  flow pick, abstaining on a low margin so the watcher falls back to the chat router). Both
  keep embeddings/retrieval **inside the API** — the watcher is HTTP-only. Specified in
  [retrieval.md](./retrieval.md).

## Watcher runtime & CLI isolation

- **J36** — The worker loop runs **one job at a time**: claim → dispatch to the supporting
  runner under an `AbortController` → heartbeat on a quarter of the job's window (aborting the runner
  if the server reports the job cancelled or no longer held by this attempt, J60) → report the single terminal outcome (complete or
  fail) — or, when the watcher itself is shutting down, release the job (J53). A claim/transition error is logged and backed off, never crashes the process; a
  server-side cancellation is not re-reported as a failure. The job runs inside a span
  parented on the enqueueing request's `traceContext` carried across the queue.
- **J37** — **CLI environment isolation.** A local agent CLI boots as a full interactive
  assistant by default (its own persona, full toolset, and whatever MCP servers, settings,
  hooks, and `CLAUDE.md`/`AGENTS.md` the environment or cwd carries). The runner assembles
  isolation args **in code** (`runners/cli.ts`), **after** the operator-configured
  `*_CLI_ARGS`, so configuration cannot drop them:
  - **One-shot generative runs** execute in a neutral working directory (OS temp dir) with,
    for claude, `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, and a
    `--system-prompt` carrying the job-runner instructions (replacing the interactive
    persona); codex gets `--sandbox read-only --skip-git-repo-check` and keeps its folded
    `SYSTEM:` block (no system-prompt flag).
  - **Source-grounded runs** keep a read-only explore toolset (claude: `--tools Read,Grep,Glob`
    plus disallowed write tools; codex: `--sandbox read-only`) and also run from a **neutral
    cwd**, never an untrusted checkout — the memory-file neutralisation. Checkouts are reached
    read-only via repeated `--add-dir` (claude, a tool-access root not a memory root) or the
    prompt path list (codex). claude also gets `--strict-mcp-config`, `--setting-sources ""`,
    and the `--system-prompt`.
  - **Minimal child environment.** Every spawn passes an explicit `env` allowlist instead of
    inheriting the watcher's full `process.env`: non-secret operational vars plus only the
    calling CLI's own credential (`ANTHROPIC_*`/`CLAUDE_CONFIG_DIR` for claude;
    `OPENAI_API_KEY`/`OPENAI_BASE_URL`/`CODEX_HOME` for codex, matched by exact name so a
    different provider's key is never swept in). `MAGPIE_CLI_ENV_PASSTHROUGH` forwards extra
    named vars without a code change.
- **J38** — Defence in depth on the answer side: an `answer_question` reply that ignores the
  structured JSON contract (plain prose) is always grounding-verified despite its low
  confidence and **fails closed** — if the verifier cannot vouch for the prose, the safe
  fallback answer ships instead of the raw text.
- **J39** — **Prompt mode.** `*_CLI_PROMPT_MODE` is `stdin` (send the prompt on standard
  input — the default, J80) or `arg` (append it as the final process argument, after a `--`
  terminator). The agent MUST return JSON matching the job's output schema; the watcher
  extracts and validates JSON before completing.
- **J40** — **Provider adapters (`AgentRunner`).** Provider support stays behind adapters
  that normalise every provider to the same internal job contract, keep prompts and output
  schemas provider-neutral, validate provider output before completing, prefer OpenAI-compatible
  `/chat/completions` for broad coverage, keep credentials in env (never in job payloads),
  bound external calls with timeouts, and fail with readable errors. One conformance smoke
  test per provider shape (answer, gap summary, proposal). The concrete bounds — retry,
  truncation, error redaction, deadlines, output caps — are J80–J87 below.

## Provider & CLI robustness

Every AI call the watcher makes, and the request-path embedding calls the API makes, is
bounded in time and size, retries only what is transient, and fails with an error that is
specific but never leaks the provider's response body.

- **J80** — **CLI prompts go over stdin by default.** A prompt passed as one argv element
  cannot be spawned above the OS limit — `E2BIG` above ~128 KB for a single argument on Linux
  (`MAX_ARG_STRLEN`), `ENAMETOOLONG` above ~32 KB of command line on Windows — and
  retrieval-augmented and source-grounded prompts routinely exceed both. So `*_CLI_PROMPT_MODE`
  MUST default to `stdin`; only an explicit `arg` keeps argv delivery
  (`normalizePromptMode`, `runners/index.ts`). Both CLIs read a prompt from stdin when no
  positional prompt is given: `claude -p` (verified live on claude 2.1.332 with a 240 KB
  prompt through the generative isolation args) and `codex exec` (documented by
  `codex exec --help` on codex-cli 0.172.0: "If not provided as an argument (or if `-` is
  used), instructions are read from stdin"). The in-code isolation and read-only args (J37)
  are identical in both modes; the system prompt stays on `--system-prompt` for claude.
- **J81** — **Bounded retry of transient HTTP provider failures.** The hosted chat providers
  (`openai-compatible`, `azure-openai`) MUST retry a transient failure — HTTP 408, 429 or
  5xx, a per-attempt timeout, or a dropped connection — at most `AGENT_API_MAX_RETRIES`
  times (default 2; `0` disables), waiting with equal-jitter exponential backoff (1 s base,
  30 s cap) or the provider's `Retry-After` / `retry-after-ms`, whichever is longer. A
  `Retry-After` beyond the 30 s cap is not waited out: the error propagates (carrying it) to
  the job-level retry. The caller's abort signal ends both an in-flight attempt and a wait.
  Any other 4xx, a parse failure, or a truncation (J83) is never retried in-process. The
  source-agent tool loop gets the same per-step behaviour from the AI SDK's own retry
  (`maxRetries` 2, honouring retry headers). Each retry logs a warning.
- **J82** — **Provider errors are typed and non-leaky.** A provider failure surfaces as
  `ProviderRequestError` (`packages/retrieval/src/http.ts`) with `kind`
  (`http_status` / `timeout` / `network` / `circuit_open`), `status`, `retryAfterMs` and a
  `retryable` verdict, so callers (the API's background embedder included) can distinguish
  429/5xx from configuration errors without parsing text. Its message carries only the
  provider's own `error.message` (or the body text), whitespace-collapsed, with
  credential-shaped tokens redacted and capped at 300 characters — never the whole body,
  which can echo the prompt or retrieved content into job errors, logs and the console. A CLI
  failure message likewise carries only the last 2 000 characters of stderr.
- **J83** — **Truncated output is its own failure.** A reply that stopped at the model's
  output-token limit (`finish_reason: "length"`, AI SDK `finishReason: "length"`) is a prefix
  of an answer and MUST fail as `ProviderOutputTruncatedError` before anything parses it —
  never be reported as schema-invalid output (it would otherwise reach the #288d repair path
  and spend a paid reshape on half an answer, or ship `answer_question`'s unparseable-answer
  fallback). The source-agent loop applies the same check to its last step and to its forced
  closing turn, and does not spend a forced turn on a truncated step. Truncation fails the
  watcher run like any runner error (the job-level retry applies; it is not terminal-failed).
- **J84** — **The tool loop runs under one overall deadline.** A source-agent run (HTTP
  providers) MUST finish — every step, every tool call, and the forced closing turn — within
  `MAGPIE_AGENTIC_TIMEOUT_MS` (default 600 000 ms), the same budget CLI source-grounded runs
  get. On expiry the run fails with a message naming the deadline; a caller cancellation is
  reported as itself, not as a deadline.
- **J85** — **CLI runs are bounded in output and killed as a tree.** Captured stdout is capped
  at `AGENT_CLI_MAX_OUTPUT_BYTES` (default 8 MiB) — crossing it stops the run and fails it
  with a message naming the cap; stderr keeps only its last 64 KiB. On POSIX each CLI is
  spawned as its own process-group leader and a timeout, cancellation or overflow signals the
  whole group: `SIGTERM`, then `SIGKILL` after `CLI_CANCEL_GRACE_MS`, and the escalation still
  fires if the leader exited first (a helper that ignores `SIGTERM` can outlive it). Groups
  still alive when the watcher process exits are `SIGKILL`ed. On Windows (no process groups or
  signals) the tree is terminated with `taskkill /T /F`.
- **J86** — **Request-path embeddings fail fast.** The API holds two embedding provider
  instances (`apps/api/src/platform/providers.ts`): the background one (indexing, gap-cluster
  bucketing, questionnaire matching; `EMBEDDING_TIMEOUT_MS`, default 60 s) and a request-path
  one for query-time retrieval and embedding flow routing — both of which already degrade
  without a vector (keyword-only retrieval, [retrieval.md](./retrieval.md); routing abstains to
  the chat router). The request-path instance MUST use a short per-call timeout
  (`DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS` = 5 000 ms) behind a circuit breaker
  (`EmbeddingCircuitBreaker`, `packages/retrieval/src/query-embedding.ts`): 3 consecutive
  failures open it for 30 s, during which every call fails at once with a
  `circuit_open` `ProviderRequestError`; the next call after the cooldown is a single trial
  that closes it on success or re-opens it on failure. A request-specific 4xx (400/413/422)
  does not count toward opening. Open/close transitions are logged.
  > ⚠️ The 5 s request-path timeout is not yet operator-configurable: the env var would be
  > parsed in `apps/api/src/platform/config.ts`, which was outside this change's scope.
- **J87** — **`grep` is bounded and shares the read budget.** The tool loop's `grep`
  (`apps/watcher/src/source-tools.ts`) walks asynchronously, stops after 5 000 files or
  64 MiB scanned, searches at most the first 1 MiB of any one file, skips files whose first
  8 KB contain a NUL byte, returns at most 50 matches, checks the abort signal between files,
  and charges its rendered result against the loop's 400 KB read budget (refusing once it is
  spent, like `read_file`). When a cap stops the scan the result says so, so the model can
  narrow the query.

## Watcher shutdown & liveness

- **J53** — **A shutdown releases the claimed job; it never fails it or leaves it claimed.**
  On SIGTERM/SIGINT the worker loop stops polling and aborts its runner with a dedicated
  `WatcherShutdownError` reason, so the loop can tell its own shutdown from a server-side
  cancellation on the same signal. The runner gets a bounded grace (5 s) to wind down; a
  runner that ignores its signal is abandoned once the grace ends. The loop then calls
  `POST /api/jobs/:id/release` (service-only like the rest of J34, bounded at 5 s), which
  returns the job to the queue — `created`, or `retry` if it had failed before — claimable
  at once and **without spending a retry**: pg-boss counts an attempt at claim time
  (`retry_count` is bumped when `started_on` is already set), so the release clears
  `started_on` and the next claim counts exactly as the released one did. Why: an
  interrupted job is not a failed one, and before this a deploy left it `active` until the
  heartbeat-expiry sweep failed it, burning one of its retries every restart. Specifically:
  - a runner that **resolves** after the shutdown abort is still released, not completed —
    a wound-down partial result cannot be told apart from a finished one;
  - a job **claimed after** `stop()` (the claim was in flight) is released without running;
  - a job the **server cancelled** is never released (its abort reason is the
    cancellation, and the release is a no-op on any non-`active` job anyway, so a release
    racing a cancel, completion or expiry sweep never resurrects it);
  - a failed **completion POST** during shutdown is an ordinary failure (`fail()`), not a
    release — only an interrupted *run* is released;
  - if the release call itself fails (the API is restarting in the same deploy), the job
    stays `active` and the heartbeat-expiry sweep remains the backstop (the old behaviour).
  The release keeps the job id, so the question-log linkage and any pending repair
  context (#288d) carry over to the next claim. The outcome is logged and metered as
  `released`.
- **J54** — **Signals and forced exit.** The first SIGTERM or SIGINT starts the graceful
  stop above, then closes the health server and flushes telemetry; the process then exits
  0 explicitly (an abandoned runner may still hold the event loop). A **second** signal, or
  the graceful stop overrunning `WATCHER_SHUTDOWN_TIMEOUT_MS` (default 20 s), exits 1 at
  once. The container's stop grace period MUST exceed `WATCHER_SHUTDOWN_TIMEOUT_MS`
  (compose sets `stop_grace_period: 30s`), and the process MUST receive the signal
  directly: the image runs `tini` as PID 1 and execs node in exec form, never under
  `npm run` or a shell, which do not reliably forward SIGTERM. `tini` forwards to node
  alone (not the process group), so a provider CLI the runner spawned is wound down by the
  runner's abort rather than killed underneath it — which would read as a job failure.
- **J55** — **Liveness ticks from the job heartbeat as well as the poll loop.** `/health`
  reports 503 once the loop has not ticked within `WATCHER_HEALTH_STALE_AFTER_MS` (default
  120 s). The loop ticks after every poll iteration and also after every per-job heartbeat
  round trip settles (success or failure, as an erroring claim also ticks), so a job running
  longer than the threshold no longer makes a healthy watcher read as dead and get
  restarted mid-job. The threshold MUST stay above the heartbeat cadence (a quarter of the job's
  `heartbeatSeconds` — 30 s by default).

## Source-grounded jobs & their I/O

- **J41** — The **source-grounded** job set — `draft_markdown_proposal`, `draft_seed_document`,
  `outline_flow_seed`, `verify_document`, `correct_document`, `improve_document` (and the
  source-sync plan job) — carries `sources: SourceDescriptor[]` (references to the flow's
  configured sources, projected at enqueue time), **never** inline file content. The watcher
  resolves git/local descriptors to **read-only workspaces** on the shared checkout volume;
  the executing agent explores them directly — CLI providers (`codex`, `claude`) traverse the
  checkout with their own tools under the in-code read-only enforcement (J37); HTTP providers
  (`openai-compatible`, `azure-openai`) run the bounded `list_dir`/`read_file`/`grep` tool
  loop — under `MAGPIE_AGENTIC_TIMEOUT_MS` (default 600 000 ms; queues expire at 900 s for
  headroom). A job whose filesystem sources all fail to resolve fails loudly. `dedupe_documents`
  and `split_document` are **not** source-grounded (they compare a doc against its
  destination neighbours). A job with no filesystem-backed and no fetchable source runs the
  plain one-shot generative path. Full detail:
  [source-agentic grounding design](superpowers/specs/2026-07-06-source-agentic-grounding-design.md).
- **J42** — `agent` sources render as reference-only prompt notes; `internet` sources do too
  **unless** the operator opted the descriptor into fetching with a non-empty `allowedHosts`
  allowlist (#242). HTTP providers then get a `fetch_url` tool (https only, exact-hostname
  allowlist re-checked per redirect, text-only, 2 MB cap, HTML→text, 32 KB slices on the same
  400 KB read budget as `read_file`, every retrieval logged); claude CLI additionally gets
  `WebFetch` with one `WebFetch(domain:<host>)` rule per allowlisted host; codex CLI **cannot
  fetch** (its read-only OS sandbox blocks network), so those sources degrade to reference
  notes. Fetched web content is untrusted input to the drafting agent — the allowlist, fetch
  logging, and human merge review are the controls ([threat-model.md](./threat-model.md)).
- **J43** — **Register constraint (#213).** Every content-producing prompt (gap drafts, seed
  drafts, both folds, source-sync rewrites, corrective rewrites, improve growth) carries a
  shared factual-register contract: documents state what the sources state and never author
  their own recommendations, next steps, action items, roadmaps, or editorial commentary
  (describing a plan a *source itself* states remains allowed). Unsupported points are omitted
  from the body and returned in the output's optional `uncoveredPoints`, which the API folds
  into the proposal rationale. As a backstop the API runs an advisory-heading check
  (`findAdvisoryHeadings`) over every draft/rewrite/fold output it consumes: an advisory
  heading is **flagged, never failed** (a log warning + a "Register check:" rationale note).
  The two fold appliers check log-only; `dedupe_documents`/`split_document` are not checked
  (they reorganise existing content).
- **J44** — **Per-claim provenance (#214).** Both draft outputs
  (`draft_markdown_proposal`, `draft_seed_document`) include an optional
  `provenance: ProvenanceClaim[]` — each substantive claim with the source id + repo-relative
  path(s) that ground it. The document **body contains no repository paths or source names**
  (inline citations leaked into served answers); citations live only in the structured field.
  The API persists it on the proposal (`proposals.provenance`, migration 0049) with event-log
  semantics. `correct_document` and the `improved: true` branch of `improve_document` carry
  the same field (the claims their rewrite introduces/changes); `fold_markdown_proposal`
  receives both parents' provenance and returns the re-anchored merged set.
  `verify_document` additionally accepts an optional `citedClaims: ProvenanceClaim[]` folded
  from a document's merged proposals, dropping claims whose section anchor no longer exists
  (falling back to full re-derivation). A draft that omits provenance is warned about but
  still published — quality is enforced by review, never by rejecting drafts.
  `dedupe_documents`/`split_document` changesets carry no per-claim provenance by design.
- **J52** — **Source descriptors come only from operator config.** A source descriptor is a
  direct line to the watcher host: a `local` `path` picks the directory the agent reads, a
  `subpath` narrows (or, unchecked, escapes) the root, a git `url` picks what is cloned, and
  an `internet` `allowedHosts` list picks what the fetch tool may reach. So:
  1. **At the API boundary**, `POST /api/jobs` (`submitJob`,
     `apps/api/src/features/jobs/service.ts`) MUST reject — `400 unconfigured_job_source`,
     nothing enqueued — any input whose `sources` contains a descriptor that is not exactly
     what the API itself projects from the configured sources (same id, kind, name, url,
     path, subpath and allowlist; `unconfiguredSourceDescriptorIds`,
     `apps/api/src/platform/source-descriptors.ts`). Every type whose input carries a
     top-level `sources` array is checked (`jobInputSourcesSchema`, `@magpie/jobs`). Internal
     enqueues build descriptors from config with `projectSourceDescriptors` and are
     unaffected. Nothing in the repo (console, MCP, scripts) calls `POST /api/jobs`; it is an
     operator surface.
  2. **In the watcher**, as defence in depth, a descriptor's `subpath` MUST resolve inside
     its source root (`prepareSourceWorkspaces`, `apps/watcher/src/source-workspace.ts`): an
     absolute subpath, a `..` escape, or a symlink whose real path leaves the root is
     rejected, degrading that source to an "unavailable" note (and failing the job when no
     filesystem source resolves, as for any resolution failure).

## Source conflicts (the sources disagreeing with each other)

- **J44a** — `verify_document` reports TWO distinct failures. A claim the sources agree is
  wrong goes in `claims` and routes to `correct_document` as before. A fact the sources
  disagree with **each other** about — within one source or across several — goes in
  `conflicts` and routes to the conflict register, never to a correction: correcting it
  would pick a winner between two sources, an authority Magpie does not have. `verdict`
  stays `healthy | unprovable` because it describes the DOCUMENT's health; a document whose
  only finding is a conflict is `healthy` with a non-empty `conflicts`.
- **J44b** — Each conflict carries `topic`, `summary`, the section `anchor`, the `claim`, and
  **at least two `positions`**, each naming a source id, a repo-relative path the agent
  actually opened, and what that location states. One position is an unprovable claim, not a
  conflict, and the schema rejects it.
- **J44c** — `verify_document` accepts `knownConflicts` (the document's open register
  entries) and must return each as still-conflicted or in `resolvedConflicts` with the
  statement the sources now agree on. Resolution requires that POSITIVE signal: the prompt
  runs under `CONSERVATIVE_CONTRACT`, so silence is the agent's default, and auto-resolving
  on absence would close live conflicts. See `docs/source-conflicts.md`.

## Source map (agent navigation hints)

- **J45** — The source map is a per-source store of topic-indexed navigation hints
  maintained by the agents themselves, unique on `(source_id, topic)`, strictly **internal
  metadata** that never enters answer retrieval, user-facing output, or the indexed KB.
- **J46** — **Read path.** At workspace preparation for any source-grounded job the watcher
  fetches `GET /api/source-map?sourceIds=…` (scope `manage:jobs`, and `ops` on `*` for a
  human caller on Entra — authorization.md AZ27; comma-separated ids; the
  ≤100 most-recently-updated entries per source, capped 100 reads per source per request; 400
  on missing/malformed `sourceIds`) and renders the hints to the prompt as **unverified**,
  framed as updatable. The fetch is best-effort — rendered only for sources that respond, and
  the job never fails on a timeout/partial result.
- **J47** — **Write path.** The six source-grounded job types accept an optional `mapUpdates`
  output field (`{sourceId, topic (≤120), paths (≤8, each ≤260), description (≤240),
  observedSha?}`). The completion dispatcher applies them best-effort: upsert by
  `(source_id, topic)`, capped 20 per job (excess dropped with a warning), per-source cap 200
  with oldest-updated eviction; malformed updates are dropped with a structured warning and
  never fail the job.
- **J48** — `observed_sha` is always the checkout HEAD stamped by the watcher during
  workspace preparation, **never** trusted from the model (agent-supplied values are
  overwritten; null for non-git sources). The generative fallback path stamps against an
  **empty** workspace set, which strips `observedSha` from every update, so a job that never
  observed a checkout cannot smuggle one. Each entry also carries a `consensusCount`
  (credibility): on upsert, Jaccard overlap of paths > 0.5 increments (capped 5), ≤ 0.5 (or
  first-seen) resets to 1; computed atomically under a row lock.

## Key constants

| Constant | Default | Where |
| --- | --- | --- |
| `MAGPIE_AGENTIC_TIMEOUT_MS` | 600 000 ms (10 min) | `apps/watcher/src/runners/index.ts` |
| `AGENT_API_TIMEOUT_MS` / `AGENT_CLI_TIMEOUT_MS` | 120 000 ms | `apps/watcher/src/runners/index.ts` |
| `AGENT_API_MAX_RETRIES` (J81) | 2 (backoff 1 s base, 30 s cap) | `apps/watcher/src/runners/index.ts`, `packages/retrieval/src/http.ts` |
| `*_CLI_PROMPT_MODE` (J80) | `stdin` | `apps/watcher/src/runners/index.ts` |
| `AGENT_CLI_MAX_OUTPUT_BYTES` (J85) | 8 MiB | `apps/watcher/src/runners/cli.ts` |
| request-path embedding timeout / breaker (J86) | 5 000 ms; opens after 3 failures for 30 s | `packages/retrieval/src/query-embedding.ts` |
| `grep` caps (J87) | 5 000 files, 1 MiB/file, 64 MiB total, 50 matches | `apps/watcher/src/source-tools.ts` |
| default heartbeat interval | 30 000 ms (a quarter of the 120 s policy) | `apps/watcher/src/worker-loop.ts` |
| heartbeat request timeout | 10 000 ms | `apps/watcher/src/http-client.ts` (`HEARTBEAT_TIMEOUT_MS`) |
| queue `heartbeatSeconds` | 120 | `packages/jobs/src/catalog.ts` (`BASE_POLICY`) |
| complete/fail retry | 1 s → 60 s backoff, 8 min budget | `apps/watcher/src/http-client.ts` (`SETTLE_RETRY_POLICY`) |
| terminal-failure sweep | ~60 s (jittered), 50 per pass, 10 min claim lease | `apps/api/src/features/jobs/failure-sweep.ts`, `apps/api/src/jobs/pg-boss-broker.ts` |
| scheduled-tick retention | one cron interval (60 s – 14 d) | `apps/api/src/jobs/pg-boss-broker.ts` (`scheduledTickRetentionSeconds`) |
| shutdown runner grace / release timeout (J53) | 5 000 ms / 5 000 ms | `apps/watcher/src/worker-loop.ts` |
| `WATCHER_SHUTDOWN_TIMEOUT_MS` (J54) | 20 000 ms | `apps/watcher/src/config.ts` |
| interactive vs maintenance `retryLimit` | 3 vs 2 | `packages/jobs/src/catalog.ts` (`policy`) |
| `AI_ADMISSION_LOCK_KEY` | fixed advisory key | `apps/api/src/jobs/pg-boss-broker.ts` |

## Code map

| Concern | Code |
| --- | --- |
| Job contract (types, catalog, I/O schemas) | `packages/jobs/src/{types,catalog,schemas}.ts` |
| Output validation + undeclared-field policy, `buildJobOutput`, declared-path introspection | `packages/jobs/src/output-validation.ts` |
| pg-boss broker (enqueue, claim, complete/fail, dead-letter, admission, SQL list/lookup/guard reads) | `apps/api/src/jobs/{broker,pg-boss-broker}.ts`, fake: `apps/api/src/jobs/fake-broker.ts` |
| Schedule reconciliation | `apps/api/src/jobs/schedule-reconciler.ts` |
| Jobs feature (routes, persist-first complete, replay, repair, `parseCompletedJobOutput`, allowlist J67) | `apps/api/src/features/jobs/{routes,service,schema}.ts` |
| Attempt fence, salvage, settlement ledger, tick retention (J60–J66) | `apps/api/src/jobs/{broker,pg-boss-broker,fake-broker}.ts`, `apps/api/src/features/jobs/{service,failure-sweep}.ts` (sweep started/stopped in `apps/api/src/main.ts`), migration `packages/db/migrations/0075_job_failure_settlements.sql` |
| Orchestrator continuations (J22a) | state: `apps/api/src/stores/{orchestration-followup-store,postgres-orchestration-followup-store}.ts`; lock: `apps/api/src/scheduling/run-lock.ts`; resumed from `completeJob` into `features/proposals/service.ts`, `scheduling/gap-reconciler.ts`, `features/patrol/service.ts` |
| AI capacity gate (interactive reserve) | `apps/api/src/platform/ai-capacity.ts` (see [rate-limiting.md](./rate-limiting.md)) |
| Cost pricing (read-time) | `apps/api/src/platform/ai-pricing.ts` |
| Worker loop (claim/execute/heartbeat/usage) | `apps/watcher/src/worker-loop.ts`, `apps/watcher/src/usage.ts` |
| Shutdown release + liveness (J53–J55) | loop: `apps/watcher/src/worker-loop.ts`; signals: `apps/watcher/src/shutdown-signals.ts`, `apps/watcher/src/main.ts`; health: `apps/watcher/src/health-server.ts`; release: `apps/api/src/jobs/pg-boss-broker.ts` (`release`), `apps/api/src/features/jobs/{routes,service}.ts`; containers: `Dockerfile`, `docker-compose*.yml` |
| Runner factory + capability gates | `apps/watcher/src/runners/index.ts`, `apps/watcher/src/capabilities.ts` |
| Chat / CLI runners + isolation | `apps/watcher/src/runners/{chat,cli}.ts` |
| CLI process-tree kill + output bounds (J85) | `apps/watcher/src/runners/cli-process.ts` |
| Provider HTTP errors, retry, truncation (J81–J83) | `packages/retrieval/src/{http,chat-providers,embeddings}.ts` |
| Request-path embedding breaker (J86) | `packages/retrieval/src/query-embedding.ts`, `apps/api/src/platform/providers.ts`, `apps/api/src/context.ts` |
| Generative loop, repair reshape | `apps/watcher/src/runners/{generative,repair}.ts`, `apps/watcher/src/job-prompts.ts` |
| Source-grounded agent + workspaces + fetch | `apps/watcher/src/runners/source-agent.ts`, `apps/watcher/src/{source-workspace,source-tools,fetch-url}.ts` |
| Maintenance / publication / refresh runners | `apps/watcher/src/runners/{maintenance,publication,refresh-flow-snapshot}.ts` |
| Watcher HTTP client (fenced lifecycle calls, complete/fail retry) | `apps/watcher/src/http-client.ts` |
| Source-map store + route | `apps/api/src/features/source-map/routes.ts`, `apps/api/src/stores/{source-map-store,postgres-source-map-store,source-map-consensus}.ts` |

## Tests (behavioural contract)

`packages/jobs/src/{catalog,schemas,output-validation}.test.ts`,
`apps/api/src/jobs/{fake-broker,pg-boss-broker,pg-boss-broker.integration,pg-boss-broker.release.integration,schedule-reconciler}.test.ts`,
`apps/api/src/features/jobs/{routes,service,fold-dispatch,lifecycle,release}.test.ts` (J53, J60–J65, J67),
`apps/api/src/jobs/pg-boss-broker.integration.test.ts` "fences, salvages and settles lost
work" (J60–J64, J66 against real pg-boss),
`apps/watcher/src/{worker-loop,capabilities,config,http-client,http-client.release,shutdown-signals,usage,job-prompts,output-contract,source-tools,source-workspace,fetch-url,health-server}.test.ts`,
`apps/watcher/src/runners/{chat,cli,cli-process,generative,maintenance,publication,publication-comment,publication-crosslink,refresh-flow-snapshot,repair,source-agent}.test.ts`,
`packages/retrieval/src/{http,query-embedding}.test.ts` (J81–J83, J86),
`apps/api/src/features/source-map/routes.test.ts`,
`apps/api/src/stores/{source-map-store,postgres-source-map-store,orchestration-followup-store}.test.ts`,
`apps/api/src/scheduling/run-lock.test.ts`.

## Provenance (design history)

Consolidates, and supersedes as a behavioural description:
`docs/superpowers/specs/2026-06-19-queue-only-pg-boss-design.md` (the queue-only pg-boss
model — the API stops running AI inline and watchers claim by capability),
`2026-06-22-jobs-knowledge-layout-design.md` and `2026-06-22-jobs-separate-panels-design.md`
(the Jobs console surface),
`2026-06-23-watcher-git-readiness-and-checkout-design.md` and
`2026-07-01-watcher-startup-config-validation-design.md` (capability readiness gates and
watcher startup validation),
`2026-07-03-local-git-publish-and-watcher-coverage-banner-design.md` (the `local-git`
publish capability, `publish_proposal` fan-out, and coverage banner),
`2026-07-06-source-agentic-grounding-design.md` (source-grounded workspaces, the tool loop,
`mapUpdates`, and `#242` internet fetching),
`2026-07-15-ai-cost-chart-redesign-design.md` (`#241` usage/identity envelope and read-time
pricing), `2026-11-27-non-blocking-orchestrators-design.md` (J22a — orchestrators enqueue
and continue from the follow-up's completion; removes the bounded wait and with it the
two-watcher requirement). The completion re-billing fix (`#161`/`#184`/`#241`), the interactive claim lane
(`#240`), and the informed-repair contract (`#288d`) are as-built in code (J18–J32) ahead of
a dedicated design record; the earlier "repair reprompt is out of scope" note is superseded
(see the J32 drift marker).
