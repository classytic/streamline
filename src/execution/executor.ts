import { randomUUID } from 'node:crypto';
import { RETRY, TIMING } from '../config/constants.js';
import type { WorkflowEventBus } from '../core/events.js';
import { deriveRunStatus } from '../core/status.js';
import type { StepHandler, StepState, WaitingFor, WorkflowRun } from '../core/types.js';
import { isConditionalStep, shouldSkipStep } from '../features/conditional.js';
import type { WorkflowCache } from '../storage/cache.js';
import type { WorkflowRunRepository } from '../storage/run.repository.js';
import {
  applyStepUpdates,
  buildStepUpdateOps,
  runSet,
  toPlainRun,
} from '../storage/update-builders.js';
import {
  AttemptSupersededError,
  InvalidStateError,
  NonRetriableError,
  StepNotFoundError,
  toError,
  WorkflowNotFoundError,
} from '../utils/errors.js';
import {
  calculateRetryDelay,
  guardPayloadSize,
  resolveBackoffMultiplier,
  stripUndefined,
} from '../utils/helpers.js';
import { logger } from '../utils/logger.js';
import type { WorkflowRegistry } from '../workflow/registry.js';
import { GotoSignal, StepContextImpl, WaitSignal } from './context.js';

/**
 * Cancelled is the only externally-forced terminal state.
 * 'done' and 'failed' are reached through normal execution flow.
 * We only guard against 'cancelled' to prevent race conditions where
 * a cancelled workflow gets updated by an in-flight handler.
 */
const CANCELLED_GUARD = { status: { $ne: 'cancelled' } };
/** Step-boundary writes (claim, skip) refuse an operator-paused run. */
const NOT_PAUSED = { paused: { $ne: true } };

/**
 * Filter fragment matching only while `attemptId` still owns step `stepIndex`.
 * Empty when the step carries no token (a skip, or a run from before tokens),
 * so those writes behave exactly as they always did.
 */
function ownedBy(stepIndex: number, attemptId: string | undefined): Record<string, unknown> {
  return attemptId ? { [`steps.${stepIndex}.attemptId`]: attemptId } : {};
}
/**
 * Structural equality for two persisted step-output values. Used only by the
 * output-history idempotency guard to detect a replay of the same success
 * write (same value already at the top of the ring buffer). Step outputs are
 * JSON-document values (they round-trip through the run doc), so a stable
 * JSON stringify with sorted keys is a sound, order-insensitive compare.
 */
function stableEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = (val as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return val;
  });
}

/**
 * Type-safe interface for WaitSignal data payload.
 * Used when steps call ctx.wait(), ctx.sleep(), or ctx.waitFor().
 */
interface WaitSignalData {
  /** Resume time for timer-based waits (ctx.sleep) */
  resumeAt?: Date;
  /** Event name for event-based waits (ctx.waitFor / ctx.receive) */
  eventName?: string;
  /** `'rerun'` for `ctx.receive` — delivery re-runs the step (see `WaitingFor.resume`). */
  resume?: 'rerun';
  /** Additional user-provided data */
  [key: string]: unknown;
}

/**
 * Executor for workflow steps.
 *
 * Handles step execution with support for:
 * - Conditional execution (skip steps based on conditions)
 * - Atomic claiming (prevents duplicate execution in multi-worker setups)
 * - Retry with exponential backoff
 * - Timeout handling
 * - Wait states (sleep, human input, events)
 */
export class StepExecutor<TContext = Record<string, unknown>> {
  /** Track active AbortControllers by runId for cancellation support */
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(
    private readonly registry: WorkflowRegistry<TContext>,
    private readonly repository: WorkflowRunRepository,
    private readonly eventBus: WorkflowEventBus,
    private readonly cache: WorkflowCache,
    private readonly signalStore?: import('../core/container.js').SignalStore,
    /** Ring-buffer cap for persisted stepLogs; threaded into each StepContextImpl. */
    private readonly maxStepLogs?: number,
    /** Opt-in hard cap for step output/checkpoint payload bytes; warn-only when unset. */
    private readonly maxPayloadBytes?: number,
    /** Observability-only middleware chain (v2.6). Hook errors are swallowed. */
    private readonly middleware?: ReadonlyArray<
      import('../core/types.js').StepMiddleware<TContext>
    >,
    /**
     * Generalized guard/record middleware (v2.7) for steps AND scatter tasks.
     * `before` can reject non-retriably; `after` records outcome + durationMs.
     */
    private readonly taskMiddleware?: ReadonlyArray<import('../core/types.js').TaskMiddleware>,
    /**
     * The engine has compensation handlers: a step failure then writes
     * `compensationDue` in the SAME update as `failed`, so a crash before the
     * saga is entered leaves a marker the scheduler sweeps.
     */
    private readonly compensates = false,
    /** How often a running step writes its heartbeat (`scheduler.heartbeatInterval`). */
    private readonly heartbeatIntervalMs: number = TIMING.HEARTBEAT_INTERVAL_MS,
  ) {}

  /**
   * Run the `before` guards of the task-middleware chain (v2.7) for a step or
   * scatter task. Returns the FIRST `{ allow: false }` reason, or `undefined`
   * when every guard allows (or no middleware is configured). A guard that
   * THROWS is treated as a rejection carrying its message — fail-closed, since
   * a guard is a policy gate (unlike observability middleware, which swallows).
   */
  async runTaskBefore(
    info: import('../core/types.js').TaskHookContext,
  ): Promise<{ rejected: false } | { rejected: true; reason?: string }> {
    if (!this.taskMiddleware?.length) return { rejected: false };
    for (const mw of this.taskMiddleware) {
      if (!mw.before) continue;
      let result: import('../core/types.js').TaskGuardResult;
      try {
        result = await mw.before(info);
      } catch (err) {
        return { rejected: true, reason: toError(err).message };
      }
      if (!result.allow) {
        return {
          rejected: true,
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
        };
      }
    }
    return { rejected: false };
  }

  /**
   * Run the `after` recording hooks of the task-middleware chain (v2.7). Errors
   * thrown by `after` are logged and SWALLOWED — recording is best-effort and
   * must never fail a step/task.
   */
  async runTaskAfter(
    info: import('../core/types.js').TaskHookContext & {
      result?: unknown;
      error?: unknown;
      durationMs: number;
    },
  ): Promise<void> {
    if (!this.taskMiddleware?.length) return;
    for (const mw of this.taskMiddleware) {
      if (!mw.after) continue;
      try {
        await mw.after(info);
      } catch (err) {
        logger.warn('[streamline] taskMiddleware after hook threw — ignored', {
          runId: info.runId,
          stepId: info.stepId,
          ...(info.taskKey !== undefined ? { taskKey: info.taskKey } : {}),
          error: String(err),
        });
      }
    }
  }

  /** Whether any task-middleware is configured (context uses this to gate scatter hooks). */
  get hasTaskMiddleware(): boolean {
    return !!this.taskMiddleware?.length;
  }

  /**
   * Best-effort tenant id for the task-middleware `TaskHookContext` (v2.7).
   * Reads the repository's configured `tenantField` (default `context.tenantId`)
   * off the run. Returns `undefined` when absent — the field is optional.
   */
  private readTenantId(run: WorkflowRun<TContext>): string | undefined {
    const field = (this.repository as { tenantField?: string }).tenantField ?? 'context.tenantId';
    const parts = field.split('.');
    let cursor: unknown = run;
    for (const p of parts) {
      if (cursor && typeof cursor === 'object' && p in (cursor as Record<string, unknown>)) {
        cursor = (cursor as Record<string, unknown>)[p];
      } else {
        return undefined;
      }
    }
    return typeof cursor === 'string' ? cursor : undefined;
  }

  /**
   * Run one middleware hook across the chain, in registration order.
   * Observability-only contract: a hook that throws is logged and SWALLOWED —
   * middleware can never veto, fail, or suspend a step.
   */
  private async runMiddlewareHook<K extends 'beforeStep' | 'afterStep' | 'onStepError' | 'onWait'>(
    hook: K,
    payload: Parameters<NonNullable<import('../core/types.js').StepMiddleware<TContext>[K]>>[0],
  ): Promise<void> {
    if (!this.middleware?.length) return;
    for (const mw of this.middleware) {
      const fn = mw[hook] as ((p: typeof payload) => void | Promise<void>) | undefined;
      if (!fn) continue;
      try {
        await fn(payload);
      } catch (err) {
        logger.warn(`Step middleware "${mw.name ?? 'anonymous'}" ${hook} hook threw — ignored`, {
          runId: (payload as { runId: string }).runId,
          stepId: (payload as { stepId: string }).stepId,
          error: String(err),
        });
      }
    }
  }

  /**
   * Abort any in-flight step execution for a workflow.
   * Called by engine.cancel() to stop long-running handlers.
   *
   * Immediate for handlers in THIS process. A handler on another worker learns
   * from its cancel-guarded heartbeat (within one heartbeat interval), and DB
   * guards refuse its writes meanwhile, so the run stays cancelled.
   */
  abortWorkflow(runId: string): void {
    const controller = this.activeControllers.get(runId);
    if (controller) {
      controller.abort(new Error('Workflow cancelled'));
      this.activeControllers.delete(runId);
    }
  }

  /**
   * Register a non-step controller (the saga's compensation walk) so
   * `abortWorkflow` / `abortAll` reach it too. Returns the untrack function.
   */
  trackAbort(runId: string, controller: AbortController): () => void {
    this.activeControllers.set(runId, controller);
    return () => {
      if (this.activeControllers.get(runId) === controller) this.activeControllers.delete(runId);
    };
  }

  /** Abort all in-flight step executions. Called by engine.shutdown(). */
  abortAll(): void {
    for (const [runId, controller] of this.activeControllers) {
      controller.abort(new Error('Engine shutdown'));
      this.activeControllers.delete(runId);
    }
  }

  // ============ Helper Methods ============

  /**
   * Find a step by ID in a workflow run, throwing if not found
   */
  private findStepOrThrow(
    run: WorkflowRun<TContext>,
    stepId: string,
  ): { step: StepState; index: number } {
    const index = run.steps.findIndex((s) => s.stepId === stepId);
    if (index === -1) {
      const availableSteps = run.steps.map((s) => s.stepId);
      throw new StepNotFoundError(stepId, run.workflowId, availableSteps);
    }
    return { step: run.steps[index], index };
  }

  /**
   * Check if step should be skipped due to conditions.
   * Returns updated run if skipped, null otherwise.
   */
  private async checkConditionalSkip(
    run: WorkflowRun<TContext>,
    stepId: string,
    step: import('../core/types.js').Step,
  ): Promise<WorkflowRun<TContext> | null> {
    if (!isConditionalStep(step)) {
      return null;
    }

    const skip = await shouldSkipStep(step, run.context, run);
    if (!skip) {
      return null;
    }

    return this.skipStep(run, stepId, { emitSkipped: true, advance: true });
  }

  /**
   * Mark a step `skipped`, optionally emit `step:skipped`, and optionally
   * advance to the next step. Used by conditional skip (emit + advance) and
   * by `handleGoto` (emit `step:completed` itself, no advance — the goto
   * handler sets `currentStepId` manually).
   *
   * Consolidates the "step is done without success" shape: `status: skipped`,
   * `completedAt/endedAt` set, `durationMs: 0`. Every future addition (e.g.
   * a new terminal transition) goes here, not at each call site.
   */
  private async skipStep(
    run: WorkflowRun<TContext>,
    stepId: string,
    options: { emitSkipped?: boolean; advance?: boolean } = {},
  ): Promise<WorkflowRun<TContext>> {
    const skippedAt = new Date();
    const skipped = await this.updateStepState(
      run,
      stepId,
      { status: 'skipped', completedAt: skippedAt, endedAt: skippedAt, durationMs: 0 },
      undefined,
      // A skip crosses a step boundary like a claim does: a paused run stops here.
      NOT_PAUSED,
    );
    if (skipped.paused) return skipped;
    if (options.emitSkipped) {
      this.eventBus.emit('step:skipped', { runId: skipped._id, stepId });
    }
    return options.advance ? this.moveToNextStep(skipped) : skipped;
  }

  /**
   * Check if step is waiting for retry backoff.
   * Returns updated run if waiting, null otherwise.
   */
  private async checkRetryBackoff(
    run: WorkflowRun<TContext>,
    currentStepState: StepState,
  ): Promise<WorkflowRun<TContext> | null> {
    if (!currentStepState.retryAfter || new Date() >= currentStepState.retryAfter) {
      return null;
    }

    // Too early to retry - ensure workflow is waiting so scheduler handles it
    if (run.status !== 'waiting') {
      const result = await this.repository.updateOne(
        { _id: run._id, ...CANCELLED_GUARD },
        runSet({ status: 'waiting' }),
        { bypassTenant: true },
      );
      // Only update in-memory if DB accepted the update
      if (result.modifiedCount > 0) {
        run.status = 'waiting';
        run.updatedAt = new Date();
      } else {
        // DB rejected update (workflow cancelled) - invalidate cache for consistency
        this.cache.delete(run._id);
      }
    }
    return run;
  }

  /**
   * Check if step is already running by another worker.
   * Returns refreshed run if already running, null otherwise.
   */
  private async checkAlreadyRunning(
    run: WorkflowRun<TContext>,
    currentStepState: StepState,
  ): Promise<WorkflowRun<TContext> | null> {
    if (currentStepState.status !== 'running') {
      return null;
    }

    // Refresh from DB to get latest state (worker may have already completed it)
    const refreshed = await this.repository.getById(run._id);
    if (!refreshed) {
      throw new WorkflowNotFoundError(run._id);
    }
    return refreshed as WorkflowRun<TContext>;
  }

  /**
   * Main execution method for a single step.
   * Orchestrates conditional checks, atomic claiming, and handler execution.
   */
  async executeStep(run: WorkflowRun<TContext>): Promise<WorkflowRun<TContext>> {
    const stepId = run.currentStepId;
    if (!stepId) {
      throw new InvalidStateError('execute step', run.status, ['running'], { runId: run._id });
    }

    const step = this.registry.getStep(stepId);
    const handler = this.registry.getHandler(stepId);

    if (!step || !handler) {
      const availableSteps = this.registry.definition.steps.map((s) => s.id);
      throw new StepNotFoundError(stepId, run.workflowId, availableSteps);
    }

    // 1. Check conditional skip
    const skippedRun = await this.checkConditionalSkip(run, stepId, step);
    if (skippedRun) return skippedRun;

    // 2. Check retry backoff
    const { step: currentStepState } = this.findStepOrThrow(run, stepId);
    const waitingRun = await this.checkRetryBackoff(run, currentStepState);
    if (waitingRun) return waitingRun;

    // 3. Check if already running
    const runningRun = await this.checkAlreadyRunning(run, currentStepState);
    if (runningRun) return runningRun;

    // 4. Claim step for execution (atomic)
    const claimedRun = await this.claimStepExecution(run, stepId, currentStepState);
    if (!claimedRun) {
      // Another worker claimed it - refresh and return
      const refreshed = await this.repository.getById(run._id);
      if (!refreshed) throw new WorkflowNotFoundError(run._id);
      return refreshed as WorkflowRun<TContext>;
    }

    // 5. Execute the step handler
    return await this.executeStepHandler(claimedRun, stepId, step, handler);
  }

  /**
   * Atomically claim a step for execution.
   * Uses MongoDB atomic update to prevent duplicate execution in multi-worker setups.
   * Returns updated run if claim succeeded, null if another worker claimed it.
   */
  private async claimStepExecution(
    run: WorkflowRun<TContext>,
    stepId: string,
    currentStepState: StepState,
  ): Promise<WorkflowRun<TContext> | null> {
    const stepIndex = run.steps.findIndex((s) => s.stepId === stepId);
    if (stepIndex === -1) {
      const availableSteps = this.registry.definition.steps.map((s) => s.id);
      throw new StepNotFoundError(stepId, run.workflowId, availableSteps);
    }

    const newAttempts = currentStepState.attempts + 1;
    const now = new Date();
    // This attempt's ownership token — every later write it makes requires it.
    const attemptId = randomUUID();

    // Atomic claim with conditional filter (includes cancellation guard). It
    // writes everything the claimed state needs (run status included), so the
    // in-memory mirror below needs no second round-trip.
    const claimResult = await this.repository.updateOne(
      {
        _id: run._id,
        ...CANCELLED_GUARD,
        // Operator pause takes effect at the step boundary — this claim. A
        // refusal falls back to the read below, which carries `paused`, and the
        // engine stops on "no progress". (This replaced a full-run read per step.)
        ...NOT_PAUSED,
        [`steps.${stepIndex}.status`]: { $in: ['pending', 'failed'] },
        $or: [
          { [`steps.${stepIndex}.retryAfter`]: { $exists: false } },
          { [`steps.${stepIndex}.retryAfter`]: { $lte: now } },
        ],
      },
      {
        $set: {
          [`steps.${stepIndex}.status`]: 'running',
          [`steps.${stepIndex}.startedAt`]: now,
          [`steps.${stepIndex}.attempts`]: newAttempts,
          [`steps.${stepIndex}.attemptId`]: attemptId,
          status: 'running',
          lastHeartbeat: now,
          updatedAt: now,
        },
        $unset: {
          [`steps.${stepIndex}.error`]: '',
          [`steps.${stepIndex}.waitingFor`]: '',
          [`steps.${stepIndex}.retryAfter`]: '',
        },
      },
      { bypassTenant: true },
    );

    if (claimResult.modifiedCount === 0) {
      return null; // Another worker claimed it
    }

    run = toPlainRun(run);
    run.steps = applyStepUpdates(stepId, run.steps, {
      status: 'running',
      startedAt: now,
      attempts: newAttempts,
      attemptId,
      error: undefined,
      waitingFor: undefined,
      retryAfter: undefined,
    });
    run.status = 'running';
    run.updatedAt = now;
    run.lastHeartbeat = now;

    this.eventBus.emit('step:started', { runId: run._id, stepId });
    return run;
  }

  /**
   * Execute the step handler and handle the result.
   * Handles success, wait signals, and failures.
   */
  private async executeStepHandler(
    run: WorkflowRun<TContext>,
    stepId: string,
    step: import('../core/types.js').Step,
    handler: StepHandler<unknown, TContext>,
  ): Promise<WorkflowRun<TContext>> {
    const abortController = new AbortController();

    // Register controller for cancellation support
    this.activeControllers.set(run._id, abortController);

    const { index: stepIndex, step: stepState } = this.findStepOrThrow(run, stepId);
    const owner = { stepId, filter: ownedBy(stepIndex, stepState.attemptId) };

    // Facts for the generalized task-middleware (v2.7). `taskKey` is absent at
    // the STEP level (set only for scatter sub-tasks). `tenantId` is read from
    // the configured tenant field on the run context when present.
    const tenantId = this.readTenantId(run);
    const taskInfo: import('../core/types.js').TaskHookContext = {
      runId: run._id,
      workflowId: run.workflowId,
      stepId,
      attempt: stepState.attempts,
      ...(tenantId !== undefined ? { tenantId } : {}),
    };
    const taskStartedAt = Date.now();

    // Per-scatter-task hooks (v2.7) — only supplied when task-middleware exists,
    // so the default scatter path stays untouched. Each scatter task reuses the
    // step's attempt/tenant and stamps its own `taskKey`.
    const taskHooks = this.hasTaskMiddleware
      ? {
          workflowId: run.workflowId,
          ...(tenantId !== undefined ? { tenantId } : {}),
          before: (taskKey: string) =>
            this.runTaskBefore({ ...taskInfo, taskKey }).then((r) =>
              r.rejected
                ? { rejected: true, ...(r.reason !== undefined ? { reason: r.reason } : {}) }
                : { rejected: false },
            ),
          after: (
            taskKey: string,
            outcome: { result?: unknown; error?: unknown; durationMs: number },
          ) => this.runTaskAfter({ ...taskInfo, taskKey, ...outcome }),
        }
      : undefined;

    const ctx = new StepContextImpl(
      run._id,
      stepId,
      run.context,
      run.input,
      stepState.attempts,
      run,
      this.repository,
      this.eventBus,
      abortController.signal,
      this.signalStore,
      this.maxStepLogs,
      this.maxPayloadBytes,
      taskHooks,
      owner.filter,
    );

    // Read-only facts every middleware hook receives. Computed once.
    const middlewareInfo = {
      runId: run._id,
      workflowId: run.workflowId,
      stepId,
      attempt: stepState.attempts,
      context: run.context,
    };

    try {
      await this.runMiddlewareHook('beforeStep', middlewareInfo);

      // Generalized guard (v2.7): a `before` rejection fails the step
      // NON-retriably with the supplied reason (routes through handleFailure,
      // which honors `retriable: false`).
      const guard = await this.runTaskBefore(taskInfo);
      if (guard.rejected) {
        throw new NonRetriableError(guard.reason ?? `Step "${stepId}" rejected by task guard`);
      }

      // Persisted (and mirrored) without `undefined` keys — the driver would
      // store them as `null`, and the output must read back as it was written.
      const output = stripUndefined(
        await this.executeWithTimeout(
          handler,
          ctx,
          step.timeout || this.registry.definition.defaults?.timeout,
          run._id,
          abortController,
          owner,
        ),
      );

      // Inline-payload guard: warn over 1MB, throw NON-retriable past the
      // opt-in hard cap. Throwing here routes through handleFailure below,
      // so the step fails cleanly instead of dying at Mongo's 16MB BSON cap.
      guardPayloadSize('output', output, {
        runId: run._id,
        stepId,
        ...(this.maxPayloadBytes !== undefined && { maxPayloadBytes: this.maxPayloadBytes }),
      });

      // Success - update step with timing metrics
      const completedAt = new Date();
      const stepStartedAt = run.steps.find((s) => s.stepId === stepId)?.startedAt;
      const durationMs = stepStartedAt
        ? completedAt.getTime() - new Date(stepStartedAt).getTime()
        : undefined;
      // ONE write: the step's result AND the run's advance (or completion).
      // Two writes cost a round-trip per step and left a crash window where
      // the run sat `running` at a step that was already done.
      run = await this.updateStepState(
        run,
        stepId,
        {
          status: 'done',
          completedAt,
          endedAt: completedAt,
          durationMs,
          output,
          error: undefined,
          waitingFor: undefined,
          retryAfter: undefined,
        },
        this.advanceFields(stepId, output),
      );

      // After the durable success write — output + timing are final.
      await this.runMiddlewareHook('afterStep', { ...middlewareInfo, output, durationMs });

      // Generalized `after` recording hook (v2.7) — success outcome.
      await this.runTaskAfter({
        ...taskInfo,
        result: output,
        durationMs: Date.now() - taskStartedAt,
      });

      this.eventBus.emit('step:completed', { runId: run._id, stepId, data: output });
      // Durable-state-before-emit: the write above already persisted `done`.
      if (run.status === 'done') {
        this.eventBus.emit('workflow:completed', { runId: run._id, data: run.output });
      }
      return run;
    } catch (error) {
      // Generalized `after` recording hook (v2.7) — error outcome. WaitSignal /
      // GotoSignal are control flow, not failures, so skip them.
      if (!(error instanceof WaitSignal) && !(error instanceof GotoSignal)) {
        await this.runTaskAfter({
          ...taskInfo,
          error,
          durationMs: Date.now() - taskStartedAt,
        });
      }
      if (error instanceof WaitSignal) {
        await this.runMiddlewareHook('onWait', {
          ...middlewareInfo,
          waitType: error.type,
          reason: error.reason,
        });
        return await this.handleWait(run, stepId, error);
      } else if (error instanceof GotoSignal) {
        try {
          return await this.handleGoto(run, stepId, error.targetStepId);
        } catch (gotoError) {
          // Goto to invalid target → treat as step failure
          return await this.handleFailure(run, stepId, gotoError as Error);
        }
      } else if (error instanceof InvalidStateError) {
        // Workflow was cancelled - don't treat as retriable failure, just rethrow
        throw error;
      } else {
        await this.runMiddlewareHook('onStepError', {
          ...middlewareInfo,
          error: toError(error),
        });
        return await this.handleFailure(run, stepId, error as Error);
      }
    } finally {
      // Flush buffered logs to DB in a single write (avoids N+1).
      // Fire-and-forget by design — a log-flush failure must not fail the
      // step — but warn so dropped step logs are diagnosable.
      ctx.flushLogs().catch((err: unknown) => {
        logger.warn('[streamline] step log flush failed — buffered ctx.log entries dropped', {
          runId: run._id,
          stepId,
          error: toError(err).message,
        });
      });
      // Always flush the FINAL reported progress (v2.7) — coalesced snapshots
      // inside the throttle window would otherwise be lost. AWAITED so the
      // durable `lastProgress` is committed before the step returns (a caller
      // reading `getStepProgress` right after must see the final value).
      // Progress is advisory, so swallow failures.
      await ctx.flushProgress().catch(() => {});
      // Unregister controller when step completes (success, failure, or wait)
      this.activeControllers.delete(run._id);
    }
  }

  private async executeWithTimeout<T>(
    handler: StepHandler<T, TContext>,
    ctx: StepContextImpl<TContext>,
    timeout?: number,
    runId?: string,
    abortController?: AbortController,
    owner?: { stepId: string; filter: Record<string, unknown> },
  ): Promise<T> {
    // Start periodic heartbeat to prevent long-running steps from being marked stale
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let timeoutHandle: NodeJS.Timeout | undefined;

    if (runId) {
      let consecutiveHeartbeatFailures = 0;
      let heartbeatInFlight = false;
      const ownerFilter = owner?.filter ?? {};
      const writeHeartbeat = async () => {
        // Owned, cancel-guarded heartbeat: once recovery re-claims the step or
        // the run is cancelled (from ANY process), it matches nothing — it must
        // not keep the run looking alive, and the handler should stop.
        const result = await this.repository.updateOne(
          { _id: runId, ...CANCELLED_GUARD, ...ownerFilter },
          { lastHeartbeat: new Date() },
          { bypassTenant: true }, // Internal operation - already scoped by _id
        );
        if (result.modifiedCount > 0 || abortController?.signal.aborted) return;
        // Not a heartbeat FAILURE (no retry/count) — say which it was.
        const current = await this.repository.getById(runId);
        if (current?.status === 'cancelled') {
          abortController?.abort(
            new InvalidStateError('execute step', 'cancelled', ['running'], {
              runId,
              ...(owner ? { stepId: owner.stepId } : {}),
            }),
          );
        } else if (owner && Object.keys(ownerFilter).length > 0) {
          abortController?.abort(new AttemptSupersededError(runId, owner.stepId));
        }
      };
      heartbeatTimer = setInterval(async () => {
        // A slow/hung previous write must not pile up overlapping ticks —
        // each stalled write would otherwise inflate the failure count and
        // hammer a degraded DB with concurrent updates.
        if (heartbeatInFlight) return;
        heartbeatInFlight = true;
        try {
          try {
            await writeHeartbeat();
          } catch (firstError) {
            // One brief in-tick retry rides out transient blips (socket
            // reset, stepdown election) without consuming a failure count —
            // a single isolated write error should never move a step closer
            // to the abort threshold.
            if (abortController?.signal.aborted) throw firstError;
            // Delay scales with the interval (1s at the default 30s cadence)
            // so the retry never starves the failure counter when the
            // interval is tuned down.
            const retryDelayMs = Math.min(1_000, Math.max(10, this.heartbeatIntervalMs / 2));
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            await writeHeartbeat();
          }
          consecutiveHeartbeatFailures = 0;
        } catch (error) {
          consecutiveHeartbeatFailures++;
          const overThreshold =
            consecutiveHeartbeatFailures >= TIMING.HEARTBEAT_FAILURE_ABORT_THRESHOLD;

          // Emit warning so operators can monitor heartbeat health.
          this.eventBus.emit('engine:error', {
            runId,
            error: toError(error),
            context: overThreshold
              ? 'heartbeat-abort'
              : consecutiveHeartbeatFailures >= 3
                ? 'heartbeat-critical'
                : 'heartbeat-warning',
          });

          // Backpressure: once heartbeats have failed this many times in a
          // row, the stale detector is the next thing to notice — and it will
          // re-claim the run on another worker, producing a double-execution
          // hazard. Cancel the step locally so we exit cleanly before that.
          if (overThreshold && abortController && !abortController.signal.aborted) {
            abortController.abort(
              new Error(
                `Heartbeat failed ${consecutiveHeartbeatFailures} consecutive times — aborting step to prevent double execution`,
              ),
            );
          }
        } finally {
          heartbeatInFlight = false;
        }
      }, this.heartbeatIntervalMs);
    }

    const cleanup = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    };

    // The attempt ends when the handler settles OR its signal aborts (cancel,
    // superseded by recovery, timeout, heartbeat backpressure). A handler that
    // ignores `ctx.signal` keeps running — JS cannot stop it — but nobody waits
    // for it any more: before, `execute()` after `cancel()` blocked until such a
    // handler returned on its own. Its late writes are refused by the cancel /
    // ownership guards; its late rejection is swallowed here.
    const running = Promise.resolve().then(() => handler(ctx));
    running.catch(() => {});
    const contenders: Promise<T>[] = [running];
    let onAbort: (() => void) | undefined;
    if (abortController) {
      const { signal } = abortController;
      contenders.push(
        new Promise<T>((_, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('Step aborted'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }
    if (timeout) {
      contenders.push(
        new Promise<T>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            // Abort the signal to cancel any operations using it
            if (abortController) {
              abortController.abort(new Error(`Step timeout after ${timeout}ms`));
            }
            reject(new Error(`Step timeout after ${timeout}ms`));
          }, timeout);
        }),
      );
    }

    try {
      const result = contenders.length === 1 ? await running : await Promise.race(contenders);
      cleanup();
      if (onAbort) abortController?.signal.removeEventListener('abort', onAbort);
      return result;
    } catch (error) {
      cleanup();
      if (onAbort) abortController?.signal.removeEventListener('abort', onAbort);
      // Abort if not already aborted (e.g., handler threw before timeout)
      if (abortController && !abortController.signal.aborted) {
        abortController.abort(error);
      }
      throw error;
    }
  }

  /**
   * Handle a wait signal from a step handler.
   * Updates step state to waiting and emits events.
   */
  private async handleWait(
    run: WorkflowRun<TContext>,
    stepId: string,
    signal: WaitSignal,
  ): Promise<WorkflowRun<TContext>> {
    const signalData = signal.data as WaitSignalData | undefined;

    // childWorkflow / branchJoin waits are reclaimed by the scheduler's
    // reconciliation sweeps, which only match when
    // `waitingFor.nextReconcileAt <= now`. The handlers stamp that field, but
    // if the process crashes BETWEEN this wait-write and the handler running,
    // nextReconcileAt would never be set and the run would dead-wait forever
    // (no sweep ever matches it). Stamp an initial `now` so the run is always
    // reclaimable even if its handler never ran. Other wait types (timer/event/
    // human/webhook) are woken by their own mechanisms and don't need this.
    const needsReconcileSeed = signal.type === 'childWorkflow' || signal.type === 'branchJoin';
    // Stripped as a whole: the absent optional fields below (and any undefined
    // in the caller's `ctx.wait(reason, data)`) must not persist as `null`.
    const waitingFor: WaitingFor = stripUndefined({
      type: signal.type,
      reason: signal.reason,
      resumeAt: signalData?.resumeAt,
      // Promote a caller-provided deadline (`ctx.wait(reason, { expiresAt })`)
      // to a first-class field so the scheduler's expiry sweep can match it
      // by `waitingFor.expiresAt <= now`. Only meaningful for human/webhook
      // waits; harmless on others (the sweep filters on type).
      expiresAt: signalData?.expiresAt as Date | undefined,
      eventName: signalData?.eventName,
      // `ctx.receive` — delivery re-runs the step instead of completing it.
      ...(signalData?.resume === 'rerun' ? { resume: 'rerun' as const } : {}),
      data: signal.data,
      ...(needsReconcileSeed ? { nextReconcileAt: new Date() } : {}),
    });
    const stepState = await this.updateStepState(run, stepId, { status: 'waiting', waitingFor });

    this.eventBus.emit('step:waiting', { runId: run._id, stepId, data: signal.data });
    this.eventBus.emit('workflow:waiting', { runId: run._id, data: signal.data });

    return stepState;
  }

  /**
   * Handle step failure with retry logic.
   * Implements exponential backoff with jitter for retries.
   * If all retries exhausted, marks step as failed.
   */
  private async handleFailure(
    run: WorkflowRun<TContext>,
    stepId: string,
    error: Error,
  ): Promise<WorkflowRun<TContext>> {
    const step = this.registry.getStep(stepId);
    const { step: stepState } = this.findStepOrThrow(run, stepId);
    const maxRetries = step?.retries ?? this.registry.definition.defaults?.retries ?? 3;

    // Check if error has retriable flag set to false (user explicitly disabled retries)
    // Guard against null/non-object thrown values
    const errorWithRetriable =
      error != null && typeof error === 'object'
        ? (error as Error & { retriable?: boolean })
        : null;
    const isRetriable = errorWithRetriable?.retriable !== false;

    // Check if we can retry (attempts is already incremented in executeStep)
    if (isRetriable && stepState.attempts < maxRetries) {
      // Resolve per-step retry config (step > workflow defaults > system defaults)
      const defaults = this.registry.definition.defaults;
      const baseDelay = step?.retryDelay ?? defaults?.retryDelay ?? TIMING.RETRY_BASE_DELAY_MS;
      const backoffConfig = step?.retryBackoff ?? defaults?.retryBackoff;
      const multiplier = resolveBackoffMultiplier(backoffConfig, TIMING.RETRY_MULTIPLIER);

      // Calculate backoff with jitter to prevent thundering herd
      const delayMs = calculateRetryDelay(
        baseDelay,
        stepState.attempts - 1,
        multiplier,
        TIMING.MAX_RETRY_DELAY_MS,
        RETRY.JITTER_FACTOR,
      );
      const retryAfter = new Date(Date.now() + delayMs);

      // Set step to pending with retry info AND workflow to waiting
      // This allows scheduler to pick it up for retry
      // Note: Retries use retryAfter field, NOT waitingFor (which is for sleep/wait)
      const stepIndex = run.steps.findIndex((s) => s.stepId === stepId);
      const retryResult = await this.repository.updateOne(
        { _id: run._id, ...CANCELLED_GUARD, ...ownedBy(stepIndex, stepState.attemptId) },
        {
          $set: {
            status: 'waiting', // Workflow waits for retry timer
            updatedAt: new Date(),
            [`steps.${stepIndex}.status`]: 'pending',
            [`steps.${stepIndex}.retryAfter`]: retryAfter,
            [`steps.${stepIndex}.error`]: {
              message: error.message,
              retriable: true,
              stack: error.stack,
            },
          },
          $unset: {
            [`steps.${stepIndex}.waitingFor`]: '', // Clear any previous waitingFor
          },
        },
        { bypassTenant: true },
      );

      // Only update in-memory and emit events if DB accepted the update
      if (retryResult.modifiedCount > 0) {
        run.status = 'waiting';
        run.steps[stepIndex].status = 'pending';
        run.steps[stepIndex].retryAfter = retryAfter;
        run.steps[stepIndex].error = {
          message: error.message,
          retriable: true,
          stack: error.stack,
        };
        run.steps[stepIndex] = { ...run.steps[stepIndex], waitingFor: undefined };

        this.eventBus.emit('step:retry-scheduled', {
          runId: run._id,
          stepId,
          attempt: stepState.attempts,
          maxRetries,
          retryAfter,
        });
      } else {
        // DB rejected the retry: cancelled (return as before) or superseded
        // (throw — a recovered attempt owns the step now).
        this.cache.delete(run._id);
        const current = await this.repository.getById(run._id);
        if (current?.status !== 'cancelled' && stepState.attemptId) {
          throw new AttemptSupersededError(run._id, stepId);
        }
      }

      return run;
    }

    const safeError = toError(error);
    const failedAt = new Date();
    const failStartedAt = stepState.startedAt;
    const failDurationMs = failStartedAt
      ? failedAt.getTime() - new Date(failStartedAt).getTime()
      : undefined;
    const failedRun = await this.updateStepState(
      run,
      stepId,
      {
        status: 'failed',
        completedAt: failedAt,
        endedAt: failedAt,
        durationMs: failDurationMs,
        error: {
          message: safeError.message,
          code: (safeError as Error & { code?: string }).code,
          retriable: false,
          stack: safeError.stack,
        },
      },
      this.compensates ? { compensationDue: true } : undefined,
    );

    this.eventBus.emit('step:failed', { runId: run._id, stepId, error: safeError });
    this.eventBus.emit('workflow:failed', { runId: run._id, error: safeError });

    return failedRun;
  }

  /**
   * Resolve the opt-in output-history ring depth for a step.
   * Step-level config wins over workflow defaults; 0/undefined ⇒ disabled.
   */
  private resolveHistoryKeep(stepId: string): number {
    const step = this.registry.getStep(stepId);
    const keep =
      step?.outputHistory?.keep ?? this.registry.definition.defaults?.outputHistory?.keep ?? 0;
    return keep > 0 ? keep : 0;
  }

  /**
   * Decide whether the PRIOR committed output of a step should be archived as
   * a history version on THIS success-transition write, and build the version.
   *
   * Capture is anchored to the rerun/rewind transition (verifier-mandated):
   * a version is pushed only when a step that previously committed a real,
   * non-`__checkpoint` output (preserved through the rewind/goto reset for
   * history-enabled steps) re-succeeds. An idempotency guard refuses to
   * re-archive the value already at the top of the buffer, closing the
   * done-then-crash-before-moveToNextStep double-push window.
   *
   * Returns `undefined` when nothing should be pushed (feature disabled, no
   * genuine prior generation, sentinel/intermediate output, or duplicate).
   */
  private buildHistoryPush(
    priorStep: StepState | undefined,
    updates: Partial<StepState>,
    keep: number,
  ): import('../storage/update-builders.js').OutputHistoryPush | undefined {
    // Only on the success write (status → done), and only when enabled.
    if (keep <= 0 || updates.status !== 'done') return undefined;
    if (!priorStep) return undefined;

    // There must be a genuine PRIOR committed output occupying the slot. This
    // is the rerun/rewind discriminator: a FIRST forward success has no prior
    // output (the step was just claimed `running` with the slot empty), so it
    // archives nothing. A re-success after rewind/goto/rerun DOES — because
    // the reset paths deliberately PRESERVE the prior `output` (+ history) when
    // the feature is enabled, so the prior committed generation is still in the
    // slot at re-success time.
    if (priorStep.output === undefined) return undefined;
    if (!Object.hasOwn(priorStep, 'output')) return undefined;

    const priorOutput = priorStep.output;
    // Never archive a checkpoint/scatter sentinel as a "prior output".
    if (
      priorOutput !== null &&
      typeof priorOutput === 'object' &&
      '__checkpoint' in (priorOutput as Record<string, unknown>)
    ) {
      return undefined;
    }

    const history = priorStep.outputHistory ?? [];
    const top = history[history.length - 1];
    // Idempotency: refuse to archive a generation already sitting at the top
    // of the buffer. The `attempts` counter resets on rewind so it cannot
    // identify a generation across reruns; instead we compare the value being
    // archived against the most-recent archived value. A genuine new rerun
    // archives a DIFFERENT prior generation than the last one captured; a
    // replay of the same success write would try to re-archive the value
    // already at the top (the done-then-crash-before-moveToNextStep window),
    // which this skips. Outputs are JSON-document values, so a structural
    // compare is sound and matches what a crash-recovery reload would see.
    if (top !== undefined && stableEqual(top.output, priorOutput)) {
      return undefined;
    }

    const nextVersion = (top?.version ?? 0) + 1;
    return {
      version: {
        version: nextVersion,
        output: stripUndefined(priorOutput),
        at: new Date(),
        attempt: priorStep.attempts,
      },
      keep,
    };
  }

  /**
   * Update a step's state and derive new workflow status.
   * Atomically updates both in-memory and database state.
   */
  private async updateStepState(
    run: WorkflowRun<TContext>,
    stepId: string,
    updates: Partial<StepState>,
    /** Run-level fields written in the same atomic update. */
    runFields?: Partial<WorkflowRun<TContext>>,
    /**
     * Extra filter for this write. With {@link NOT_PAUSED}, a refusal because
     * the run was paused returns the fresh paused run instead of throwing.
     */
    guard?: Record<string, unknown>,
  ): Promise<WorkflowRun<TContext>> {
    // Convert Mongoose document to plain object if needed
    run = toPlainRun(run);

    const { index: stepIndex, step: priorStep } = this.findStepOrThrow(run, stepId);

    // Snapshot the PRIOR committed output BEFORE applyStepUpdates overwrites
    // it, then decide whether this success-transition archives a version.
    const historyPush = this.buildHistoryPush(priorStep, updates, this.resolveHistoryKeep(stepId));

    // Apply updates to in-memory state (once — reused for status derivation).
    // The in-memory mirror replicates the SAME $push + $slice ring.
    const updatedSteps = applyStepUpdates(stepId, run.steps, updates, historyPush);
    const newStatus = deriveRunStatus({ ...run, steps: updatedSteps });
    const updateOps = buildStepUpdateOps(stepIndex, updates, {
      includeStatus: newStatus,
      ...(historyPush ? { historyPush } : {}),
    });
    if (runFields) Object.assign(updateOps.$set, runFields);

    // Execute atomic update via repository. Rejected when the run was cancelled
    // or — for an executing attempt — when that attempt no longer owns the step.
    const result = await this.repository.updateOne(
      { _id: run._id, ...CANCELLED_GUARD, ...ownedBy(stepIndex, priorStep.attemptId), ...guard },
      updateOps,
      { bypassTenant: true },
    );

    if (result.modifiedCount === 0) {
      this.cache.delete(run._id); // Force re-fetch on next access
      if (guard === NOT_PAUSED) {
        const fresh = await this.repository.getById(run._id);
        if (fresh?.paused) return fresh as WorkflowRun<TContext>;
      }
      await this.throwIfRefused(run._id, stepId, priorStep.attemptId, 'update step');
    }

    // Mirrored only after the write: `run` may be the cached object `get()` serves,
    // and a reader that saw `waiting` before the DB did would lose its resume CAS.
    // Pinned by test/integration/wait-resume-visibility.test.ts.
    run.steps = updatedSteps;
    run.updatedAt = new Date();
    run.status = newStatus;
    if (runFields) Object.assign(run, runFields);

    return run;
  }

  /**
   * A guarded write matched nothing — say why. Cancelled keeps its historic
   * error; an attempt that lost ownership gets `AttemptSupersededError`. Both
   * are `InvalidStateError`s, so the engine stops and re-reads instead of
   * counting a failure. An unowned write that matched nothing stays silent,
   * as it always has.
   */
  private async throwIfRefused(
    runId: string,
    stepId: string,
    attemptId: string | undefined,
    action: string,
  ): Promise<void> {
    const current = await this.repository.getById(runId);
    if (current?.status === 'cancelled') {
      throw new InvalidStateError(action, 'cancelled', ['running', 'waiting', 'draft'], {
        runId,
        stepId,
      });
    }
    if (attemptId) {
      throw new AttemptSupersededError(runId, stepId);
    }
  }

  /**
   * Move workflow to the next step or mark as complete.
   * If no more steps, marks workflow as done and sets final output.
   */
  /**
   * Run-level fields that move past `stepId`: the next step, or completion
   * carrying `output` (the finishing step's output becomes the run's).
   */
  private advanceFields(stepId: string, output: unknown): Partial<WorkflowRun<TContext>> {
    const nextStep = this.registry.getNextStep(stepId);
    return nextStep
      ? { currentStepId: nextStep.id, status: 'running' }
      : { currentStepId: null, status: 'done', output, endedAt: new Date() };
  }

  private async moveToNextStep(run: WorkflowRun<TContext>): Promise<WorkflowRun<TContext>> {
    const currentStepId = run.currentStepId;
    if (!currentStepId) {
      throw new Error(`moveToNextStep called without a currentStepId (run ${run._id})`);
    }
    const lastOutput = run.steps.find((s) => s.stepId === currentStepId)?.output;
    const updates: Record<string, unknown> = {
      ...this.advanceFields(currentStepId, lastOutput),
      updatedAt: new Date(),
    };
    Object.assign(run, updates);

    // The transition belongs to the attempt that finished the step — a
    // superseded attempt must not advance (or complete) the run.
    const currentIndex = run.steps.findIndex((s) => s.stepId === currentStepId);
    const finishingAttempt = run.steps[currentIndex]?.attemptId;
    const result = await this.repository.updateOne(
      { _id: run._id, ...CANCELLED_GUARD, ...ownedBy(currentIndex, finishingAttempt) },
      updates,
      { bypassTenant: true },
    );

    if (result.modifiedCount === 0) {
      this.cache.delete(run._id); // Force re-fetch on next access
      const current = await this.repository.getById(run._id);
      if (current?.status !== 'cancelled' && finishingAttempt) {
        throw new AttemptSupersededError(run._id, currentStepId);
      }
      if (current?.status === 'cancelled') {
        throw new InvalidStateError('move to next step', 'cancelled', ['running', 'waiting'], {
          runId: run._id,
        });
      }
    }

    // Emit AFTER the terminal write acknowledges (durable-state-before-emit).
    // Emitting `workflow:completed` before the `{status:'done', output}` write
    // (the prior ordering) opened a crash window where listeners — including
    // the strict-concurrency slot-release listener (engine.ts) and any caller
    // resolving on completion — fired while the run was still `running`. A
    // crash in that window left recovery to re-run completion → a 2nd emit + a
    // 2nd slot release. Persisting first guarantees every observer of
    // `workflow:completed` reads a durable `done` run with `output` set.
    if (run.status === 'done' && result.modifiedCount > 0) {
      this.eventBus.emit('workflow:completed', { runId: run._id, data: run.output });
    }

    return run;
  }

  /**
   * Handle a goto signal — jump execution to a target step.
   * Marks the current step as done and sets currentStepId to the target.
   */
  private async handleGoto(
    run: WorkflowRun<TContext>,
    fromStepId: string,
    targetStepId: string,
  ): Promise<WorkflowRun<TContext>> {
    // Validate target step exists
    const targetStep = this.registry.getStep(targetStepId);
    if (!targetStep) {
      const availableSteps = this.registry.definition.steps.map((s) => s.id);
      throw new StepNotFoundError(targetStepId, run.workflowId, availableSteps);
    }

    // Mark current step as skipped (goto exits mid-execution — the step did
    // start, so don't pretend it completed in 0ms like a conditional skip).
    run = await this.updateStepState(run, fromStepId, {
      status: 'skipped',
      endedAt: new Date(),
    });

    this.eventBus.emit('step:completed', {
      runId: run._id,
      stepId: fromStepId,
      data: { goto: targetStepId },
    });

    // Jump to target step and reset it to pending so executor can re-claim it.
    const now = new Date();
    const targetIndex = this.registry.definition.steps.findIndex((s) => s.id === targetStepId);
    const updates: Record<string, unknown> = {
      currentStepId: targetStepId,
      status: 'running',
      updatedAt: now,
    };

    // Reset the target step to pending so it can be executed.
    //
    // When output-history is ENABLED for the target, PRESERVE its prior
    // committed `output` (+ existing `outputHistory`) through the goto-loop
    // reset so the next success archives the prior generation — same
    // discriminator as `rewindRun`. A `__checkpoint` sentinel is never carried
    // forward. DISABLED steps behave byte-for-byte as v2.3.4 (the original
    // narrow `$set` of status+attempts; output is cleared in-memory only).
    if (targetIndex !== -1) {
      updates[`steps.${targetIndex}.status`] = 'pending';
      updates[`steps.${targetIndex}.attempts`] = 0;
      const step = run.steps[targetIndex];
      const keep = this.resolveHistoryKeep(targetStepId);
      const priorOutput = step?.output;
      const isSentinel =
        priorOutput !== null &&
        typeof priorOutput === 'object' &&
        '__checkpoint' in (priorOutput as Record<string, unknown>);
      const preserveOutput = keep > 0 && priorOutput !== undefined && !isSentinel;

      if (step) {
        step.status = 'pending';
        step.attempts = 0;
        if (!preserveOutput) step.output = undefined;
        step.error = undefined;
        step.startedAt = undefined;
        step.endedAt = undefined;
        step.waitingFor = undefined;
        step.retryAfter = undefined;
      }
    }

    // Owned by the attempt that issued the goto (its `skipped` write above
    // already proved ownership; this keeps the jump itself from racing recovery).
    const fromIndex = run.steps.findIndex((s) => s.stepId === fromStepId);
    const gotoResult = await this.repository.updateOne(
      {
        _id: run._id,
        status: { $ne: 'cancelled' },
        ...ownedBy(fromIndex, run.steps[fromIndex]?.attemptId),
      },
      { $set: updates },
      { bypassTenant: true },
    );
    if (gotoResult.modifiedCount === 0) {
      this.cache.delete(run._id);
      await this.throwIfRefused(run._id, fromStepId, run.steps[fromIndex]?.attemptId, 'goto');
    }

    run.currentStepId = targetStepId;
    run.status = 'running';
    run.updatedAt = now;

    return run;
  }

  /**
   * Deliver a `ctx.receive` wait (`waitingFor.resume === 'rerun'`): flip the
   * step back to `pending` so the next claim re-runs its handler — WITHOUT
   * completing it. Its `output` (the `__checkpoint` slot) and `dedupeCache`
   * are untouched, and the signal stays in the inbox for the handler's
   * `receive` to consume. The caller drives execution.
   *
   * CAS on the step still being a waiting re-run wait (and the run neither
   * cancelled nor paused), so concurrent deliverers resolve to one winner.
   * `attempts` is decremented so the re-run's claim restores the SAME attempt
   * number — resuming a receive is not a retry and must not eat the step's
   * retry budget.
   *
   * @returns `{ run, won }` — `won:false` means another deliverer won (or the
   *   run was cancelled/paused); the run is the freshest persisted state.
   */
  async rearmStep(
    run: WorkflowRun<TContext>,
  ): Promise<{ run: WorkflowRun<TContext>; won: boolean }> {
    run = toPlainRun(run);
    const stepId = run.currentStepId;
    if (!stepId) {
      throw new InvalidStateError('resume step', run.status, ['waiting'], { runId: run._id });
    }
    const { index: stepIndex, step: stepState } = this.findStepOrThrow(run, stepId);
    if (stepState.status !== 'waiting' || stepState.waitingFor?.resume !== 'rerun') {
      throw new InvalidStateError('rearm step', stepState.status, ['waiting'], {
        runId: run._id,
        stepId,
      });
    }

    const now = new Date();
    const result = await this.repository.updateOne(
      {
        _id: run._id,
        ...CANCELLED_GUARD,
        ...NOT_PAUSED,
        [`steps.${stepIndex}.status`]: 'waiting',
        [`steps.${stepIndex}.waitingFor.resume`]: 'rerun',
      },
      {
        $set: {
          [`steps.${stepIndex}.status`]: 'pending',
          status: 'running',
          lastHeartbeat: now,
          updatedAt: now,
        },
        $unset: { [`steps.${stepIndex}.waitingFor`]: '' },
        $inc: { [`steps.${stepIndex}.attempts`]: -1 },
      },
      { bypassTenant: true },
    );

    if (result.modifiedCount === 0) {
      this.cache.delete(run._id);
      const current = (await this.repository.getById(run._id)) as WorkflowRun<TContext> | null;
      return { run: current ?? run, won: false };
    }

    run.steps = applyStepUpdates(stepId, run.steps, {
      status: 'pending',
      waitingFor: undefined,
      attempts: Math.max(0, stepState.attempts - 1),
    });
    run.status = 'running';
    run.lastHeartbeat = now;
    run.updatedAt = now;

    this.eventBus.emit('workflow:resumed', { runId: run._id, stepId });
    return { run, won: true };
  }

  /**
   * Resume a waiting step with payload.
   * Marks the step as done and continues to next step.
   *
   * @param run - Workflow run to resume
   * @param payload - Data to pass as step output
   * @returns `{ run, won }` — `won:false` means a concurrent resume already
   *   completed this step (the durable CAS lost); the run is returned fresh
   *   from the DB and the caller MUST NOT re-drive execution (the winner
   *   already advanced + emitted). `won:true` means this call advanced the run.
   * @throws {InvalidStateError} If step is not in waiting state
   */
  async resumeStep(
    run: WorkflowRun<TContext>,
    payload: unknown,
    /**
     * Deliver from the durable inbox: the entry must still be pending, and it
     * is pulled in the SAME write that completes the wait — a crash can
     * neither lose the signal nor deliver it twice.
     */
    consume?: { signalId: string },
  ): Promise<{ run: WorkflowRun<TContext>; won: boolean }> {
    run = toPlainRun(run);
    // The payload becomes the step's (and possibly the run's) output.
    payload = stripUndefined(payload);
    const stepId = run.currentStepId;
    if (!stepId) {
      throw new InvalidStateError('resume step', run.status, ['waiting'], { runId: run._id });
    }
    const { index: stepIndex, step: stepState } = this.findStepOrThrow(run, stepId);

    if (stepState.status !== 'waiting') {
      throw new InvalidStateError('resume step', stepState.status, ['waiting'], {
        runId: run._id,
        stepId,
      });
    }

    // RESUME CAS (v2.4.0): the LOCAL `waiting` check above is necessary but not
    // sufficient — two concurrent `engine.resume(runId, A|B)` can both pass it
    // (each loaded the run while it was still `waiting`) and then both write the
    // step `done`, last-write-wins, double-emitting the resume event and
    // double-advancing the run. Guard the durable write on the step STILL being
    // `waiting` via a NUMERIC-INDEX CAS (mirrors saga.ts/compensateOneStep and
    // restoreStepOutput). modifiedCount===0 ⇒ a concurrent writer already
    // resumed it → treat as a no-op (do NOT re-advance, do NOT re-emit).
    const updates: Partial<StepState> = {
      status: 'done',
      endedAt: new Date(),
      output: payload,
      waitingFor: undefined,
    };
    const historyPush = this.buildHistoryPush(stepState, updates, this.resolveHistoryKeep(stepId));
    const updatedSteps = applyStepUpdates(stepId, run.steps, updates, historyPush);
    const newStatus = deriveRunStatus({ ...run, steps: updatedSteps });
    const updateOps = buildStepUpdateOps(stepIndex, updates, {
      includeStatus: newStatus,
      ...(historyPush ? { historyPush } : {}),
    });

    const result = await this.repository.updateOne(
      {
        _id: run._id,
        ...CANCELLED_GUARD,
        [`steps.${stepIndex}.status`]: 'waiting',
        ...(consume ? { 'signals.id': consume.signalId } : {}),
      },
      consume ? { ...updateOps, $pull: { signals: { id: consume.signalId } } } : updateOps,
      { bypassTenant: true },
    );
    if (consume && result.modifiedCount > 0) {
      run.signals = run.signals?.filter((s) => s.id !== consume.signalId);
    }

    if (result.modifiedCount === 0) {
      // Lost the resume race (or run cancelled). Return the freshest persisted
      // state without re-driving — the winner already advanced + emitted.
      this.cache.delete(run._id);
      const current = (await this.repository.getById(run._id)) as WorkflowRun<TContext> | null;
      return { run: current ?? run, won: false };
    }

    // We won the CAS — mirror the durable write in-memory, emit once, advance once.
    run.steps = updatedSteps;
    run.updatedAt = new Date();
    run.status = newStatus;

    this.eventBus.emit('workflow:resumed', { runId: run._id, stepId, data: payload });

    const advanced = await this.moveToNextStep(run);
    return { run: advanced, won: true };
  }
}
