/**
 * Workflow Run Repository
 *
 * Extends mongokit's `Repository<WorkflowRun>` — callers get the full CRUD /
 * pagination / query / hook / plugin surface for free. Only domain-specific
 * verbs live here.
 *
 * Internal-write rule (PACKAGE_RULES §1, §32): every read and write goes
 * through an inherited `Repository<TDoc>` method (`findAll`, `getOne`,
 * `count`, `exists`, `findOneAndUpdate`, `update`, `create`). Plugins —
 * audit, cache, observability, the multi-tenant injector — fire on every
 * engine write. The future cost of swapping mongokit for sqlitekit /
 * prismakit is one file (this one) instead of ~21 call sites scattered
 * across the engine.
 *
 * The atomic-claim path (`updateOne`) also applies tenant scope manually
 * before delegating to `super.findOneAndUpdate`. This is redundant
 * belt-and-suspenders: the tenant-filter plugin DOES hook
 * `before:findOneAndUpdate` (see `tenant-filter.plugin.ts`), and mongokit
 * emits that hook for every op, so the plugin already scopes the claim. The
 * manual merge is kept as defense-in-depth + explicitness (the filter merge is
 * idempotent — both set the same `tenantField` — so there's no double-scoping
 * hazard).
 */

import {
  isDuplicateKeyError,
  type MongoOperatorUpdate,
  methodRegistryPlugin,
  mongoOperationsPlugin,
  type PluginType,
  Repository,
} from '@classytic/mongokit';
import type {
  KeysetPaginationResult,
  OffsetPaginationResult,
} from '@classytic/repo-core/pagination';
import type { Model } from 'mongoose';
import type { SignalEntry, WaitingFor, WorkflowRun } from '../core/types.js';
import {
  resolveTenantFilterOptions,
  type TenantFilterOptions,
  tenantFilterPlugin,
} from '../plugins/tenant-filter.plugin.js';
import { stripUndefined } from '../utils/helpers.js';
import { WorkflowRunModel } from './models.js';
import {
  CommonQueries,
  staleHeartbeatOr,
  type WorkflowScope,
  workflowIdMatch,
} from './query-builder.js';
import { type MongoUpdate, normalizeUpdate } from './update-builders.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Waiting runs whose CURRENT event wait has a matching pending signal. The `$expr` keeps a
 * signal queued for a LATER `waitFor` out (it would otherwise match on every poll).
 */
function signalReadyFilter(): Record<string, unknown> {
  return {
    status: 'waiting',
    paused: { $ne: true },
    'signals.0': { $exists: true },
    $expr: {
      $let: {
        vars: {
          current: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$steps',
                  as: 'st',
                  cond: { $eq: ['$$st.stepId', '$currentStepId'] },
                },
              },
              0,
            ],
          },
        },
        // `$ifNull`: Mongo may evaluate `$expr` before the `signals.0`
        // pre-filter, and `$in` THROWS on a missing array — failing the poll.
        in: { $in: ['$$current.waitingFor.eventName', { $ifNull: ['$signals.name', []] }] },
      },
    },
  };
}

/** Drafts queued by a concurrency limit, waiting for a slot. */
const CONCURRENCY_DRAFT_FILTER: Readonly<Record<string, unknown>> = {
  status: 'draft',
  concurrencyKey: { $exists: true, $ne: null },
  scheduling: { $exists: false },
  paused: { $ne: true },
};

/** What `findDueWork` found: `dueAt` is set only for a draft that is not due yet. */
export interface DueWork {
  _id: string;
  workflowId: string;
  status: WorkflowRun['status'];
  dueAt: Date | null;
}

type LeanWorkflowRun<TContext = unknown> = WorkflowRun<TContext>;

interface AtomicUpdateOptions {
  tenantId?: string;
  bypassTenant?: boolean;
  /**
   * Engine-scoping filter (v2.4.0 distributed-correctness fix). When set,
   * scheduler pickup queries are constrained to runs of this `workflowId`
   * so a per-engine scheduler only ever sees its own workflow's runs and can
   * never claim/execute a foreign workflow's run. Distinct from `tenantId`:
   * tenant scopes across customers, `workflowId` scopes across workflow
   * definitions co-registered in the same process. Omit for cross-workflow
   * sweeps/probes (legacy behaviour).
   */
  workflowId?: WorkflowScope;
  /** Workflows whose concurrency drafts the read leaves out (their slot is known to be full). */
  skipDraftsOf?: readonly string[];
}

/** The concurrency-draft clause, without the drafts of `skip`. */
function concurrencyDrafts(skip?: readonly string[]): Record<string, unknown> {
  return skip?.length
    ? { ...CONCURRENCY_DRAFT_FILTER, $and: [{ workflowId: { $nin: [...skip] } }] }
    : CONCURRENCY_DRAFT_FILTER;
}

/**
 * Pagination envelope returned by `getScheduledWorkflowsReadyToExecute`.
 *
 * Sourced from repo-core's pagination shapes per the rule mongokit itself
 * adopted in v3.12 — repo-core owns pagination types; kits and downstream
 * packages re-export rather than re-declare. Locking the shape on
 * repo-core means a host installing `arc + mongokit + repo-core +
 * streamline` gets ONE pagination contract across every package, no
 * dedup-induced type drift.
 *
 * Narrower than `AnyPaginationResult<TDoc>` on purpose: mongokit's
 * `getAll` only ever returns offset or keyset for this query (it doesn't
 * use the aggregate-pagination path), so excluding
 * `AggregatePaginationResult` from the union prevents bogus narrowing
 * branches at call sites. Discriminate via `result.method` for
 * page-/cursor-specific fields.
 *
 * Mongokit also widens offset results with `warning?: string` on deep
 * pages — we don't surface that field here, so we type against the
 * un-widened core shapes.
 */
type PaginatedResult<T> = OffsetPaginationResult<T> | KeysetPaginationResult<T>;

export interface WorkflowRepositoryConfig {
  tenant?: boolean | TenantFilterOptions;
  /**
   * The bound `WorkflowRun` model to persist through. Defaults to the eagerly
   * bound {@link WorkflowRunModel} (whose idempotency unique index is compound
   * on `context.tenantId`, the default tenant field).
   *
   * REQUIRED when `tenant.tenantField` is anything OTHER than
   * `context.tenantId`: build a model whose idempotency index matches your
   * field and pass it here —
   * `defineStreamlineModels({ tenantField }).bind(connection).WorkflowRun`.
   * Otherwise the default model's `context.tenantId` index would let two
   * tenants collide on the same idempotency key (or share one silently).
   */
  model?: Model<WorkflowRun>;
}

// Duplicate-key detection (E11000 from a partial-unique-index collision)
// uses mongokit's `isDuplicateKeyError` — the hand-rolled `code === 11000`
// check it replaces missed mongoose-wrapped error shapes. Used in
// `create()` to translate idempotency races into a "return the winning
// run" path instead of a thrown error.

// ============================================================================
// Repository
// ============================================================================

/**
 * Thin extension of mongokit's Repository carrying only workflow-specific
 * domain verbs. Inherits `create`, `getById`, `getAll`, `update`, `delete`,
 * `countDocuments`, pagination, populate, aggregate, hooks, and transactions.
 */
export class WorkflowRunRepository extends Repository<WorkflowRun> {
  /**
   * Public so domain helpers (e.g. `bumpDebounceDraft`) can preserve
   * tenant scope when they $set fields that overlap the tenant subpath.
   * Defaults to `'context.tenantId'`.
   */
  readonly tenantField: string;
  /**
   * Public so retention helpers (`syncRetentionIndexes`) can decide
   * whether to build the tenant-prefixed compound index without rerouting
   * through the original config.
   */
  readonly isMultiTenant: boolean;
  private readonly isStrictTenant: boolean;
  /**
   * The bound `WorkflowRun` model this repository persists through — the
   * caller-supplied `config.model` or the eager default. Exposed so
   * connection-aware helpers (retention index sync, the concurrency counter's
   * reconciliation) operate on the SAME connection as the repository.
   */
  readonly runModel: Model<WorkflowRun>;

  constructor(config: WorkflowRepositoryConfig = {}) {
    const tenant = resolveTenantFilterOptions(config.tenant);
    const plugins: PluginType[] = [
      methodRegistryPlugin(),
      mongoOperationsPlugin(),
      ...(tenant ? [tenantFilterPlugin(tenant)] : []),
    ];

    const tenantField = tenant?.tenantField || 'context.tenantId';

    // A custom tenant field needs a model whose COMPOUND idempotency index is
    // built for that field. The eagerly-bound default model indexes
    // `context.tenantId`; using it with a different field leaves idempotency
    // keys globally-scoped (all custom-field runs share the index's `null`
    // bucket) — so two tenants can collide on the same key. Tenant FILTERING
    // and STAMPING still work via the plugin, so this is a warning (idempotency
    // may not be used), not a hard failure. Pass a matching `model` to fix it.
    if (!config.model && tenantField !== 'context.tenantId') {
      console.warn(
        `[WorkflowRunRepository] tenant.tenantField '${tenantField}' is used with the DEFAULT model, ` +
          `whose idempotency unique index is built for 'context.tenantId'. Idempotency keys will NOT be ` +
          `tenant-isolated (cross-tenant collisions possible). If you use idempotency keys, build a matching ` +
          `model — defineStreamlineModels({ tenantField: '${tenantField}' }).bind(connection).WorkflowRun — ` +
          `and pass it as \`repository.model\`.`,
      );
    }

    const runModel = config.model ?? WorkflowRunModel;
    super(runModel, plugins);

    this.runModel = runModel;
    this.isMultiTenant = tenant !== undefined;
    this.isStrictTenant = tenant?.required !== false;
    this.tenantField = tenantField;
  }

  /**
   * Default to `throwOnNotFound: false` — the workflow engine treats a
   * missing run as a not-found result, not an exception. Explicit
   * `throwOnNotFound: true` still works for callers that want the throw.
   */
  override async getById(
    id: Parameters<Repository<WorkflowRun>['getById']>[0],
    options: Parameters<Repository<WorkflowRun>['getById']>[1] = {},
  ): Promise<WorkflowRun | null> {
    return super.getById(id, { throwOnNotFound: false, ...options });
  }

  /**
   * Create with idempotency-race translation.
   *
   * The partial unique index on `idempotencyKey` (filtered to non-terminal
   * statuses) closes the TOCTOU window between
   * `findActiveByIdempotencyKey()` and `create()`. When two workers race the
   * same key, MongoDB rejects the second insert with E11000; this override
   * catches it and returns the winner instead of bubbling the error.
   *
   * Terminal runs (`done` / `failed` / `cancelled`) are excluded from the
   * partial filter, so the key is reusable after completion — same documented
   * semantic as before, now actually race-safe.
   */
  override async create<TContext = unknown>(
    data: WorkflowRun<TContext> | Record<string, unknown>,
    options: Parameters<Repository<WorkflowRun>['create']>[1] = {},
  ): Promise<WorkflowRun<TContext>> {
    try {
      return (await super.create(
        data as Record<string, unknown>,
        options,
      )) as WorkflowRun<TContext>;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;

      const idempotencyKey = (data as { idempotencyKey?: string }).idempotencyKey;
      if (!idempotencyKey) throw err;

      // Forward tenant context from the failed `create` to the lookup so
      // strict-tenant mode doesn't reject the post-race fetch.
      const tenantOpts: AtomicUpdateOptions = {};
      const opts = options as { tenantId?: string; bypassTenant?: boolean };
      if (opts.tenantId !== undefined) tenantOpts.tenantId = opts.tenantId;
      if (opts.bypassTenant) tenantOpts.bypassTenant = true;

      const winner = await this.findActiveByIdempotencyKey(idempotencyKey, tenantOpts);
      if (winner) return winner as WorkflowRun<TContext>;
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Atomic claim — used by scheduler to race multiple workers for a run.
  // Real domain logic (tenant bypass + operator-aware update merge), not a
  // proxy. Routes through `super.findOneAndUpdate` so plugin hooks fire.
  // ---------------------------------------------------------------------------

  /**
   * Atomic `updateOne` with tenant-scoped filter. Accepts either a
   * well-formed Mongo update doc (`{ $set, $unset, ... }`) or a plain
   * field-shape object (auto-wrapped in `$set`). Mixing the two — e.g.
   * `{ $set: {...}, status: 'foo' }` — throws loudly instead of letting
   * Mongo silently drop the non-operator keys.
   *
   * Returns `{ modifiedCount }` for backwards compatibility with callers.
   * Internally goes through `super.findOneAndUpdate` so plugin hooks
   * (audit, cache invalidation, observability) fire on every claim.
   */
  async updateOne(
    filter: Record<string, unknown>,
    update: MongoUpdate | Record<string, unknown>,
    options?: AtomicUpdateOptions,
  ): Promise<{ modifiedCount: number }> {
    const finalFilter = this.applyTenantFilter(filter, options, 'updateOne');
    // mongokit 3.13+ exports `MongoOperatorUpdate` with the `[op: string]:
    // unknown` index signature, so a typed `MongoUpdate` value assigns to
    // `findOneAndUpdate`'s `Record<string, unknown>` slot without the
    // historic `as unknown as Record<…>` cast hack.
    const finalUpdate: MongoOperatorUpdate = normalizeUpdate(update);

    // Forward tenant context to the underlying call so the plugin's
    // `before:findOneAndUpdate` hook (registered alongside other read/
    // write hooks) sees `tenantId` / `bypassTenant` and doesn't throw a
    // missing-tenant error in strict mode. The manual `applyTenantFilter`
    // above already merged the scope into the filter; passing the same
    // tenantId through means the plugin's idempotent filter merge agrees
    // with the manual one. `bypassTenant: true` short-circuits the
    // plugin (which is what the manual path expects).
    const result = await super.findOneAndUpdate(finalFilter, finalUpdate, {
      returnDocument: 'after',
      // Callers only need matched-or-not. Without a projection every heartbeat,
      // claim and step write shipped the WHOLE run back (steps, outputs,
      // history, logs) just to read a 0/1. After-hooks see `{ _id }`.
      select: '_id',
      ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      ...(options?.bypassTenant ? { bypassTenant: true } : {}),
    });
    return { modifiedCount: result ? 1 : 0 };
  }

  /**
   * Update a run by id, optionally bypassing the tenant filter (internal
   * operations that are already scoped by `_id`). Both branches go through
   * inherited Repository methods so hooks and plugins fire.
   */
  async updateById<TContext = unknown>(
    id: string,
    data: Partial<WorkflowRun<TContext>>,
    options?: AtomicUpdateOptions,
  ): Promise<WorkflowRun<TContext>> {
    if (options?.bypassTenant) {
      // Forward `bypassTenant: true` so the tenant-filter plugin's
      // `before:findOneAndUpdate` hook short-circuits — without this
      // forward, strict mode would throw a missing-tenantId error even
      // though the caller deliberately opted out of scope.
      const result = await super.findOneAndUpdate(
        { _id: id },
        { $set: data as Record<string, unknown> },
        { returnDocument: 'after', bypassTenant: true },
      );
      if (!result) {
        throw new Error(`Workflow run "${id}" not found`);
      }
      return result as WorkflowRun<TContext>;
    }

    // Forward tenantId so the plugin's `before:update` hook scopes the
    // query — the inherited `super.update()` would otherwise see no
    // tenant context and throw in strict mode.
    return super.update(
      id,
      data as Record<string, unknown>,
      options?.tenantId !== undefined ? { tenantId: options.tenantId } : {},
    ) as Promise<WorkflowRun<TContext>>;
  }

  /**
   * Durably restore a historical output version into a step's live `output`
   * slot and stamp `pinnedVersion`.
   *
   * Atomic + guarded copy-back: the conditional `findOneAndUpdate` (routed via
   * {@link updateOne}, so audit/cache/tenant plugins fire and the schema-level
   * `{w:'majority',j:true}` write concern is inherited) sets the output ONLY
   * when:
   *   - the run is NOT cancelled (CANCELLED_GUARD) — restore is refused on a
   *     cancelled run (restore-on-terminal policy, see below), AND
   *   - the chosen `version` still exists in `steps.<i>.outputHistory`
   *     (guards against a concurrent rewrite that evicted it).
   *
   * RESTORE-ON-TERMINAL POLICY (documented + enforced):
   *   - `cancelled` runs: FORBIDDEN. The cancelled guard rejects the write;
   *     callers see `modifiedCount: 0`. Cancellation is the one externally
   *     forced terminal state and must stay immutable.
   *   - `done` / `failed` runs: ALLOWED. Restore is an explicit operator/host
   *     action on a finished run (the regenerate/inspect-prior-generation use
   *     case). It mutates only `steps.<i>.output` + `pinnedVersion` +
   *     `updatedAt`; it deliberately does NOT touch run `status` or `endedAt`,
   *     so the run stays terminal and TTL-eligible (terminal-runs TTL keys on
   *     `endedAt`, which is untouched — a pinned terminal run is purged on the
   *     same schedule as before, by design). Hosts that need a restored run to
   *     re-execute should `rewindTo`/rerun, not rely on pin.
   *
   * Reads the value from the loaded doc (small, bounded inline array) and
   * writes it back in one guarded update. Returns `{ modifiedCount }`:
   * `0` = refused (cancelled / version gone / run missing).
   */
  async restoreStepOutput(
    runId: string,
    stepId: string,
    version: number,
  ): Promise<{ modifiedCount: number }> {
    const run = (await this.getById(runId)) as WorkflowRun | null;
    if (!run) return { modifiedCount: 0 };

    const stepIndex = run.steps.findIndex((s) => s.stepId === stepId);
    if (stepIndex === -1) return { modifiedCount: 0 };

    const entry = (run.steps[stepIndex].outputHistory ?? []).find((v) => v.version === version);
    if (!entry) return { modifiedCount: 0 };

    // Conditional copy-back: refuse on a cancelled run, and only if the chosen
    // version is still present (defends against a concurrent eviction/rewrite).
    return this.updateOne(
      {
        _id: runId,
        status: { $ne: 'cancelled' },
        [`steps.${stepIndex}.outputHistory.version`]: version,
      },
      {
        $set: {
          [`steps.${stepIndex}.output`]: entry.output,
          [`steps.${stepIndex}.pinnedVersion`]: version,
          updatedAt: new Date(),
        },
      },
      { bypassTenant: true },
    );
  }

  // ---------------------------------------------------------------------------
  // Scheduler claim queries — encode timer/retry/stale/scheduled semantics.
  // These are genuine domain verbs: the filter composition and cutoff
  // reasoning belongs on the repository, not repeated at 4 scheduler call
  // sites.
  // ---------------------------------------------------------------------------

  async getReadyToResume(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.readyToResume(now, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  async getReadyForRetry(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.readyForRetry(now, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  /**
   * Runs whose `human`/`webhook` wait has hit its `expiresAt` deadline. The
   * scheduler's expiry sweep hands each to the engine to resume with a timeout
   * sentinel so an unanswered approval can't park a long-running workflow
   * forever. Mirrors `getReadyToResume` — same `queryLean` pagination,
   * `updatedAt: 1` sort (oldest-first fairness), and tenant conventions.
   */
  async getExpiredWaits(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.expiredWaits(now, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  /**
   * Runs blocked on a `childWorkflow` wait that are due for crash-durable
   * reconciliation (`waitingFor.nextReconcileAt <= now`).
   *
   * A childWorkflow wait is normally driven to completion by an in-process
   * event-bus listener registered in the engine. After a process crash/
   * restart those listeners are gone and no other sweep reclaims the wait
   * (timer-ready needs `resumeAt`, retry needs `retryAfter`, stale needs
   * status='running'). This sweep hands such orphaned waits back to the
   * engine's `resume` path, which reconciles against the child run.
   *
   * Mirrors `getReadyToResume` / `getReadyForRetry`: same `queryLean`
   * pagination, `updatedAt: 1` sort (oldest-first fairness), and
   * `bypassTenant` / `tenantId` conventions.
   */
  async getChildWaitingRuns(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.childWaiting(now, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  /**
   * Runs blocked on a `branchJoin` wait that are due for crash-durable
   * reconciliation (`waitingFor.nextReconcileAt <= now`). Exact analogue of
   * `getChildWaitingRuns`: a branchJoin parent is woken by in-process
   * listeners that are gone after a crash, and no other sweep (timer/retry/
   * stale) reclaims it. This hands the orphaned wait back to `engine.resume`,
   * which re-reads each branch child and resolves the join when the quorum is
   * met. Same `queryLean` pagination, `updatedAt: 1` sort, and tenant
   * conventions as the childWorkflow sweep.
   */
  async getBranchJoinWaitingRuns(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.branchJoinWaiting(now, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  async getStaleRunningWorkflows(
    staleThresholdMs: number,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.staleRunning(staleThresholdMs, options?.workflowId),
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  /**
   * Runs left in `compensating` after a crash mid-saga-rollback whose
   * heartbeat is stale (durable saga, v2.4). Mirrors
   * `getStaleRunningWorkflows` — same `queryLean`, `updatedAt: 1` sort
   * (oldest-first fairness), and tenant conventions. The recovery callback
   * re-enters the compensation phase, which skips per-step compensations
   * already `done` (effectively-once) and resumes from the next pending step
   * in reverse order. Reuses the `{ status:1, lastHeartbeat:1 }` index.
   *
   * The compensation phase heartbeats while it runs, so this only matches a
   * genuinely crashed rollback, never a live one.
   */
  async getStaleCompensatingRuns(
    staleThresholdMs: number,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    // Two stuck shapes, one sweep: a rollback that died mid-walk (stale
    // `compensating`) and a failure that died before the saga was entered
    // (`failed` + `compensationDue`). The recovery callback handles both.
    return this.queryLean(
      {
        $or: [
          CommonQueries.staleCompensating(staleThresholdMs, options?.workflowId),
          CommonQueries.failedAwaitingCompensation(staleThresholdMs, options?.workflowId),
        ],
      },
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  /**
   * Streaming variant of `getStaleRunningWorkflows` — yields stale runs
   * one at a time via mongokit's `cursor()` instead of buffering the full
   * page. Routes through the standard `before:cursor` hook pipeline so
   * tenant scope (when not bypassed) and any future policy plugins are
   * still applied. (True as of 2.7.0 — the tenant-filter plugin derives
   * its hook list from mongokit's `OP_REGISTRY`, which includes
   * `before:cursor`. Before 2.7.0 this claim was FALSE: the plugin's
   * hand-enumerated hook list omitted `cursor` and this stream ran
   * tenant-unscoped.)
   *
   * Why streaming wins here:
   *   - Lower memory peak when the fleet has many stale runs
   *     (recovery sweeps after a cluster crash can find thousands).
   *   - Allows the consumer to break early on its own bound (poll budget,
   *     concurrency cap on `staleRecoveryCallback`) without paying for
   *     unread docs.
   *   - Same Mongo wire cost as the bounded `find().limit()` because the
   *     consumer breaks out of the for-await loop at its own limit.
   *
   * The consumer MUST bound iteration — `cursor()` itself doesn't stop.
   * The scheduler's poll loop in `smart-scheduler.ts` breaks at
   * `staleCount >= limit`.
   */
  cursorStaleRunning(
    staleThresholdMs: number,
    options?: AtomicUpdateOptions & { batchSize?: number },
  ): AsyncIterableIterator<LeanWorkflowRun> {
    return this.cursor(CommonQueries.staleRunning(staleThresholdMs, options?.workflowId), {
      sort: { updatedAt: 1 },
      batchSize: options?.batchSize ?? 50,
      lean: true,
      ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      ...(options?.bypassTenant ? { bypassTenant: true } : {}),
    } as Parameters<
      Repository<WorkflowRun>['cursor']
    >[1]) as AsyncIterableIterator<LeanWorkflowRun>;
  }

  /**
   * Atomic give-up: mark a stale `running` run as `failed` (or
   * `cancelled`) iff its heartbeat is older than `staleThresholdMs`.
   *
   * Distinct from `engine.recoverStale()` — recovery RE-EXECUTES from the
   * last heartbeat, suitable for transient worker crashes; this terminates,
   * suitable for "the run is wedged, give up and let the scheduler move on."
   * The two can coexist: pick different thresholds (recover at 5min,
   * terminate at 30min) and the longer threshold acts as a backstop.
   *
   * Routes through `claim()` so plugins (audit, cache invalidation,
   * observability) fire and the CAS prevents a race against a worker that
   * is mid-recovery. Returns `true` when the row was claimed and marked,
   * `false` when another writer won (worker rebooted, recovery already
   * promoted the run, etc.) — the caller treats `false` as "not my problem
   * anymore," not as an error.
   */
  async markStaleAsFailed(
    runId: string,
    staleThresholdMs: number,
    action: 'fail' | 'cancel' = 'fail',
  ): Promise<boolean> {
    const now = new Date();
    const staleTime = new Date(now.getTime() - staleThresholdMs);
    const targetStatus = action === 'cancel' ? 'cancelled' : 'failed';

    const claimed = await this.claim(
      runId,
      {
        from: 'running',
        to: targetStatus,
        where: {
          $or: staleHeartbeatOr(staleTime),
        },
      },
      {
        $set: {
          endedAt: now,
          updatedAt: now,
          error: {
            code: 'stale_heartbeat',
            message: `Worker heartbeat older than ${staleThresholdMs}ms — terminated by retention sweep`,
            terminatedAt: now,
          },
        },
        $inc: { recoveryAttempts: 1 },
        // Revoke every attempt: a stalled-but-alive worker must not write the
        // terminated run back to running/done (its writes require the token).
        $unset: { 'steps.$[].attemptId': '' },
      },
      { bypassTenant: true } as Parameters<Repository<WorkflowRun>['claim']>[3],
    );

    return claimed !== null;
  }

  /**
   * Dead-letter a run that has exceeded `maxStaleRecoveries`. Routes
   * through `claim()` so the transition is plugin-observed; CAS guards
   * against marking a run that has since transitioned out of `running`
   * (a healthy worker recovered between sweep cycles).
   *
   * Sets `error.code === 'dead_lettered'` so hosts can build dashboards
   * + alerts on permanent failures distinct from transient `stale_heartbeat`
   * recoveries. The run stays in the collection so the host can inspect
   * it (subject to `terminalRunsTtlSeconds` GC).
   */
  async markAsDeadLettered(
    runId: string,
    recoveryCount: number,
    maxStaleRecoveries: number,
  ): Promise<boolean> {
    const now = new Date();
    const claimed = await this.claim(
      runId,
      {
        from: 'running',
        to: 'failed',
        where: { recoveryAttempts: { $gte: maxStaleRecoveries } },
      },
      {
        $set: {
          endedAt: now,
          updatedAt: now,
          error: {
            code: 'dead_lettered',
            message: `Run exceeded maxStaleRecoveries (${recoveryCount}/${maxStaleRecoveries}) — moved to dead-letter`,
            recoveryAttempts: recoveryCount,
            terminatedAt: now,
          },
        },
        $unset: { 'steps.$[].attemptId': '' },
      },
      { bypassTenant: true } as Parameters<Repository<WorkflowRun>['claim']>[3],
    );
    return claimed !== null;
  }

  async getScheduledWorkflowsReadyToExecute(
    now: Date,
    options: {
      page?: number;
      limit?: number;
      cursor?: string | null;
      tenantId?: string;
      bypassTenant?: boolean;
      workflowId?: WorkflowScope;
    } = {},
  ): Promise<PaginatedResult<LeanWorkflowRun>> {
    const { page = 1, limit = 100, cursor, tenantId, bypassTenant, workflowId } = options;

    const result = await this.getAll(
      {
        filters: CommonQueries.scheduledReady(now, workflowId),
        sort: { 'scheduling.executionTime': 1 },
        page,
        limit,
        // Conditional spread (exactOptionalPropertyTypes): omit `cursor`
        // rather than pass an explicit undefined into mongokit's getAll.
        ...(cursor != null ? { cursor } : {}),
        ...(tenantId && { tenantId }),
      },
      {
        lean: true,
        ...(bypassTenant ? { bypassTenant: true } : {}),
      },
    );

    return result as PaginatedResult<LeanWorkflowRun>;
  }

  /** Due scheduled drafts, oldest deadline first — a bounded pickup with no total. */
  async getScheduledReady(
    now: Date,
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      CommonQueries.scheduledReady(now, options?.workflowId),
      { 'scheduling.executionTime': 1 },
      limit,
      options,
    );
  }

  /**
   * The earliest scheduled draft's `executionTime` (due or not), or `null`.
   * Lets an idle scheduler arm ONE timer for the next known deadline instead
   * of missing work that becomes due while it is not polling.
   */
  async getNextScheduledTime(options?: AtomicUpdateOptions): Promise<Date | null> {
    const [next] = (await this.findAll(
      {
        status: 'draft',
        paused: { $ne: true },
        'scheduling.executionTime': { $exists: true },
        ...workflowIdMatch(options?.workflowId),
      },
      {
        sort: { 'scheduling.executionTime': 1 },
        limit: 1,
        lean: true,
        select: 'scheduling.executionTime',
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    )) as Array<{ scheduling?: { executionTime?: Date } }>;
    return next?.scheduling?.executionTime ?? null;
  }

  /**
   * ONE read that says whether a scheduler has work: the union of every pickup it runs
   * (timer, retry, expired wait, child and branch reconcile, deliverable signal, due draft,
   * concurrency draft, stale running, stale compensating). A wait with no deadline never
   * matches. Drafts due by `lookaheadUntil` match too; sorting on `scheduling.executionTime`
   * puts runs without one, or with a past one, before a future draft, so a future draft is
   * returned only when nothing is due now.
   */
  async findDueWork(
    args: { now: Date; staleThresholdMs: number; lookaheadUntil?: Date },
    options?: AtomicUpdateOptions,
  ): Promise<DueWork | null> {
    const { now, staleThresholdMs } = args;
    const lookahead = args.lookaheadUntil && args.lookaheadUntil > now ? args.lookaheadUntil : now;
    const [first] = (await this.findAll(
      {
        ...workflowIdMatch(options?.workflowId),
        $or: [
          CommonQueries.readyToResume(now),
          CommonQueries.readyForRetry(now),
          CommonQueries.expiredWaits(now),
          CommonQueries.childWaiting(now),
          CommonQueries.branchJoinWaiting(now),
          signalReadyFilter(),
          CommonQueries.scheduledReady(lookahead),
          concurrencyDrafts(options?.skipDraftsOf),
          CommonQueries.staleRunning(staleThresholdMs),
          CommonQueries.staleCompensating(staleThresholdMs),
          CommonQueries.failedAwaitingCompensation(staleThresholdMs),
        ],
      },
      {
        sort: { 'scheduling.executionTime': 1 },
        limit: 1,
        lean: true,
        select: '_id workflowId status scheduling.executionTime',
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    )) as Array<
      Pick<WorkflowRun, '_id' | 'workflowId' | 'status'> & { scheduling?: { executionTime?: Date } }
    >;
    if (!first) return null;
    const at = first.scheduling?.executionTime;
    const dueAt = first.status === 'draft' && at && at > now ? at : null;
    return { _id: first._id, workflowId: first.workflowId, status: first.status, dueAt };
  }

  // ---------------------------------------------------------------------------
  // Lightweight existence/count probes — cheaper than fetching docs for
  // "do we need to poll?" checks. Single-roundtrip, bounded. All route
  // through inherited `count` / `exists` so hooks fire.
  // ---------------------------------------------------------------------------

  async countRunning(options?: AtomicUpdateOptions): Promise<number> {
    return this.count(
      { status: 'running' },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
  }

  /**
   * Runs currently parked on a wait — the hands-off / "pending approvals"
   * queue. Read-only operator + UI surface (an approval dashboard, a
   * "who's waiting on me" view).
   *
   * Matches runs in `status: 'waiting'` whose waiting step is a `human`
   * wait (the default — the only kind a person resumes), or any wait type
   * when `waitType: 'any'`. `paused` runs are excluded (operationally
   * parked, not awaiting input). Routes through the inherited `findAll` so
   * tenant scope + audit/cache plugins fire; `lean` for a cheap list.
   * Sorted oldest-first so the longest-waiting run surfaces first — the
   * natural review order for an approvals queue.
   *
   * Note: the per-step `$elemMatch` predicate isn't covered by a dedicated
   * index, but `status: 'waiting'` is already selective (waiting runs are a
   * small slice of the collection) and this is a low-frequency operator
   * read, not a hot path.
   */
  async getWaitingRuns(
    waitType: WaitingFor['type'] | 'any' = 'human',
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    const stepMatch: Record<string, unknown> = { status: 'waiting' };
    if (waitType !== 'any') stepMatch['waitingFor.type'] = waitType;

    return (await this.findAll(
      {
        status: 'waiting',
        paused: { $ne: true },
        steps: { $elemMatch: stepMatch },
        ...workflowIdMatch(options?.workflowId),
      },
      {
        sort: { updatedAt: 1 },
        limit,
        lean: true,
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    )) as LeanWorkflowRun[];
  }

  async hasWaitingWorkflows(options?: AtomicUpdateOptions): Promise<boolean> {
    const found = await this.exists(
      {
        status: 'waiting',
        paused: { $ne: true },
        ...workflowIdMatch(options?.workflowId),
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
    return !!found;
  }

  /**
   * Single-roundtrip existence check for concurrency-queued drafts. Cheaper
   * than `countConcurrencyDrafts()` when the caller just wants "is there any
   * work?" — Mongo can short-circuit on the first match.
   *
   * Scheduler sweeps are cross-tenant by nature (one scheduler serves all
   * tenants), so callers from `smart-scheduler.ts` / `engine.ts` typically
   * pass `{ bypassTenant: true }`. Domain callers in strict-tenant mode
   * must pass `{ tenantId }`.
   */
  async hasConcurrencyDrafts(options?: AtomicUpdateOptions): Promise<boolean> {
    const found = await this.exists(
      { ...CONCURRENCY_DRAFT_FILTER, ...workflowIdMatch(options?.workflowId) },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
    return !!found;
  }

  // ---------------------------------------------------------------------------
  // Distributed primitives — idempotency + concurrency gating.
  // ---------------------------------------------------------------------------

  async findActiveByIdempotencyKey(
    key: string,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun | null> {
    return (await this.getOne(
      {
        idempotencyKey: key,
        // Active-state allowlist — MUST mirror the partial-unique index's
        // active set (run.model.ts) so a SETTLED saga run (compensated /
        // compensation_failed) is treated as reusable, not active; otherwise
        // start({ idempotencyKey }) would return an old settled run.
        status: { $in: ['draft', 'running', 'waiting', 'compensating'] },
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    )) as LeanWorkflowRun | null;
  }

  /**
   * Claim the right to release a run's strict-concurrency slot — at most once
   * per run, across processes and engine versions. A CAS on the run document:
   * it stamps `meta.concurrencySlotReleasedAt` only if the run carries a
   * counter, is in one of `releasable` statuses, and was not released before.
   *
   * Returns the counter id the caller must decrement, or `null` when another
   * releaser won (or the run does not qualify). Marking BEFORE the decrement
   * means a crash between the two leaks +1 (repaired by `reconcile()`), never
   * a double release — a leak under-admits, a double release breaks the cap.
   */
  async claimSlotRelease(
    runId: string,
    releasable: readonly WorkflowRun['status'][],
  ): Promise<string | null> {
    const claimed = (await super.findOneAndUpdate(
      {
        _id: runId,
        status: { $in: releasable },
        'meta.concurrencyCounterId': { $exists: true },
        'meta.concurrencySlotReleasedAt': { $exists: false },
      },
      { $set: { 'meta.concurrencySlotReleasedAt': new Date() } },
      { returnDocument: 'after', select: 'meta.concurrencyCounterId', bypassTenant: true },
    )) as LeanWorkflowRun | null;
    const counterId = (claimed?.meta as Record<string, unknown> | undefined)?.concurrencyCounterId;
    return typeof counterId === 'string' ? counterId : null;
  }

  /**
   * Append to a run's durable signal inbox — atomic, and only while the run is
   * active, below `cap` pending entries, and (with a caller id) not already
   * holding that id. Returns the run's routing fields AFTER the push (status,
   * current step, inbox), or `null` when the push was refused; the caller
   * reads the run to say why.
   *
   * The push and a step's wait-write are both single-document atomic updates,
   * so whichever lands second sees the other: this result shows the run
   * waiting (→ deliver now), or the step's post-wait inbox check sees the entry.
   */
  async pushSignal(
    runId: string,
    entry: SignalEntry,
    cap: number,
    options: { dedupe: boolean },
  ): Promise<LeanWorkflowRun | null> {
    return (await super.findOneAndUpdate(
      {
        _id: runId,
        status: { $in: ['draft', 'running', 'waiting'] },
        [`signals.${cap - 1}`]: { $exists: false },
        ...(options.dedupe ? { 'signals.id': { $ne: entry.id } } : {}),
      },
      { $push: { signals: entry }, $set: { updatedAt: new Date() } },
      {
        returnDocument: 'after',
        select: '_id workflowId status paused currentStepId steps signals definitionVersion',
        bypassTenant: true,
      },
    )) as LeanWorkflowRun | null;
  }

  /**
   * `ctx.receive(name)`: consume the OLDEST pending inbox signal named `name`
   * into `steps.<stepIndex>.dedupeCache.<cacheKey>`. The inbox is read from
   * the DB (the caller's in-memory run can be stale), under `filter` — the
   * step attempt's owner + not-cancelled guard. The consuming write is ONE
   * update, guarded by that same filter AND the entry still being pending: it
   * `$pull`s the entry and `$set`s the cache slot together, so a crash can
   * neither lose the payload nor deliver it twice, and a superseded attempt
   * consumes nothing.
   *
   *   - `cached`  — the slot was already filled (a re-run after a consume).
   *   - `taken`   — this call consumed `entry`.
   *   - `empty`   — no pending signal named `name`.
   *   - `refused` — `filter` matched nothing (cancelled / attempt superseded).
   */
  async takeSignal(
    filter: Record<string, unknown>,
    target: { stepIndex: number; cacheKey: string; name: string },
  ): Promise<
    | { status: 'cached'; value: unknown }
    | { status: 'taken'; entry: SignalEntry; value: unknown }
    | { status: 'empty' }
    | { status: 'refused' }
  > {
    const cachePath = `steps.${target.stepIndex}.dedupeCache.${target.cacheKey}`;
    // A competing consumer can only be ANOTHER owner of this step, which the
    // guard rules out — so a lost CAS means the entry vanished (re-read).
    // Bounded anyway: a pathological loop ends in `empty`, i.e. suspend.
    for (let attempt = 0; attempt < 5; attempt++) {
      const [doc] = (await this.findAll(filter, {
        limit: 1,
        lean: true,
        select: 'signals steps.dedupeCache',
        bypassTenant: true,
      } as Parameters<Repository<WorkflowRun>['findAll']>[1])) as LeanWorkflowRun[];
      if (!doc) return { status: 'refused' };

      const cache = doc.steps?.[target.stepIndex]?.dedupeCache;
      if (cache && Object.hasOwn(cache, target.cacheKey)) {
        return { status: 'cached', value: cache[target.cacheKey] };
      }
      const entry = doc.signals?.find((s) => s.name === target.name);
      if (!entry) return { status: 'empty' };

      // Wrapped so a dataless signal still leaves a key behind (`$set` of
      // `undefined` would write nothing and the slot would look unfilled).
      const value = stripUndefined({ signalId: entry.id, data: entry.data });
      const now = new Date();
      const taken = await super.findOneAndUpdate(
        { ...filter, 'signals.id': entry.id },
        {
          $pull: { signals: { id: entry.id } },
          $set: { [cachePath]: value, updatedAt: now, lastHeartbeat: now },
        },
        { returnDocument: 'after', select: '_id', bypassTenant: true },
      );
      if (taken) return { status: 'taken', entry, value };
    }
    return { status: 'empty' };
  }

  /**
   * Waiting runs whose CURRENT event wait has a matching pending signal — the
   * crash window between `pushSignal` and delivery. The `$expr` keeps signals
   * queued for a LATER `waitFor` out of the sweep (they would otherwise be
   * re-picked every poll and eat the shared budget).
   */
  async getSignalReadyRuns(
    limit: number,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    return this.queryLean(
      { ...signalReadyFilter(), ...workflowIdMatch(options?.workflowId) },
      { updatedAt: 1 },
      limit,
      options,
    );
  }

  async countActiveByConcurrencyKey(
    workflowId: string,
    concurrencyKey: string,
    options?: AtomicUpdateOptions,
  ): Promise<number> {
    return this.count(
      {
        workflowId,
        concurrencyKey,
        // `compensating` holds a slot too (mirrors SLOT_HOLDING_STATUSES in
        // concurrency-counter.repository + the idempotency-index active set).
        // Omitting it let a draft be promoted over the limit while prior runs
        // were still rolling back — over-promotion / strict-cap oversubscription.
        status: { $in: ['running', 'waiting', 'compensating'] },
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
  }

  /**
   * List concurrency-queued drafts pending promotion. Used by the scheduler
   * sweep (cross-tenant — pass `bypassTenant: true`) and by per-tenant
   * promotion paths in the engine (pass `tenantId`).
   */
  async getConcurrencyDrafts(
    limit = 100,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    if (limit <= 0) return []; // see queryLean — 0 would mean "no limit"
    return (await this.findAll(
      { ...concurrencyDrafts(options?.skipDraftsOf), ...workflowIdMatch(options?.workflowId) },
      {
        sort: { priority: -1, createdAt: 1 },
        limit,
        lean: true,
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    )) as LeanWorkflowRun[];
  }

  async countConcurrencyDrafts(options?: AtomicUpdateOptions): Promise<number> {
    return this.count(
      {
        status: 'draft',
        concurrencyKey: { $exists: true, $ne: null },
        scheduling: { $exists: false },
        paused: { $ne: true },
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
  }

  /**
   * Look up a single concurrency draft by id (used in the executeRetry
   * fall-through path after a scheduled-draft claim misses). Scheduler
   * callers pass `{ bypassTenant: true }`; per-tenant code paths pass
   * `{ tenantId }`.
   */
  async getConcurrencyDraft(
    runId: string,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun | null> {
    return (await this.getOne(
      {
        _id: runId,
        status: 'draft',
        concurrencyKey: { $exists: true },
        // Exclude throttle/debounce drafts — they ride the scheduled-draft
        // pickup path and must not be promoted early by the concurrency-slot
        // path.
        scheduling: { $exists: false },
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    )) as LeanWorkflowRun | null;
  }

  // ---------------------------------------------------------------------------
  // Start-rate gates: throttle / debounce.
  // Both ride the existing scheduled-draft pickup path (status='draft' +
  // scheduling.executionTime <= now). These helpers encode just the bucket
  // arithmetic so define.ts stays declarative.
  // ---------------------------------------------------------------------------

  /**
   * Count runs in `(workflowId, concurrencyKey)` whose `createdAt` falls
   * inside `[since, now]`. `createdAt` is the cheap proxy for "logical start
   * time" — accurate enough for rate-limit purposes and indexable.
   */
  async countStartsInWindow(
    workflowId: string,
    concurrencyKey: string,
    since: Date,
    options?: AtomicUpdateOptions,
  ): Promise<number> {
    return this.count(
      {
        workflowId,
        concurrencyKey,
        createdAt: { $gte: since },
        status: { $nin: ['cancelled'] },
      },
      {
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    );
  }

  /**
   * Compute the next throttle-fire slot for `(workflowId, concurrencyKey)`.
   *
   * Spreads excess starts across the rate-limit window instead of bunching
   * them. Algorithm:
   *
   *   1. Look up the most recently-queued throttle draft for this bucket.
   *   2. If one exists, return `tail.executionTime + windowMs/limit`
   *      (next slot is one rate-quantum after the tail).
   *   3. If none exists, this is the first excess call — return
   *      `oldestInWindow.createdAt + windowMs` (fires when the oldest
   *      in-window start rolls off and a slot opens).
   *
   * Walk-through, `limit=2, windowMs=60_000`, burst of 5 within 1 ms:
   *
   *   - Call 1, 2 — under limit, fire immediately at t0
   *   - Call 3 — no queued tail, fireAt = t0 + 60s = t60
   *   - Call 4 — tail = t60, fireAt = t60 + 30s = t90
   *   - Call 5 — tail = t90, fireAt = t90 + 30s = t120
   *
   * Earlier implementation used `oldestInWindow + windowMs` for every excess
   * call, so 3, 4, 5 all collided at t60 and the scheduler fired them
   * together — defeating the rate limit. This helper closes that bug for
   * sequential calls.
   *
   * **Residual race (sequential-safe, parallel-best-effort).** Two parallel
   * `start()` calls computed against the same tail before either persists
   * its draft will both pick the same slot. Strict closure requires an
   * atomic reservation primitive (a per-bucket counter doc updated via
   * `incrementIfBelow`). For now, document and accept — the typical
   * throttle workload is bursty-but-not-truly-parallel, and the bug is
   * an order of magnitude smaller than the prior "every excess on one
   * slot" defect.
   */
  async nextThrottleFireAt(
    workflowId: string,
    concurrencyKey: string,
    limit: number,
    windowMs: number,
    options?: AtomicUpdateOptions,
  ): Promise<Date> {
    const tenantOpts = {
      ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      ...(options?.bypassTenant ? { bypassTenant: true } : {}),
    };
    const tailQueued = (await this.findAll(
      {
        workflowId,
        concurrencyKey,
        status: 'draft',
        'meta.streamlineGate': 'throttle',
      },
      {
        sort: { 'scheduling.executionTime': -1 },
        limit: 1,
        lean: true,
        ...tenantOpts,
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    )) as Array<LeanWorkflowRun & { scheduling?: { executionTime: Date } }>;

    const tailTime = tailQueued[0]?.scheduling?.executionTime;
    if (tailTime) {
      // Spread within the window — each excess start gets its own slot
      // `windowMs/limit` after the tail. Steady-state this becomes the
      // canonical "1 every windowMs/limit" rate-limit smoothing.
      const slotInterval = windowMs / limit;
      return new Date(tailTime.getTime() + slotInterval);
    }

    // First excess call — fire when oldest in-window start rolls off.
    const since = new Date(Date.now() - windowMs);
    const oldest = await this.oldestStartInWindow(workflowId, concurrencyKey, since, options);
    return new Date((oldest?.getTime() ?? Date.now()) + windowMs);
  }

  /**
   * Oldest run in the throttle window — its `createdAt + windowMs` is the
   * earliest the next slot opens. Returned as a `Date` (or `null` if none).
   */
  async oldestStartInWindow(
    workflowId: string,
    concurrencyKey: string,
    since: Date,
    options?: AtomicUpdateOptions,
  ): Promise<Date | null> {
    const docs = await this.findAll(
      {
        workflowId,
        concurrencyKey,
        createdAt: { $gte: since },
        status: { $nin: ['cancelled'] },
      },
      {
        sort: { createdAt: 1 },
        limit: 1,
        select: { createdAt: 1 },
        lean: true,
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      } as Parameters<Repository<WorkflowRun>['findAll']>[1],
    );
    const first = docs[0] as { createdAt?: Date } | undefined;
    return first?.createdAt ?? null;
  }

  /**
   * Atomic trailing-edge debounce: if a pending debounce draft exists for
   * `(workflowId, concurrencyKey)`, bump its `scheduling.executionTime` to
   * `nextFireAt` and refresh `input` + `context`. Returns the bumped run, or
   * `null` if no pending draft existed (caller should create one).
   *
   * Filter is `meta.streamlineGate: 'debounce'` so a coexisting throttle
   * draft for the same key is *not* clobbered. There's at most one debounce
   * draft per bucket by construction.
   *
   * Tenant scope is preserved on every bump:
   *   - The filter is tenant-scoped via `tenantOpts` (plugin's
   *     `before:findOneAndUpdate` hook + manual filter merge).
   *   - The `$set: { context }` would otherwise overwrite the
   *     plugin-injected tenant subpath. To prevent silent tenant loss,
   *     when `options.tenantId` is provided AND `tenantField` lives under
   *     `context.*`, we re-stamp the tenant subpath in the merged context
   *     before the update is sent.
   */
  async bumpDebounceDraft<TContext = unknown>(
    workflowId: string,
    concurrencyKey: string,
    nextFireAt: Date,
    input: unknown,
    context: TContext,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun<TContext> | null> {
    const now = new Date();

    // Re-stamp tenantId on the new context if the configured tenantField
    // lives inside `context.*` — otherwise the wholesale `$set: { context }`
    // below silently strips the tenant subpath that the plugin injected on
    // the original create. (Top-level tenantFields like `meta.tenantId` are
    // unaffected because `context` doesn't overlap them.)
    const enrichedContext: TContext =
      options?.tenantId !== undefined && this.tenantField.startsWith('context.')
        ? ({
            ...(context as Record<string, unknown>),
            [this.tenantField.slice('context.'.length)]: options.tenantId,
          } as TContext)
        : context;

    return (await super.findOneAndUpdate(
      {
        workflowId,
        concurrencyKey,
        status: 'draft',
        'meta.streamlineGate': 'debounce',
      },
      {
        $set: {
          'scheduling.executionTime': nextFireAt,
          'scheduling.scheduledFor': nextFireAt.toISOString(),
          'scheduling.localTimeDisplay': nextFireAt.toISOString(),
          input,
          context: enrichedContext,
          updatedAt: now,
        },
      },
      {
        returnDocument: 'after',
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        ...(options?.bypassTenant ? { bypassTenant: true } : {}),
      },
    )) as LeanWorkflowRun<TContext> | null;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Bounded pickup read — one query. `findAll`, not the paginated `getAll`:
   * a scheduler sweep never reads a total, so `getAll`'s count round-trip was
   * paid on every pickup of every poll for nothing. Hooks still fire.
   */
  private async queryLean(
    filters: Record<string, unknown>,
    sort: string | Record<string, 1 | -1>,
    limit: number,
    options?: AtomicUpdateOptions,
  ): Promise<LeanWorkflowRun[]> {
    // `findAll` treats a non-positive limit as NO limit — an exhausted budget
    // must read nothing, not everything.
    if (limit <= 0) return [];
    return (await this.findAll(filters, {
      sort,
      limit,
      lean: true,
      ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      ...(options?.bypassTenant ? { bypassTenant: true } : {}),
    } as Parameters<Repository<WorkflowRun>['findAll']>[1])) as LeanWorkflowRun[];
  }

  private applyTenantFilter(
    filter: Record<string, unknown>,
    options: AtomicUpdateOptions | undefined,
    operation: string,
  ): Record<string, unknown> {
    if (!this.isMultiTenant || options?.bypassTenant) {
      return filter;
    }

    if (this.isStrictTenant && !options?.tenantId) {
      throw new Error(
        `[WorkflowRepository.${operation}] tenantId required in multi-tenant mode. ` +
          `Pass { tenantId } or { bypassTenant: true }.`,
      );
    }

    if (!options?.tenantId) {
      return filter;
    }

    return { ...filter, [this.tenantField]: options.tenantId };
  }
}

// ============================================================================
// Factory + default singleton
// ============================================================================

/**
 * Create a workflow repository instance.
 *
 * @example
 * // Single-tenant:
 * const repo = createWorkflowRepository();
 *
 * // Multi-tenant:
 * const repo = createWorkflowRepository({
 *   tenant: { tenantField: 'context.tenantId', required: true }
 * });
 */
export function createWorkflowRepository(
  config: WorkflowRepositoryConfig = {},
): WorkflowRunRepository {
  return new WorkflowRunRepository(config);
}

export const workflowRunRepository = createWorkflowRepository();
