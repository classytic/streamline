# @classytic/streamline

[![Sponsor](https://img.shields.io/github/sponsors/classytic?style=flat-square&label=Sponsor&logo=GitHub&color=EA4AAA)](https://github.com/sponsors/classytic)

> MongoDB-native durable workflow engine. Sleep / wait / retry / parallel / human-in-the-loop / event triggers / idempotency / concurrency / crash recovery — zero infrastructure beyond MongoDB.

```
draft → running → waiting ↔ running → done
                     ↓         ↓
                  failed   cancelled
```

## Install

```bash
npm install @classytic/streamline @classytic/mongokit @classytic/primitives @classytic/repo-core mongoose
```

Peer deps: `@classytic/mongokit >=3.14`, `@classytic/primitives >=0.6`, `@classytic/repo-core >=0.5`, `mongoose >=9.4.1`. Optional: `@opentelemetry/api >=1.0`. (mongokit ≥3.14 ships `Repository.claim()` + `MongoOperatorUpdate` — both load-bearing in streamline ≥2.4.)

## Design philosophy — what streamline is *not*

Streamline is a **state-machine durable workflow engine**, not a deterministic-replay one. Each step's input/output is checkpointed to MongoDB; on crash or restart the scheduler resumes from the last completed step. The orchestrator code is **not** re-executed from an event log to reconstruct state (the model used by Inngest, Temporal, and Vercel Workflow SDK).

What you get from this choice:

- **No compiler magic.** Plain `async` functions. No SWC plugins, no sandboxed VM, no `"use workflow"` pragmas, no two-bundle splits.
- **No determinism constraints.** `Date.now()`, `Math.random()`, `crypto.randomUUID()`, closures over mutable state — all fine inside step handlers. Replay engines forbid these or require `step.run` wrappers around them.
- **Smaller mental model.** A run is a Mongo document; steps are entries in `run.steps[]`. You can read it, query it, index it, dump it.
- **Zero new infrastructure.** Reuses your existing Mongo connection. No Redis, no Postgres, no separate server process.

What you give up:

- **No free time-travel debugging from an event log** (the run document is the audit trail; `stepLogs` is the per-step log).
- **Long-running orchestrators with branchy logic** are less memory-efficient than a replay engine — streamline keeps step outputs in the run doc rather than re-deriving them.
- **Cross-step transactional rollback** isn't free — you write compensation steps yourself.

If your workload is "background jobs and multi-step workflows on a Mongo-backed app," this is the right trade. If you need deterministic replay across language boundaries or month-long orchestrators, reach for Temporal/Inngest.

## Guarantees (Mongo-native)

streamline needs **only MongoDB**. Redis / Kafka / BullMQ are *optional* — for
cross-process event wake and external fan-out — **never required** for
correctness or durability.

| Property | Guarantee |
|---|---|
| **Durable** | Run + step state is persisted to MongoDB with `{ w: 'majority', j: true }` before each transition is acknowledged. A crash/restart loses nothing committed; the scheduler resumes from the exact failed/incomplete step. |
| **At-least-once step execution** | A step runs **at least once**. Crash recovery, retries, and stale-run reclaim can re-run a step whose side effects partially applied. The engine guarantees a step is *claimed* by exactly one worker at a time (atomic CAS) — not that its external side effects happen exactly once. |
| **Idempotent handlers required** | Because execution is at-least-once, **step + `onCompensate` handlers must be idempotent** for any external side effect (charge, email, API write). Pass `ctx.idempotencyKey(scope?)` (stable across retries/recovery) as the provider's idempotency key. The engine gives effectively-once *for same-cluster Mongo writes* via atomic claims; external exactly-once is your handler + the key. |
| **Exactly-once start (dedup)** | `start({ idempotencyKey })` yields at most one **active** run per key (partial-unique index). Reusable once the prior run settles (incl. `compensated`/`compensation_failed`). |
| **Multiple workers** | Safe. Every scheduler pickup is `workflowId`-scoped + a routing guard, and every transition is an atomic compare-and-set, so two workers never double-drive a run or double-resume a step. Recovery is scheduler-**push** (a polling worker re-drives stale runs) — there is no explicit worker-lease protocol or pulled task queue. |
| **Ordering** | Steps within a run run in order (`goto` / parallel-join are explicit exceptions). No global cross-run ordering guarantee. |
| **Strict concurrency** | `concurrency: { limit, strict: true }` is a hard cap (atomic counter); plain `limit` is best-effort. Counters are global per `(workflowId, key)` — put the tenant in `key` for per-tenant caps; repair drift with `concurrencyCounterRepo.reconcile(workflowId, key?)`. |

**Optional external infrastructure (and what each is *for*, not *required* for):**
- **Redis / Kafka (signal store)** — only for `ctx.waitFor(event)` wake *across processes*. Same-process events need zero extra infra. Plug in via the `SignalStore` interface.
- **BullMQ / external job queues** — not used and not needed; the scheduler + MongoDB *are* the durable queue.
- **Monitoring / dashboards / DLQ UI** — consume the event bus (`step:*` / `workflow:*`) + OpenTelemetry hooks into your own stack.

See [`docs/DISTRIBUTED-READINESS.md`](docs/DISTRIBUTED-READINESS.md) for operating at scale (timer opt-out, payload-size limits, per-tenant concurrency keys, BYO signal store).

## Quick start

```typescript
import mongoose from 'mongoose';
import { createWorkflow } from '@classytic/streamline';

await mongoose.connect('mongodb://localhost/myapp'); // reuse your existing connection

const scraper = createWorkflow('web-scraper', {
  steps: {
    fetch: async (ctx) => ({ html: await fetch(ctx.context.url).then(r => r.text()) }),
    parse: async (ctx) => ({ data: parseHTML(ctx.getOutput('fetch').html) }),
    save:  async (ctx) => ({ saved: await db.save(ctx.getOutput('parse').data) }),
  },
  context: (input: { url: string }) => ({ url: input.url }),
  version: '1.0.0',
});

const run = await scraper.start({ url: 'https://example.com' });
// Auto-executes. Use `await scraper.waitFor(run._id)` to block until done.
```

### Typed step outputs (v2.6)

Declare an outputs interface once and every handler gets typed, typo-checked
access to sibling step outputs via `ctx.outputs` — no `getOutput<T>()` casts:

```typescript
interface Outputs {
  fetch: { html: string };
  parse: { data: Item[] };
  save:  { saved: boolean };
}

const scraper = createWorkflow<{ url: string }, { url: string }, Outputs>('web-scraper', {
  steps: {
    fetch: async (ctx) => ({ html: await fetch(ctx.context.url).then(r => r.text()) }),
    parse: async (ctx) => ({ data: parseHTML(ctx.outputs.fetch?.html ?? '') }), // ← typed
    save:  async (ctx) => ({ saved: await db.save(ctx.outputs.parse?.data) }),
  },
  context: (input) => ({ url: input.url }),
});
```

Declared steps are checked both ways (missing/extra step = compile error,
wrong return shape = compile error). Skip the third generic and everything
behaves exactly as before — `ctx.outputs.x` is `unknown`, `getOutput`
remains for dynamic step IDs.

## Step features

### Retries, timeouts, conditions

```typescript
createWorkflow('ci', {
  steps: {
    clone: async (ctx) => ({ repo: 'cloned' }),                 // plain handler
    build: {
      handler: async (ctx) => ({ artifact: 'build.tar.gz' }),
      timeout: 120_000,
      retries: 5,
      retryDelay: 1_000,
      retryBackoff: 'exponential',                               // or 'linear' | multiplier number
    },
    deploy: {
      handler: async (ctx) => ({ deployed: true }),
      skipIf: (ctx) => !ctx.shouldDeploy,                        // typed as your TContext
    },
  },
  context: (input: { deploy: boolean }) => ({ shouldDeploy: input.deploy }),
  defaults: { retries: 3, timeout: 30_000 },
});
```

### Human-in-the-loop

```typescript
steps: {
  wait: async (ctx) => { await ctx.wait('Please approve', { request: ctx.context.data }); },
  run:  async (ctx) => { const approval = ctx.getOutput('wait'); /* ... */ },
}
// later: await workflow.resume(runId, { approved: true, by: 'admin' });
```

### Sleep (durable timer)

```typescript
await ctx.sleep(3_600_000); // survives process restart; scheduler re-picks it up
```

### Wait for event

```typescript
const data = await ctx.waitFor('user-action');
// Durable: workflow.signal(runId, 'user-action', data) — never lost to timing.
// Delivered now if the run waits, else queued until the next waitFor (even
// across restarts). Exactly one waitFor consumes each signal.
//
// Fire-and-forget (reaches only a live listener at that instant):
// globalEventBus.emit('user-action', { runId, data }), container.eventBus.emit(...),
// or a cross-process signal store.
```

`waitFor` **completes the step** with the payload — the handler never runs past
it, and the payload becomes the step's output. To await a signal **mid-step and
keep going** (inside `ctx.loop`, or before more work in the same step), use
`ctx.receive`:

```typescript
agent: async (ctx) =>
  ctx.loop({ messages: [seed] }, async (state, i) => {
    const reply = await ctx.dedupe(`llm:${i}`, () => llm.chat(state.messages));
    const decision = await ctx.receive<{ approve: boolean }>(`approval:${i}`);
    return { state: { messages: [...state.messages, reply] }, done: decision.approve };
  }),
// later, from anywhere: await workflow.signal(runId, 'approval:0', { approve: false });
```

| | `ctx.waitFor(name)` | `ctx.receive(name)` |
|---|---|---|
| On delivery | step **done**, output = payload | the **same step continues**, `receive` returns the payload |
| Inside `ctx.loop` | ends the loop's step | works — completed iterations never re-run |
| Signal already queued | consumed on the next `waitFor` | returned immediately, no suspension |

How `receive` stays durable: a queued signal is consumed by one owned, atomic
write that pulls it from the inbox **and** caches it on the step, so a crash or
retry afterwards gets the cached payload without waiting again. With nothing
queued the step suspends; delivery (`signal()`, a bus event, the scheduler's
signal sweep, `resume(runId, payload)`) re-runs the step with its checkpoint
and dedupe cache intact, and `receive` then takes the signal. Two consequences:

- Code **before** the `receive` runs again on delivery — keep it idempotent, or
  put it behind `ctx.loop` / `ctx.dedupe` as above.
- Each name is a **one-shot slot per step** (a second `receive('x')` returns the
  first payload) — use unique names: `approval:${id}`, `msg:${iteration}`.

### Parallel / scatter

```typescript
import { executeParallel } from '@classytic/streamline';

await executeParallel([
  () => fetch('https://api1'),
  () => fetch('https://api2'),
], { mode: 'all' }); // 'all' | 'race' | 'any' | 'allSettled'

// Checkpointed scatter — resumes from where it crashed:
await ctx.scatter({ a: () => fetchA(), b: () => fetchB() }, { concurrency: 4 });
```

### Durable loop (agent loop)

`ctx.loop` runs a body until it reports done, durably checkpointing state
after **every** iteration (each checkpoint also heartbeats, so long loops
never trip the stale detector). Crash/retry recovery resumes from the last
committed iteration — completed iterations never re-run.

```typescript
steps: {
  agent: async (ctx) => {
    const final = await ctx.loop(
      { messages: [seedPrompt] },                       // durable state
      async (state, i) => {
        const reply = await llm.chat(state.messages, {
          idempotencyKey: ctx.idempotencyKey(`iter:${i}`), // effectively-once per iteration
        });
        return {
          state: { messages: [...state.messages, reply] },
          done: reply.stopReason === 'end_turn',
        };
      },
      { maxIterations: 50 },  // hard cap — exceeding it fails NON-retriably
    );
    return { answer: final.messages.at(-1) };
  },
}
```

Each iteration is at-least-once (an interrupted iteration re-runs from its
start) — pass `ctx.idempotencyKey('iter:N')` to external side effects.
`ctx.loop` owns the step's checkpoint slot; don't mix it with
`ctx.checkpoint()` / `ctx.scatter()` in the same step.

### Goto & rewind

```typescript
await ctx.goto('retry-step');                    // jump inside a step handler
await workflow.rewindTo(runId, 'some-earlier');  // external rewind
```

### Long-running steps

Heartbeats fire automatically every `scheduler.heartbeatInterval` (30 s by default; see [Crash detection timing](#crash-detection-timing)). Use `ctx.heartbeat()` inside tight loops to push a beat between batches. After `TIMING.HEARTBEAT_FAILURE_ABORT_THRESHOLD` (default 5) consecutive heartbeat-write failures, the executor aborts the step so the stale-detector can't cause a double execution.

### Crash detection timing

A worker that dies mid-step stops heartbeating; another worker's scheduler reclaims the run once its last heartbeat is older than `staleThreshold`, and re-executes the unfinished step. Four knobs, set per workflow under `scheduler`:

| option | default | what it does |
|---|---|---|
| `heartbeatInterval` | 30 000 ms | how often a running step (and a compensation walk) writes `lastHeartbeat` |
| `staleThreshold` | 300 000 ms | a running run whose last heartbeat is older than this is reclaimed |
| `staleCheckInterval` | 300 000 ms | the first idle discovery tick: how soon an idle scheduler looks for stale runs and runs other processes wrote |
| `maxIdleInterval` | max(`staleCheckInterval`, 60 000) ms | the ceiling the idle tick doubles up to while nothing is found |

Worst-case time from a crash to recovery: `staleThreshold + maxIdleInterval` (10 min with the defaults). While the scheduler is polling, its poll interval (at most `maxPollInterval`) takes the place of the idle tick.

`createWorkflow` refuses, with a `RecoveryTimingError` (`code: 'workflow.config.invalid_recovery_timing'`), a `staleThreshold` under 2 x `heartbeatInterval` (a live run would be reclaimed between two beats) and any non-positive interval. To detect crashes in about 15 s:

```typescript
createWorkflow('provision', {
  scheduler: { heartbeatInterval: 5_000, staleThreshold: 10_000, staleCheckInterval: 5_000 },
  steps: { /* ... */ },
});
```

A shorter heartbeat costs one write per running step per interval; a shorter idle tick costs one query per process per tick.

### Idle database traffic

Every worker engine in a process that shares a repository and a scheduler config shares ONE scheduler. Its reads are scoped `workflowId: { $in: [...] }` to the attached workflows, and each run is dispatched only to its own workflow's engine (version-pinned when several engines share an id). A producer (`role: 'producer'`) never attaches.

While idle, the scheduler makes one read per discovery tick (`findDueWork`: one query over every kind of due work), however many workflows it serves. The tick starts at `staleCheckInterval`, doubles while nothing is found, stops at `maxIdleInterval`, and resets when work appears. A wait with no deadline (no `resumeAt`, `expiresAt` or reconcile time) is not due work and keeps nothing polling. While busy, each poll reads `findDueWork` first and runs its recovery and admission reads only when it found something; polling stops after `idleTimeout` of empty polls.

How soon new work is picked up:

| written by | picked up |
|---|---|
| this process (a worker `start`, or an in-process producer) | at once |
| another process, on a shared `eventTransport` (Redis, Kafka) | at once: its `streamline:workflow.started` wakes the scheduler |
| another process, no shared transport | within `maxIdleInterval` of becoming due |

A draft queued by `concurrency` whose slot is full is held back the same way: a failed promotion leaves that workflow's drafts out of the reads, and the re-check backs off from `staleCheckInterval` to `maxIdleInterval`. A slot released in this process (a run of the key ending or cancelled here) re-checks at once; a slot released by another process is seen within `maxIdleInterval`.

A fast pickup while busy with a cheap idle ceiling:

```typescript
const scheduler = {
  staleCheckInterval: 2_000, basePollInterval: 2_000, minPollInterval: 2_000, maxPollInterval: 2_000,
  maxIdleInterval: 60_000, // idle: at most one read a minute for the whole process
};
```

`createWorkflow` and `configure` throw `SchedulerConfigError` (`code: 'workflow.config.invalid_scheduler'`, 400) for a non-positive interval or count, `minPollInterval > basePollInterval`, `basePollInterval > maxPollInterval` (pairs checked when you set both), and a `maxIdleInterval` below `staleCheckInterval`.

`engine.getSchedulerStats()` reports the shared scheduler: `reads` by loop (`discovery`, `poll`, `recovery`), `queriesPerMinute`, `discoveryInterval` and `workflowIds`. The same figures are emitted as `scheduler:reads` every `telemetryInterval` (60 s; `0` turns it off).

### Step middleware (observability seam)

Cross-cutting hooks around every step — metrics, tracing, token metering,
structured logging — without wrapping handlers. **Observability-only**: a
hook that throws is logged and swallowed; middleware can never veto, fail,
or suspend a step.

```typescript
createWorkflow('agent', {
  steps: { /* ... */ },
  middleware: [
    {
      name: 'token-meter',
      beforeStep: ({ runId, stepId }) => tracer.startSpan(stepId),
      afterStep: ({ stepId, output, durationMs }) => {
        metrics.timing(stepId, durationMs);
        const usage = (output as { usage?: { totalTokens?: number } })?.usage;
        if (usage?.totalTokens) meter.record(stepId, usage.totalTokens);
      },
      onStepError: ({ stepId, error }) => alerting.report(stepId, error),
      onWait: ({ stepId, waitType }) => metrics.inc(`wait.${waitType}`),
    },
  ],
});
```

### Streaming progress (`ctx.stream`)

Non-durable, at-most-once frames for live UIs — LLM tokens, percent-complete.
Emitted as `step:stream` on the container bus (+ cross-process signal store);
never persisted, never load-bearing. Arc's SSE endpoint delivers them to
browsers out of the box.

```typescript
steps: {
  generate: async (ctx) => {
    for await (const token of llm.stream(prompt)) {
      ctx.stream({ token }); // { runId, stepId, seq, frame } on 'step:stream'
    }
    return { text: full };
  },
}
```

### Payload limits (16MB doc safety)

Outputs, checkpoints, context and history live inline on the run document
(Mongo caps documents at 16MB BSON). Outputs/checkpoints over 1MB log a
warning naming the run + step. Opt into a hard cap to fail loudly instead of
dying later at the BSON limit:

```typescript
createWorkflow('render', {
  steps: { /* ... */ },
  maxPayloadBytes: 2_000_000, // over this → step fails NON-retriably
});
// For large artifacts store a reference (S3 key, file path, doc id), not the payload.
```

### Non-retriable failures

```typescript
import { NonRetriableError } from '@classytic/streamline';
if (!valid(ctx.input)) throw new NonRetriableError('Bad input — no retry');
```

## Distributed primitives

### Idempotent start

```typescript
// Only one active run per key. Reusable after completion/failure.
await workflow.start(input, { idempotencyKey: `order:${id}` });
```

### Concurrency limit

```typescript
createWorkflow('charge', {
  steps: { /* ... */ },
  concurrency: { limit: 5, key: (input) => input.userId },
  // Excess queued as draft; auto-promoted when a slot frees (no scheduler wait).
});
```

### Throttle (best-effort start-rate smoothing — *not* a strict rate limiter)

```typescript
createWorkflow('send-receipt', {
  steps: { /* ... */ },
  concurrency: {
    key: (input) => input.userId,
    throttle: { limit: 10, windowMs: 60_000 }, // smooth starts toward 10/user/min
  },
});
// First `limit` starts in any rolling window fire immediately. Excess starts
// queue as scheduled drafts and are spread by `windowMs / limit` (1 every 6 s
// in this example) so a burst of 100 doesn't all land on a single future slot.
// The scheduler picks them up — no dropped calls.
```

**Honest contract.** This is best-effort smoothing, not a distributed strict rate limiter:

- **Sequential safety:** ✅ Within one process, sequential `start()` calls produce strictly-staggered queued slots — `tail.executionTime + windowMs / limit`. Bursts smooth correctly.
- **Parallel races:** ⚠️ Two concurrent `start()` calls can read the same tail before either persists, so they reserve the same future slot. Burst correctness is bounded by parallelism, not by `limit`.
- **What you get:** "starts will be smoothed *toward* `limit / windowMs` under typical load."
- **What you don't get:** "at most `limit` starts will *ever* fire in any `windowMs` window."

If you need a strict distributed rate limit (payment captures, partner API quotas), wrap `start()` in your own atomic counter / Redis token-bucket / semaphore — streamline's throttle is for "don't overload the embedding API," not "exactly N or fail."

### Debounce (collapse rapid bursts)

```typescript
createWorkflow('rebuild-search-index', {
  steps: { /* ... */ },
  concurrency: {
    key: (input) => input.tenantId,
    debounce: { windowMs: 30_000 }, // fire once 30s after the last start call
  },
});
// Trailing-edge: each start atomically pushes the timer forward and overwrites
// `input` / `context` with the latest values. Lodash semantics. The single run
// that eventually fires sees the most recent input. Use a global key
// (`key: () => 'global'`) for workflow-wide debounce.
```

`throttle` and `debounce` are mutually exclusive — debounce already collapses bursts to one fire per quiet window. Both require `key`. `key: () => 'global'` gives you a workflow-wide bucket.

### Event triggers & auto-cancel

```typescript
createWorkflow('onboard', {
  steps: { /* ... */ },
  trigger:  { event: 'user.created' },         // auto-start
  cancelOn: [{ event: 'user.cancelled' }],     // auto-cancel
});
```

### Priority

```typescript
await workflow.start(input, { priority: 10 }); // higher = picked up first
```

### Child workflows

```typescript
await ctx.startChildWorkflow('billing', { orderId });
// Parent waits for child. Child's output becomes the step's output.
```

## Race semantics — what's closed, what isn't

Distributed primitives have specific guarantees. Honest summary:

| Primitive | Guarantee | Mechanism |
|---|---|---|
| `idempotencyKey` | **Race-safe.** Concurrent starts with the same key produce exactly one active run. | Partial unique index on `idempotencyKey` (filtered to non-terminal statuses) + E11000 catch in `repository.create()`. The losing insert returns the winning run instead of throwing. |
| Scheduler claim (waiting → running, draft → running) | **Race-safe.** A given run is claimed by exactly one worker. | Atomic `findOneAndUpdate` with status guard in the filter. Plugin hooks fire on the claim. |
| `concurrency.limit` | **Best-effort, advisory.** Steady-state correct; under bursts of concurrent starts/promotions the limit can briefly oversubscribe. | Count-then-create (and count-then-promote on slot release). Not wrapped in a transaction or counter doc. |
| `concurrency.throttle` | **Best-effort smoothing, not a strict distributed rate limiter.** Sequential bursts get strictly-staggered slots (`tail + windowMs/limit`). Parallel concurrent starts can reserve the same slot — bounded by parallelism, not by `limit`. Use an external token-bucket / counter for strict guarantees. |
| `concurrency.debounce` | **Race-safe for the bump path.** Each start is a single atomic `findOneAndUpdate` against `(workflowId, concurrencyKey)`; the timer push is serialized by Mongo. The fall-through "no draft existed yet → create one" can race two creates if the first start in a quiet window arrives twice within the same millisecond — bounded to two drafts max, both at the same `executionTime`. |

If your workload is concurrency-sensitive in the strict sense — payment captures, ticket reservations, license-seat allocation — use `concurrency: { limit, strict: true }` (atomic counter; repair drift with `concurrencyCounterRepo.reconcile(workflowId, key?)`), or wrap the start call in your own gate (Redis lock, partial-unique resource index per [PACKAGE_RULES §32](https://github.com/classytic/specs)). The best-effort `concurrency.limit` is fine for "don't overload the embedding API" but not for "exactly N seats."

> **Running at scale / multi-worker / multi-tenant?** Read
> [`docs/DISTRIBUTED-READINESS.md`](docs/DISTRIBUTED-READINESS.md) — it covers
> per-workflow scheduler scoping (v2.4), strict vs best-effort concurrency,
> tenant-scoped concurrency keys, the `scheduler.inMemoryTimers` opt-out, inline
> payload size limits, and bring-your-own signal-store/monitoring. streamline is
> durable and multi-worker-capable, but **not** Temporal-grade distributed by
> default — that doc states each boundary plainly.

## Multi-tenant

```typescript
import { createContainer, createWorkflow } from '@classytic/streamline';

const container = createContainer({
  repository: { multiTenant: { tenantField: 'context.tenantId', strict: true } },
});

const wf = createWorkflow('my-flow', { steps: { /* ... */ }, container });
// Every read/write/updateMany/deleteMany is tenant-scoped automatically.
// `bypassTenant: true` for admin ops; `staticTenantId` for single-tenant deployments.
```

Works with the MongoKit plugin surface (cache, audit, observability, field-filter, etc.). Every read and write — including atomic claims like the scheduler's `findOneAndUpdate` race — routes through inherited `Repository<TDoc>` methods, so plugin hooks fire on engine writes, not just user writes. Tenant scope applies to `updateMany` / `deleteMany` and to the atomic-claim path; `bypassTenant: true` is the explicit opt-out for `_id`-scoped admin operations.

## Indexing

```typescript
import { WorkflowRunModel } from '@classytic/streamline';

await WorkflowRunModel.collection.createIndexes([
  { key: { 'context.tenantId': 1, status: 1 } },
  { key: { 'context.url': 1, workflowId: 1 } },
  // TTL: auto-delete finished runs after 30 days
  { key: { updatedAt: 1 }, expireAfterSeconds: 30 * 86400,
    partialFilterExpression: { status: { $in: ['done', 'failed', 'cancelled'] } } },
]);
```

## Retention — TTL, tenant compounds, stale sweeper

`createContainer({ retention })` consolidates the three operational knobs
hosts previously had to wire by hand: a TTL on terminal runs, the
tenant-prefixed compound multi-tenant deployments need, and a sweep that
terminates runs whose worker crashed.

```typescript
import { createContainer, defineStreamlineModels } from '@classytic/streamline';

// A CUSTOM tenant field must be baked into the model too — the idempotency
// unique index is COMPOUND on the tenant field, so keys are unique per-tenant.
// Build the model with the field and pass it as `repository.model`; the default
// field (`context.tenantId`) needs no model. A custom field WITHOUT a matching
// model still works for filtering/stamping but WARNS that idempotency keys
// won't be tenant-isolated — pass the model if you use idempotency keys.
const tenantField = 'context.organizationId';
const models = defineStreamlineModels({ tenantField }).bind(mongoose.connection);

const container = createContainer({
  repository: {
    multiTenant: { tenantField, strict: true },
    model: models.WorkflowRun,
  },
  retention: {
    terminalRunsTtlSeconds: 30 * 24 * 60 * 60,   // GC done/failed/cancelled after 30d
    staleHeartbeatThresholdMs: 30 * 60 * 1000,   // mark as failed after 30 min no heartbeat
    staleRunSweepIntervalMs: 60_000,             // sweep every minute
    staleRunAction: 'fail',                      // or 'cancel'
  },
});

// Deploy-time — call ONCE after mongoose connects (PACKAGE_RULES §32):
await mongoose.connect(uri);
await container.syncRetentionIndexes();          // idempotent, drop+rebuild on TTL change

// Graceful shutdown — sweeper timer is unref()'d, so this is optional:
container.dispose();
```

> **Simpler: let the container bind the model.** Instead of building the model
> yourself and passing `repository.model`, hand `createContainer` your
> `connection` — it binds streamline's whole model set (run + concurrency
> counter) on that connection with your `tenantField`, so every index and the
> strict-concurrency reconciler are connection-consistent automatically:
>
> ```ts
> const container = createContainer({
>   connection: mongoose.connection,                       // or a createConnection() handle
>   repository: { multiTenant: { tenantField: 'context.organizationId', strict: true } },
> });
> await container.syncRetentionIndexes();  // builds the org-scoped compound on that connection
> ```

> **Upgrading from ≤2.8.x — `syncRetentionIndexes()` handles the migration.**
> Earlier versions shipped a GLOBAL unique index `idempotencyKey_1`. 2.9.0
> replaces it with a per-tenant COMPOUND index. `container.syncRetentionIndexes()`
> now **drops the legacy `idempotencyKey_1` and builds the compound one for you**
> — call it once after deploying 2.9.0 (it runs even without `retention`
> configured). No manual step needed:
>
> ```ts
> await mongoose.connect(uri);
> await container.syncRetentionIndexes();   // drops idempotencyKey_1 + builds the compound
> ```
>
> If you sync indexes yourself instead, drop the legacy index explicitly before
> building the schema indexes (Mongoose's non-destructive `createIndexes()` won't
> remove it):
>
> ```js
> db.workflow_runs.dropIndex('idempotencyKey_1');   // ignore "index not found"
> // WorkflowRunModel.syncIndexes() (destructive) also drops it automatically.
> ```

| Knob                          | Default | Effect                                                                                         |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `terminalRunsTtlSeconds`      | off     | TTL index `{endedAt:1}` with `partialFilterExpression: {endedAt:{$exists:true}, status:{$in:[done,failed,cancelled]}}`. |
| `multiTenantIndexes`          | `true` when repo is multi-tenant | Builds `{<tenantField>:1, workflowId:1, createdAt:-1}` so org-scoped lists hit a covering index. |
| `staleHeartbeatThresholdMs`   | off     | Setting this auto-starts `StaleRunSweeper`. Pick well above the engine heartbeat AND any step's max execution time. |
| `staleRunSweepIntervalMs`     | 60_000  | Self-rescheduling `setTimeout` (no overlap), `unref()`'d.                                       |
| `staleRunAction`              | `'fail'`| `'fail'` ⇒ status `failed` + `error.code === 'stale_heartbeat'`; `'cancel'` ⇒ status `cancelled`. |
| `staleRunBatchSize`           | 100     | Cap per sweep cycle.                                                                           |
| `maxStaleRecoveries`          | 5       | After N recoveries, sweeper marks the run `failed` with `error.code === 'dead_lettered'` instead of recycling it. |

The sweeper terminates via the repository's atomic `markStaleAsFailed()`
CAS, so it can't race the engine's `recoverStale()` (which re-executes
from the last heartbeat). Run both with different thresholds — recover at
5 min for transient crashes, terminate at 30 min as a backstop — and the
longer threshold acts as a give-up signal so the scheduler can move on.

Both paths bump `WorkflowRun.recoveryAttempts` atomically. Once it hits
`maxStaleRecoveries`, the next sweep cycle dead-letters the run with
`error.code === 'dead_lettered'` instead of recycling it — closes the
crash-recover-crash-recover loop bug for permanently broken runs. Hosts
build their "stuck runs" dashboard off this field directly.

## In-flight version pinning

Long-running workflows survive engine deploys. Every run carries
`definitionVersion` (snapshotted from `WorkflowDefinition.version` at
create-time); on resume the engine routes execution to the version-pinned
engine via `workflowRegistry.lookupVersion(workflowId, version)`.

```typescript
// Deploy v1 — registers automatically.
const v1 = createWorkflow('billing', {
  version: '1.0.0',
  steps: { charge: chargeV1 },
});

const run = await v1.start({ orderId: '123' });   // run.definitionVersion === '1.0.0'

// Later: deploy v2 in the SAME process (rolling node).
const v2 = createWorkflow('billing', {
  version: '2.0.0',
  steps: { charge: chargeV2, refund: refundV2 },
});

await v1.engine.execute(run._id);   // routes to v1 — chargeV1 runs
await v2.start({ orderId: '456' }); // run.definitionVersion === '2.0.0'
```

When the original engine isn't registered (you stopped registering v1
because no v1 runs *should* exist), provide `migrateRun`:

```typescript
createWorkflow('billing', {
  version: '2.0.0',
  steps: { charge: chargeV2 },
  migrateRun: async (run) => {
    if (run.definitionVersion === '1.0.0' && run.currentStepId === 'oldCharge') {
      return {
        currentStepId: 'charge',
        steps: run.steps.map((s) =>
          s.stepId === 'oldCharge' ? { ...s, stepId: 'charge' } : s,
        ),
      };
    }
    return null; // fall through — engine fails the run with VERSION_MISMATCH
  },
});
```

Runs created before v2.3.3 have no `definitionVersion`; the engine falls
through to the active definition (back-compat preserved).

## Query & cleanup

```typescript
// Query directly via the Mongoose model:
await WorkflowRunModel.find({ workflowId: 'web-scraper', status: 'running' })
  .sort({ createdAt: -1 }).limit(50).lean();

// Or via the repository (v2.2 class primitives, tenant-scoped):
import { workflowRunRepository as repo } from '@classytic/streamline';
await repo.deleteMany({ status: { $in: ['done', 'failed'] },
                       updatedAt: { $lt: cutoff } });
await repo.updateMany({ status: 'waiting' }, { $set: { status: 'cancelled' } });
```

## Webhooks

```typescript
import { createHook, resumeHook } from '@classytic/streamline';

// In a step — MUST pass `hookToken` to ctx.wait so resumeHook can validate it.
// Without it, resumeHook fails closed (no token in the run = no resume).
const hook = createHook(ctx, 'awaiting-approval');
console.log(hook.path); // /hooks/<token>
await ctx.wait('Awaiting approval', { hookToken: hook.token });

// In your HTTP handler:
app.post('/hooks/:token', async (req, res) => {
  const { runId, run } = await resumeHook(req.params.token, req.body);
  res.json({ runId, status: run.status });
});
```

## Observability

### Legacy event bus (in-process)

```typescript
import { globalEventBus } from '@classytic/streamline';

globalEventBus.on('workflow:started',   ({ runId }) => metrics.inc('wf.start', { runId }));
globalEventBus.on('workflow:completed', ({ runId }) => metrics.inc('wf.done', { runId }));
globalEventBus.on('workflow:failed',    ({ runId, data }) => alert({ runId, error: data.error }));
globalEventBus.on('engine:error',       ({ runId, error, context }) => log.error({ runId, context, error }));
```

Events: `workflow:started|completed|failed|waiting|resumed|cancelled|recovered|retry|compensating`, `step:started|completed|failed|waiting|skipped|retry-scheduled|compensated`, `engine:error`, `scheduler:error|circuit-open`.

### Arc-compatible transport (cross-process)

```typescript
import { createContainer, createWorkflow } from '@classytic/streamline';
import { RedisEventTransport } from '@classytic/arc/events';

const container = createContainer({
  eventTransport: new RedisEventTransport({ url: process.env.REDIS_URL }),
});

await container.eventTransport.subscribe('streamline:workflow.*', async (event) => {
  // { type: 'streamline:workflow.completed', payload: { runId }, meta: { id, timestamp, resourceId, userId, ... } }
  await auditLog.write(event);
});

const wf = createWorkflow('order', { steps: { /* ... */ }, container });
```

Canonical names: `streamline:<resource>.<verb>`. Without `eventTransport`, streamline uses an in-process `InProcessStreamlineBus` (same `matchEventPattern` as arc). The legacy `globalEventBus` keeps working unchanged — the transport is an additive bridge.

### OpenTelemetry

Import from `@classytic/streamline/telemetry`; see package exports.

### Logger

```typescript
import { configureStreamlineLogger } from '@classytic/streamline';
configureStreamlineLogger({ enabled: false });          // silence
configureStreamlineLogger({ level: 'debug' });          // verbose
configureStreamlineLogger({ transport: pinoAdapter });  // pino/winston/etc.
```

## Scheduler

Adaptive polling (10 s–5 min by load), circuit breaker, stale-running recovery, priority-ordered pickup, timezone-aware scheduling with DST handling (luxon).

### Recurring schedules (v2.6)

`SchedulingService` schedules one-shot AND recurring runs; the engine drives
the chain — after the scheduler claims a recurring occurrence, the claim
winner spawns the next one as an idempotency-keyed draft (crash- and
multi-worker-safe; no double-spawn).

```typescript
import { SchedulingService } from '@classytic/streamline';

const scheduler = new SchedulingService(workflow.definition, handlers);
await scheduler.schedule({
  scheduledFor: '2026-07-01T09:00:00',          // local wall-clock time
  timezone: 'America/New_York',                  // stays 9am across DST
  input: { report: 'weekly' },
  recurrence: { pattern: 'weekly', daysOfWeek: [1] },  // Mondays
  // or: { pattern: 'daily' } · { pattern: 'monthly', dayOfMonth: 31 } (clamped)
  // or: { pattern: 'custom', cronExpression: '0 9 * * 1' } (tz-aware cron)
  // end the chain with `until: Date` or `count: N`
});
```

Semantics: no catch-up (occurrences missed while down are skipped, not
replayed); occurrences are independent runs — add `concurrency: { limit: 1 }`
to prevent overlap of long jobs. Malformed patterns throw at `schedule()`
time. Preview the next firing with `computeNextOccurrence(run.scheduling)`.

```typescript
workflow.engine.configure({ scheduler: { maxConcurrentExecutions: 10 } });
// Cap concurrent runs. All slots full → scheduler skips the poll cycle.
```

## API summary

**Workflow** (from `createWorkflow`):
`start(input, opts?)` · `execute(runId)` · `resume(runId, payload?)` · `signal(runId, name, data?, opts?)` · `get(runId)` · `cancel(runId)` · `pause(runId)` · `rewindTo(runId, stepId)` · `waitFor(runId, opts?)` · `shutdown()`

**StepContext** (inside handlers):
`ctx.outputs` (typed) · `ctx.set` · `ctx.getOutput` · `ctx.wait` · `ctx.waitFor` · `ctx.sleep` · `ctx.loop` · `ctx.stream` · `ctx.heartbeat` · `ctx.emit` · `ctx.log` · `ctx.checkpoint` · `ctx.getCheckpoint` · `ctx.scatter` · `ctx.joinBranches` · `ctx.goto` · `ctx.startChildWorkflow` · `ctx.outputHistory` · `ctx.pinOutput` · `ctx.idempotencyKey` · `ctx.signal` (AbortSignal)

**Public exports** (main entry):
`createWorkflow`, `WorkflowEngine`, `createContainer`, `createWorkflowRepository`, `WorkflowRunModel`, `WorkflowRunRepository`, `CommonQueries`, `executeParallel`, `createHook` / `resumeHook`, `globalEventBus`, `WorkflowEventBus`, `createEventSink`, `tenantFilterPlugin` / `singleTenantPlugin`, `SchedulingService`, `TimezoneHandler`, `computeNextOccurrence` / `validateRecurrence`, `WorkflowSteps` (type). Update-doc builders: `MongoUpdate`, `normalizeUpdate`, `runSet`, `runSetUnset`, `buildStepUpdateOps`. Arc-compatible events: `InProcessStreamlineBus`, `createEvent`, `bridgeBusToTransport`, `STREAMLINE_EVENTS`, `LEGACY_TO_CANONICAL`, `DomainEvent`, `EventTransport`, `EventHandler`. Errors: `WorkflowError`, `WorkflowNotFoundError`, `StepNotFoundError`, `StepTimeoutError`, `InvalidStateError`, `DataCorruptionError`, `MaxRetriesExceededError`, `NonRetriableError`, `ErrorCode`.

**Subpath entries**: `@classytic/streamline/fastify`, `@classytic/streamline/telemetry`.

## Error handling

`WorkflowError` (and every subclass) implements [`HttpError`](https://github.com/classytic/repo-core) from `@classytic/repo-core/errors`. Three equivalent ways to identify an error — pick whichever matches your codebase:

```typescript
import { WorkflowError, ErrorCode, ErrorCodeHierarchical } from '@classytic/streamline';

try { await workflow.resume(runId, payload); }
catch (err) {
  if (!(err instanceof WorkflowError)) throw err;

  // (A) Cleanest in HTTP layers — the status is right on the error.
  return res.status(err.status).json({ code: err.code, message: err.message, meta: err.meta });

  // (B) Hierarchical (HttpError-canonical) code — switch on `'workflow.X'` ids.
  switch (err.code) {
    case ErrorCodeHierarchical.WORKFLOW_NOT_FOUND: return res.status(404).end();
    case ErrorCodeHierarchical.INVALID_STATE:      return res.status(400).end();
    case ErrorCodeHierarchical.STEP_TIMEOUT:       return res.status(408).end();
    default: throw err;
  }

  // (C) Legacy SCREAMING_SNAKE — kept for backwards compat. New code should
  // prefer (A) or (B). The legacy value lives on `legacyCode` post-migration.
  switch (err.legacyCode) {
    case ErrorCode.WORKFLOW_NOT_FOUND: return res.status(404).end();
    // ...
  }
}
```

Status mapping (also exported as `ERROR_STATUS_MAP`):

| Code | Status | Hierarchical id |
|---|---|---|
| `WORKFLOW_NOT_FOUND` | 404 | `workflow.not_found` |
| `STEP_NOT_FOUND` | 404 | `workflow.step.not_found` |
| `STEP_TIMEOUT` | 408 | `workflow.step.timeout` |
| `WORKFLOW_CANCELLED` / `WORKFLOW_ALREADY_COMPLETED` / `EXECUTION_ABORTED` | 409 | `workflow.cancelled` / `…` |
| `INVALID_STATE` / `INVALID_TRANSITION` / `VALIDATION_ERROR` | 400 | `workflow.invalid_state` / `…` |
| `DATA_CORRUPTION` / `STEP_FAILED` / `MAX_RETRIES_EXCEEDED` | 500 | `workflow.data_corruption` / `…` |

## Type-safe exports

```typescript
import type {
  Workflow, WorkflowConfig, StepConfig, WaitForOptions,
  WorkflowRun, WorkflowEventName, EventPayloadMap,
} from '@classytic/streamline';

export const myWorkflow: Workflow<MyCtx, MyInput> = createWorkflow('my', { /* ... */ });
```

## Examples

See [docs/examples/](./docs/examples): hello-world, wait, sleep, parallel, conditional, newsletter automation, AI pipeline.

## Testing your workflows — `@classytic/streamline/testkit`

A real harness, the same one streamline's own suite runs on: an isolated
streamline world on an ephemeral MongoDB (its own connection, container and
real indexes), run-shape fixtures for crash / due / waiting / mid-saga states,
deterministic scheduler ticks, and outcome waits instead of sleeps. Runner-
agnostic — wire `clear()` / `close()` into your hooks.

```bash
npm i -D mongodb-memory-server   # optional peer; or point it at a real MongoDB via { uri } / MONGODB_URI
```

```typescript
import { createStreamlineTestEnv } from '@classytic/streamline/testkit';

const env = await createStreamlineTestEnv();      // { replset: true } for transactions
afterEach(() => env.clear());
afterAll(() => env.close());

it('ships after approval', async () => {
  const wf = env.workflow('order', {
    steps: {
      approve: async (ctx) => ctx.waitFor('approved'),
      ship: async (ctx) => ({ shipped: ctx.getOutput('approve') }),
    },
  });
  const run = await wf.start({});
  await wf.execute(run._id);
  await wf.signal(run._id, 'approved', { by: 'ops' });
  expect((await env.until(run._id, 'done')).output).toEqual({ shipped: { by: 'ops' } });
});

it('recovers a run its worker died on', async () => {
  const wf = env.workflow('order', { steps: { charge: async () => 'ok' } });
  const run = await env.runs.staleRunning(wf);   // the shape a crashed worker leaves
  await env.tick(wf);                            // one scheduler poll, deterministically
  await env.until(run._id, 'done');
});
```

| | |
|---|---|
| `env.workflow(name, config)` | `createWorkflow` with a unique id, the env's container, `autoExecute: false` |
| `env.runs.*` | `insert` · `staleRunning` · `retryDue` · `timerDue` · `waitingFor` · `scheduledDue` · `failedAwaitingCompensation` · `staleCompensating` · `get` |
| `env.until(runId, status \| predicate)` | wait for an outcome; on timeout, names the status it last saw |
| `env.eventually(check)` · `env.untilCount(filter, n)` | wait on any condition · on runs you have no id for |
| `env.tick(wf)` · `env.runs.makeDue(id)` | one scheduler poll and the work it dispatched · skip a real retry/timer delay |
| `env.worker(wf, config)` · `env.redefine(wf, config)` | a second process of the workflow · a new version in this one |
| `env.runs.update(id, update)` · `env.counter(wf, key)` | edit a stored run (cache-safe) · read a strict-concurrency bucket |
| `env.trace(fn)` | every MongoDB command `fn` sent — `writes`, `reads`, `updatesTo(runId)`, `readsOf(runId)`, bytes |

Contributing to streamline itself: [TESTING.md](./TESTING.md) (tiers, the
harness, anti-patterns) and
[docs/contributing/PUBLISH_CHECKLIST.md](./docs/contributing/PUBLISH_CHECKLIST.md).

## What's new in 2.6

- **Typed step outputs** — declare a `TOutputs` interface once; `ctx.outputs.stepName` is fully typed and typo-checked, returns checked against the declaration. Zero change when undeclared.
- **`ctx.loop`** — durable agent-loop primitive: per-iteration checkpoint + heartbeat, crash-resume from the last committed iteration, non-retriable `maxIterations` cap.
- **Recurring schedules** — `daily`/`weekly`/`monthly`/cron recurrence is now *driven* by the engine (idempotency-keyed next-occurrence spawn; DST-aware; no catch-up; `until`/`count`).
- **`maxPayloadBytes`** — opt-in hard cap on step output/checkpoint size (non-retriable failure with a clear message); 1MB warn-only by default.
- **Heartbeat resilience** — in-tick retry + overlap guard; a single transient DB blip no longer counts toward the abort threshold.
- **Step middleware** — observability-only `beforeStep`/`afterStep`/`onStepError`/`onWait` hooks (metrics, tracing, token metering); hook errors are swallowed, never affecting execution.
- **`ctx.stream`** — non-durable, at-most-once progress frames (`step:stream` event) for live UIs; abort-safe (post-cancel frames are silently dropped).

See [CHANGELOG.md](./CHANGELOG.md) for details.

## What's new in 2.2

- **Arc-compatible event transport** — drop any arc transport (Memory / Redis / Kafka / BullMQ) into `createContainer({ eventTransport })` and subscribe glob-style.
- **mongokit 3.11 / repo-core 0.2 surface** — `updateMany` / `deleteMany` as class primitives, portable Update IR, `UpdatePatch<TDoc>` rename.
- **`ctx.waitFor()` resumes from `globalEventBus`** (was broken in 2.1).
- **Tenant scope on bulk ops** — `tenantFilterPlugin` now hooks `updateMany` / `deleteMany`. Security-relevant if you were on 2.1 with bulk writes.
- **Heartbeat backpressure** — aborts a step after N consecutive heartbeat failures to prevent double execution via stale re-claim.
- **`updateOne()` guardrail** — rejects mixed `{ $set, rawField }` updates instead of letting Mongo silently drop keys.
- Exhaustive `LEGACY_TO_CANONICAL` map — adding a new event without mapping it is a compile error.

See [CHANGELOG.md](./CHANGELOG.md) for the full list.

## License

MIT · Issues + PRs welcome at [github.com/classytic/streamline](https://github.com/classytic/streamline)


## Trademark

The code is under the Classytic Source-Available License. **"Classytic", "arc", and the logos are trademarks of
Classytic LLC** and are **not** licensed under it — see [TRADEMARK.md](TRADEMARK.md).
Forks must be renamed; the license covers the code, not the brand.
