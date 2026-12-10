/**
 * The scheduler: finds due work in the run collection and hands each run to the engine of
 * its own workflow. One instance serves every workflow attached to it (see `scheduler-pool.ts`:
 * one per repository and config in a process), so its reads are `workflowId: { $in }` scoped
 * and an idle process costs one read per discovery tick, whatever the workflow count.
 *
 * Two loops. Discovery runs while idle: one `findDueWork` read per tick, the tick doubling from
 * `staleCheckInterval` to `maxIdleInterval` while nothing is found. Polling runs while work
 * exists: the same read first, then recovery and fair admission only when it found something.
 */

import { COMPUTED, LIMITS, SCHEDULER, TIMING } from '../config/constants.js';
import type { WorkflowEventBus } from '../core/events.js';
import type { WorkflowScope } from '../storage/query-builder.js';
import type { DueWork, WorkflowRunRepository } from '../storage/run.repository.js';
import { toError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

// ============================================================================
// Metrics
// ============================================================================

/** Scheduler database reads by loop. Every read the scheduler makes is counted in one of these. */
export interface SchedulerReadCounts {
  /** The idle discovery probe (one `findDueWork` per tick). */
  discovery: number;
  /** A poll's due-work probe, admission reads and the `maxConcurrentExecutions` count. */
  poll: number;
  /** A poll's crash-recovery reads (stale running, stuck compensation). */
  recovery: number;
}

export interface SchedulerStats {
  totalPolls: number;
  successfulPolls: number;
  failedPolls: number;
  lastPollAt?: Date;
  avgPollDuration: number;
  activeWorkflows: number;
  resumedWorkflows: number;
  missedResumes: number;
  isPolling: boolean;
  pollInterval: number;
  /** When the next poll is due (while polling). A poll overdue past its grace = unhealthy. */
  nextPollAt?: Date;
  uptime: number;
  /** Reads since this scheduler was created, by loop. */
  reads: SchedulerReadCounts;
  /** Reads in the last 60 s, all loops. */
  queriesPerMinute: number;
  /** The current idle discovery tick; grows to `maxIdleInterval` while nothing is found. */
  discoveryInterval: number;
  /** Workflow ids this scheduler serves (`['*']` for an unscoped scheduler). */
  workflowIds: string[];
}

/** Payload of the periodic `scheduler:reads` event. */
export interface SchedulerReadsPayload {
  queriesPerMinute: number;
  reads: SchedulerReadCounts;
  workflowIds: string[];
  isPolling: boolean;
  discoveryInterval: number;
}

/**
 * How late a poll may be before the scheduler reports unhealthy: half the
 * interval, clamped to 1s–30s. A poll takes seconds at most, so the backed-off
 * 5-min interval must not stretch the grace to minutes.
 */
function pollGraceMs(interval: number): number {
  return Math.min(30_000, Math.max(1_000, interval / 2));
}

type PollStats = Omit<
  SchedulerStats,
  'reads' | 'queriesPerMinute' | 'discoveryInterval' | 'workflowIds'
>;

class SchedulerMetrics {
  private stats: PollStats = {
    totalPolls: 0,
    successfulPolls: 0,
    failedPolls: 0,
    avgPollDuration: 0,
    activeWorkflows: 0,
    resumedWorkflows: 0,
    missedResumes: 0,
    isPolling: false,
    pollInterval: 0,
    uptime: 0,
  };

  /** Ring buffer for O(1) insert — avoids Array.shift() which is O(n) */
  private readonly pollDurations = new Array<number>(100).fill(0);
  private pollDurationsIndex = 0;
  private pollDurationsCount = 0;
  private startTime?: Date;
  private readonly maxDurationsToTrack = 100;

  readonly reads: SchedulerReadCounts = { discovery: 0, poll: 0, recovery: 0 };
  /** Reads per second for the last 60 s: `readBuckets[s % 60]`, stamped with its second. */
  private readonly readBuckets = new Array<number>(60).fill(0);
  private readonly readBucketSecond = new Array<number>(60).fill(-1);

  countRead(loop: keyof SchedulerReadCounts): void {
    this.reads[loop]++;
    const second = Math.floor(Date.now() / 1000);
    const slot = second % 60;
    if (this.readBucketSecond[slot] !== second) {
      this.readBucketSecond[slot] = second;
      this.readBuckets[slot] = 0;
    }
    this.readBuckets[slot] = (this.readBuckets[slot] ?? 0) + 1;
  }

  queriesPerMinute(): number {
    const now = Math.floor(Date.now() / 1000);
    let sum = 0;
    for (let i = 0; i < 60; i++) {
      const second = this.readBucketSecond[i] ?? -1;
      if (second > now - 60) sum += this.readBuckets[i] ?? 0;
    }
    return sum;
  }

  start(pollInterval: number): void {
    this.startTime = new Date();
    this.stats.isPolling = true;
    this.stats.pollInterval = pollInterval;
  }

  stop(): void {
    this.stats.isPolling = false;
    delete this.stats.nextPollAt;
  }

  /** The poll loop armed its next poll for `at`. */
  scheduled(at: Date): void {
    this.stats.nextPollAt = at;
  }

  recordPoll(duration: number, success: boolean, workflowsFound: number): void {
    this.stats.totalPolls++;
    this.stats.lastPollAt = new Date();

    if (success) {
      this.stats.successfulPolls++;
    } else {
      this.stats.failedPolls++;
    }

    this.pollDurations[this.pollDurationsIndex] = duration;
    this.pollDurationsIndex = (this.pollDurationsIndex + 1) % this.maxDurationsToTrack;
    if (this.pollDurationsCount < this.maxDurationsToTrack) {
      this.pollDurationsCount++;
    }

    let sum = 0;
    for (let i = 0; i < this.pollDurationsCount; i++) {
      sum += this.pollDurations[i] ?? 0;
    }
    this.stats.avgPollDuration = sum / this.pollDurationsCount;

    this.stats.activeWorkflows = workflowsFound;
  }

  recordResume(success: boolean): void {
    if (success) {
      this.stats.resumedWorkflows++;
    } else {
      this.stats.missedResumes++;
    }
  }

  getStats(): PollStats {
    if (this.startTime) {
      this.stats.uptime = Date.now() - this.startTime.getTime();
    }
    return { ...this.stats };
  }

  isHealthy(): boolean {
    const stats = this.getStats();

    // Liveness: the loop knows exactly when its next poll is due. Overdue past
    // the grace means the loop died or a poll is stuck (the next one is only
    // armed when the current one ends).
    if (stats.isPolling && stats.nextPollAt) {
      const overdueMs = Date.now() - stats.nextPollAt.getTime();
      if (overdueMs > pollGraceMs(stats.pollInterval)) return false;
    }

    if (stats.totalPolls > 10) {
      const successRate = stats.successfulPolls / stats.totalPolls;
      if (successRate < 0.9) {
        return false;
      }
    }

    if (stats.missedResumes > 0) {
      return false;
    }

    return true;
  }
}

/** JavaScript setTimeout max delay: 2^31-1 ms (~24.8 days) */
const MAX_SETTIMEOUT_DELAY = COMPUTED.MAX_TIMEOUT_SAFE_MS;

export interface SmartSchedulerConfig {
  /** Poll interval while work is found (adaptive polling moves between min and max around it). */
  basePollInterval: number;
  /** Poll interval when a poll finds nothing; polling stops after `idleTimeout` of those. */
  maxPollInterval: number;
  /** Poll interval under heavy load (100+ runs found by one poll). */
  minPollInterval: number;
  /** Max runs one poll admits, per attached workflow. */
  maxWorkflowsPerPoll: number;
  /** How long polling continues with nothing found before the scheduler goes idle. */
  idleTimeout: number;
  /** Circuit breaker: max consecutive failures */
  maxConsecutiveFailures: number;
  /** Enable adaptive polling */
  adaptivePolling: boolean;
  /**
   * The first idle discovery tick, and the tick right after work is found. While nothing is
   * found the tick doubles up to `maxIdleInterval`.
   */
  staleCheckInterval: number;
  /**
   * Ceiling of the idle discovery tick. Work written by another process with no shared
   * event transport is found at most this long after it becomes due; crash detection is
   * at most `staleThreshold + maxIdleInterval`.
   * @default max(staleCheckInterval, 60_000)
   */
  maxIdleInterval?: number;
  /** A running run whose last heartbeat is older than this is recovered; at least 2 x `heartbeatInterval`. */
  staleThreshold: number;
  /**
   * How often a running step (and a compensation walk) writes its heartbeat. Read by the
   * engine's executor; the scheduler only compares heartbeats with `staleThreshold`.
   * @default 30_000
   */
  heartbeatInterval?: number;
  /**
   * Max workflows executing simultaneously.
   * When the limit is reached, the scheduler skips processing new workflows until slots free up.
   * @default Infinity (no limit — current behavior)
   */
  maxConcurrentExecutions: number;
  /**
   * In-process dispatch pool: how many runs of ONE workflow this scheduler drives at once.
   * A poll dispatches and returns; a run already in flight here is never dispatched twice.
   * `drain()` awaits the pool (shutdown, tests).
   * @default 10
   */
  dispatchConcurrency?: number;
  /**
   * Whether `scheduleResume` arms an in-process `setTimeout` for fast,
   * sub-poll-interval resume of timer/sleep waits. `false` relies on DB polling
   * alone (bounded process-timer count at high sleeping-workflow volume, at the
   * cost of up-to-one-tick latency). Delays of ~24.8 days or more never arm one.
   * @default true
   */
  inMemoryTimers?: boolean;
  /** How often the `scheduler:reads` event is emitted; `0` disables it. @default 60_000 */
  telemetryInterval?: number;
}

/** Default ceiling of the idle discovery tick when `maxIdleInterval` is not set. */
export const DEFAULT_MAX_IDLE_INTERVAL_MS = 60_000;

/** The idle discovery ceiling a config resolves to. */
export function resolveMaxIdleInterval(config: SmartSchedulerConfig): number {
  return (
    config.maxIdleInterval ?? Math.max(config.staleCheckInterval, DEFAULT_MAX_IDLE_INTERVAL_MS)
  );
}

/**
 * Everything a scheduler calls on ONE workflow's engine. A run is dispatched only to the
 * route registered for its own `workflowId` (`'*'` accepts any, for an unscoped scheduler).
 */
export interface SchedulerRoute {
  workflowId: string;
  /** Preferred for runs pinned to this definition version when several engines share an id. */
  version?: string | undefined;
  /** Where errors about this workflow's runs are emitted. */
  eventBus?: WorkflowEventBus | undefined;
  resume: (runId: string) => Promise<unknown>;
  retry?: ((runId: string) => Promise<unknown>) | undefined;
  recoverStale?: ((runId: string, thresholdMs: number) => Promise<unknown>) | undefined;
  recoverCompensation?: ((runId: string, thresholdMs: number) => Promise<unknown>) | undefined;
  expire?: ((runId: string) => Promise<unknown>) | undefined;
  deliverSignal?: ((runId: string) => Promise<unknown>) | undefined;
}

/** `fn(runId)` as dispatchable work, or `null` when the route has no such callback. */
function callFor(
  fn: ((runId: string) => Promise<unknown>) | undefined,
  runId: string,
): (() => Promise<unknown>) | null {
  return fn ? () => fn(runId) : null;
}

/** A run row as the scheduler reads it; `workflowId` decides the route. */
interface RunRow {
  _id: string;
  workflowId?: string;
  definitionVersion?: string;
}

/** One kind of due work a poll admits (timer waits, retries, scheduled drafts, …). */
interface AdmissionCategory {
  /** `scheduler:error` context for a failure while driving one of these runs. */
  context: string;
  /** Up to `limit` due runs, oldest first. */
  fetch(limit: number): Promise<RunRow[]>;
  /** The work for one run on its route, or `null` to skip it (it still used budget). */
  work(run: RunRow, route: SchedulerRoute): (() => Promise<unknown>) | null;
}

export const DEFAULT_SCHEDULER_CONFIG: SmartSchedulerConfig = {
  basePollInterval: SCHEDULER.BASE_POLL_INTERVAL_MS,
  maxPollInterval: SCHEDULER.MAX_POLL_INTERVAL_MS,
  minPollInterval: SCHEDULER.MIN_POLL_INTERVAL_MS,
  maxWorkflowsPerPoll: LIMITS.SCHEDULER_BATCH_SIZE,
  idleTimeout: SCHEDULER.IDLE_TIMEOUT_MS,
  adaptivePolling: true,
  maxConsecutiveFailures: SCHEDULER.MAX_CONSECUTIVE_FAILURES,
  staleCheckInterval: SCHEDULER.STALE_CHECK_INTERVAL_MS,
  staleThreshold: TIMING.STALE_WORKFLOW_THRESHOLD_MS,
  heartbeatInterval: TIMING.HEARTBEAT_INTERVAL_MS,
  maxConcurrentExecutions: Infinity,
  dispatchConcurrency: 10,
  inMemoryTimers: true,
  telemetryInterval: 60_000,
};

export class SmartScheduler {
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; workflowId: string }>();
  // `| undefined` (exactOptionalPropertyTypes): stop() clears these by
  // assigning `undefined`.
  private pollInterval: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private staleCheckTimer: NodeJS.Timeout | undefined;
  /** One timer for the next known draft deadline — see `noteDueWork`. */
  private deadlineTimer: NodeJS.Timeout | undefined;
  private deadlineAt: number | undefined;
  private telemetryTimer: NodeJS.Timeout | undefined;
  private isPolling = false;
  private isStaleCheckActive = false;
  private currentInterval: number;
  private discoveryInterval: number;
  /** A discovery probe in flight; `startIfNeeded` and wakes share it. */
  private discovering: Promise<boolean> | undefined;
  /** The deferred probe `startIfNeeded` callers in one tick share. */
  private startProbe: Promise<boolean> | undefined;
  private rediscover = false;
  private pollRunning = false;
  private pollAgain = false;
  private consecutiveFailures = 0;
  private readonly metrics: SchedulerMetrics;
  /** Engines by workflow id; the last attached wins unless another matches the run's version. */
  private readonly routes = new Map<string, SchedulerRoute[]>();
  /** The route the legacy constructor and setters configure. */
  private readonly defaultRoute: SchedulerRoute | undefined;
  /** Runs this scheduler is driving right now — the dispatch pool. */
  private readonly inFlight = new Map<string, { task: Promise<void>; workflowId: string }>();
  private readonly inFlightByWorkflow = new Map<string, number>();
  /** Rotates which admission category goes first — see `admitFairly`. */
  private admissionRound = 0;
  /**
   * Workflows whose concurrency drafts failed promotion (the slot is full): reads leave their
   * drafts out until `recheckAt`, and each failed re-check doubles `backoff` up to
   * `maxIdleInterval`. A promotion, or a slot released in this process, clears the hold.
   */
  private readonly heldDrafts = new Map<string, { recheckAt: number; backoff: number }>();

  /**
   * @param resumeCallback With `workflowId`, the single-workflow form: one route whose
   *   callbacks the `set*Callback` setters fill. Omit both to build an empty scheduler and
   *   `attach` routes (what `scheduler-pool.ts` does).
   * @param workflowId Scopes every read to this workflow; omitted with a callback, the
   *   scheduler is unscoped and drives any run through that callback.
   */
  constructor(
    private readonly repository: WorkflowRunRepository,
    resumeCallback: ((runId: string) => Promise<void>) | undefined,
    private readonly config: SmartSchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
    private readonly eventBus?: WorkflowEventBus,
    workflowId?: string,
  ) {
    this.currentInterval = config.basePollInterval;
    this.discoveryInterval = config.staleCheckInterval;
    this.metrics = new SchedulerMetrics();
    if (resumeCallback) {
      this.defaultRoute = { workflowId: workflowId ?? '*', resume: resumeCallback };
      this.routes.set(this.defaultRoute.workflowId, [this.defaultRoute]);
    }
  }

  // ============ Routes ============

  /** Serve one more workflow engine. Returns its detach. */
  attach(route: SchedulerRoute): () => void {
    const list = this.routes.get(route.workflowId) ?? [];
    list.push(route);
    this.routes.set(route.workflowId, list);
    return () => this.detach(route);
  }

  private detach(route: SchedulerRoute): void {
    const list = this.routes.get(route.workflowId);
    if (!list) return;
    const at = list.indexOf(route);
    if (at >= 0) list.splice(at, 1);
    if (list.length > 0) return;
    this.routes.delete(route.workflowId);
    this.heldDrafts.delete(route.workflowId);
    for (const [runId, entry] of this.timers) {
      if (entry.workflowId === route.workflowId) {
        clearTimeout(entry.timer);
        this.timers.delete(runId);
      }
    }
  }

  /** Workflow ids attached right now. */
  get workflowIds(): string[] {
    return [...this.routes.keys()];
  }

  /** Whether a run of `workflowId` would be dispatched here. */
  serves(workflowId: string): boolean {
    return this.routes.has(workflowId) || this.routes.has('*');
  }

  /** The read scope: every attached id, or unscoped when a `'*'` route exists. */
  private scope(only?: string): WorkflowScope | undefined {
    if (only !== undefined) return only;
    if (this.routes.has('*')) return undefined;
    return [...this.routes.keys()];
  }

  /** The engine a run goes to, or `undefined` when no attached engine owns it. */
  private routeFor(run: RunRow): SchedulerRoute | undefined {
    const list =
      (run.workflowId !== undefined ? this.routes.get(run.workflowId) : undefined) ??
      this.routes.get('*') ??
      (run.workflowId === undefined && this.routes.size === 1
        ? [...this.routes.values()][0]
        : undefined);
    if (!list || list.length === 0) return undefined;
    if (run.definitionVersion !== undefined) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.version === run.definitionVersion) return list[i];
      }
    }
    return list[list.length - 1];
  }

  private requireDefaultRoute(setter: string): SchedulerRoute {
    if (!this.defaultRoute) {
      throw new Error(`SmartScheduler.${setter}: this scheduler takes routes via attach()`);
    }
    return this.defaultRoute;
  }

  // ============ Events ============

  /** Every distinct bus: the constructor's and each attached route's. */
  private buses(): Set<WorkflowEventBus> {
    const buses = new Set<WorkflowEventBus>();
    if (this.eventBus) buses.add(this.eventBus);
    for (const list of this.routes.values()) {
      for (const route of list) if (route.eventBus) buses.add(route.eventBus);
    }
    return buses;
  }

  private emitError(context: string, error: unknown, runId?: string, route?: SchedulerRoute): void {
    const payload = { runId, error: toError(error), context };
    const bus = route?.eventBus ?? (route ? this.eventBus : undefined);
    if (bus) {
      bus.emit('scheduler:error', payload);
      return;
    }
    for (const b of this.buses()) b.emit('scheduler:error', payload);
  }

  private emitReads(): void {
    const stats = this.getStats();
    const payload: SchedulerReadsPayload = {
      queriesPerMinute: stats.queriesPerMinute,
      reads: stats.reads,
      workflowIds: stats.workflowIds,
      isPolling: stats.isPolling,
      discoveryInterval: stats.discoveryInterval,
    };
    for (const bus of this.buses()) bus.emit('scheduler:reads', payload);
  }

  /** Count one scheduler read against its loop. */
  private read<T>(loop: keyof SchedulerReadCounts, query: () => Promise<T>): Promise<T> {
    this.metrics.countRead(loop);
    return query();
  }

  // ============ Dispatch pool ============

  private perWorkflowLimit(): number {
    return this.config.dispatchConcurrency ?? DEFAULT_SCHEDULER_CONFIG.dispatchConcurrency ?? 10;
  }

  /** Free pool slots right now: `dispatchConcurrency` per attached workflow. */
  private freeSlots(): number {
    const limit = this.perWorkflowLimit() * Math.max(1, this.routes.size);
    return Math.max(0, limit - this.inFlight.size);
  }

  /**
   * Hand one run to the pool WITHOUT awaiting it. Returns false when the run
   * is already in flight here or its workflow's share of the pool is full.
   * Errors become `scheduler:error` with `context` — never a poll failure.
   */
  private dispatch(
    runId: string,
    workflowId: string,
    context: string,
    work: () => Promise<unknown>,
    route?: SchedulerRoute,
  ): boolean {
    if (this.inFlight.has(runId)) return false;
    const busy = this.inFlightByWorkflow.get(workflowId) ?? 0;
    if (busy >= this.perWorkflowLimit()) return false;
    this.inFlightByWorkflow.set(workflowId, busy + 1);
    const task = (async () => {
      try {
        await work();
      } catch (err) {
        this.emitError(context, err, runId, route);
      } finally {
        this.inFlight.delete(runId);
        const left = (this.inFlightByWorkflow.get(workflowId) ?? 1) - 1;
        if (left > 0) this.inFlightByWorkflow.set(workflowId, left);
        else this.inFlightByWorkflow.delete(workflowId);
      }
    })();
    this.inFlight.set(runId, { task, workflowId });
    return true;
  }

  /**
   * Split one poll's admission budget FAIRLY across work categories. A fixed
   * order let a continuous backlog in the first category (timer waits) take
   * every slot, starving retries, scheduled starts and drafts indefinitely.
   *
   *   Pass 1 — each category gets an equal share (at least 1), starting from a
   *            category that rotates every poll (so a budget smaller than the
   *            category count still reaches each in turn).
   *   Pass 2 — leftover budget goes to categories that FILLED their share, in
   *            the same rotated order, re-reading past the rows already taken.
   * Unsaturated categories cost one query; pass 2 runs only under load.
   */
  private async admitFairly(
    categories: AdmissionCategory[],
    budget: number,
  ): Promise<Array<{ category: AdmissionCategory; runs: RunRow[] }>> {
    const n = categories.length;
    if (n === 0 || budget <= 0) return [];
    const start = this.admissionRound++ % n;
    const order = [...categories.slice(start), ...categories.slice(0, start)];
    const share = Math.max(1, Math.floor(budget / n));
    let remaining = budget;

    const taken = order.map((category) => ({
      category,
      runs: [] as RunRow[],
      full: false,
    }));
    for (const slot of taken) {
      if (remaining <= 0) break;
      const want = Math.min(share, remaining);
      slot.runs = await slot.category.fetch(want);
      slot.full = slot.runs.length === want;
      remaining -= slot.runs.length;
    }
    for (const slot of taken) {
      if (remaining <= 0) break;
      if (!slot.full) continue;
      const have = slot.runs.length;
      const more = (await slot.category.fetch(have + remaining)).slice(have);
      const seen = new Set(slot.runs.map((r) => r._id));
      const extra = more.filter((r) => !seen.has(r._id));
      slot.runs.push(...extra);
      remaining -= extra.length;
    }
    return taken.map(({ category, runs }) => ({ category, runs }));
  }

  /**
   * Run ONE poll now — recovery then admission — outside the timer cadence.
   * Dispatches like a timed poll (does not await the work; see `drain()`).
   * `only` limits it to one attached workflow.
   */
  async pollOnce(only?: string): Promise<void> {
    await this.poll(only);
  }

  /** Await every run the pool is driving (shutdown, tests); `only` waits for one workflow's. */
  async drain(only?: string): Promise<void> {
    const pending = () =>
      [...this.inFlight.values()]
        .filter((e) => only === undefined || e.workflowId === only)
        .map((e) => e.task);
    for (let tasks = pending(); tasks.length > 0; tasks = pending()) {
      await Promise.allSettled(tasks);
    }
  }

  /** Runs currently in flight in this scheduler's pool. */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  // ============ Single-workflow setters ============

  /** Set callback for recovering stale 'running' workflows (single-workflow form). */
  setStaleRecoveryCallback(
    callback: (runId: string, thresholdMs: number) => Promise<unknown>,
  ): void {
    this.requireDefaultRoute('setStaleRecoveryCallback').recoverStale = callback;
  }

  /** Set callback for retries, scheduled drafts and concurrency promotion (single-workflow form). */
  setRetryCallback(callback: (runId: string) => Promise<unknown>): void {
    this.requireDefaultRoute('setRetryCallback').retry = callback;
  }

  /** Set callback for runs left `compensating` or failed-awaiting-saga (single-workflow form). */
  setCompensationRecoveryCallback(
    callback: (runId: string, thresholdMs: number) => Promise<unknown>,
  ): void {
    this.requireDefaultRoute('setCompensationRecoveryCallback').recoverCompensation = callback;
  }

  /** Set callback delivering a queued durable signal (single-workflow form). */
  setSignalCallback(callback: (runId: string) => Promise<unknown>): void {
    this.requireDefaultRoute('setSignalCallback').deliverSignal = callback;
  }

  /** Set callback resuming a human/webhook wait past `expiresAt` (single-workflow form). */
  setExpiryCallback(callback: (runId: string) => Promise<unknown>): void {
    this.requireDefaultRoute('setExpiryCallback').expire = callback;
  }

  // ============ Lifecycle ============

  /**
   * Start discovery, and polling when work is due now. The probe runs on the next macrotask,
   * so every engine attaching in the same tick shares ONE probe that sees all of them.
   */
  async startIfNeeded(): Promise<boolean> {
    this.startStaleCheck();
    if (this.isPolling) return true;
    this.startProbe ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      this.startProbe = undefined;
      return this.discoverWork();
    });
    return this.startProbe;
  }

  /**
   * Force start polling immediately
   */
  start(): void {
    if (!this.isPolling) {
      this.startPolling();
    }
    this.startStaleCheck();
  }

  /**
   * Work may have appeared (an in-process producer, a remote start on a shared transport):
   * reset the idle backoff and look now. One probe, coalesced with any in flight.
   */
  wake(): void {
    this.discoveryInterval = this.config.staleCheckInterval;
    for (const hold of this.heldDrafts.values()) hold.recheckAt = 0;
    if (!this.isStaleCheckActive) return;
    if (this.isPolling) {
      if (this.pollRunning) {
        this.pollAgain = true;
        return;
      }
      if (this.pollInterval) clearTimeout(this.pollInterval);
      this.schedulePoll(0);
      return;
    }
    void this.discoverWork();
  }

  /**
   * A concurrency slot of `workflowId` was released in this process: when its drafts are held
   * behind a full slot, re-check them now. Costs nothing when none are held.
   */
  slotReleased(workflowId: string): void {
    if (this.heldDrafts.has(workflowId) || this.heldDrafts.has('*')) this.wake();
  }

  /**
   * Stop polling, discovery and every in-memory timer.
   */
  stop(): void {
    this.stopPolling();
    this.stopStaleCheck();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.heldDrafts.clear();
  }

  /**
   * Schedule a workflow to resume at specific time
   * Handles both short delays (setTimeout) and long delays (MongoDB polling)
   */
  scheduleResume(runId: string, resumeAt: Date, workflowId?: string): void {
    const delay = resumeAt.getTime() - Date.now();
    const owner = workflowId ?? this.defaultRoute?.workflowId ?? '*';

    if (!this.isPolling) {
      this.startPolling();
    }
    this.resetIdleTimer();

    if (delay <= 0) {
      setImmediate(() => this.resumeWorkflow(runId, owner));
      return;
    }

    // ≥ ~24.8 days: no setTimeout; polling picks it up when due.
    if (delay >= MAX_SETTIMEOUT_DELAY) {
      logger.info(`Long delay scheduled - using MongoDB polling`, {
        runId,
        delayDays: Math.round(delay / 86400000),
      });
      return;
    }

    // `inMemoryTimers: false`: no per-wait timer, polling resumes it (bounded timer count).
    if (this.config.inMemoryTimers === false) {
      return;
    }

    const existing = this.timers.get(runId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.timers.delete(runId);
      this.resumeWorkflow(runId, owner);
    }, delay);
    timer.unref();

    this.timers.set(runId, { timer, workflowId: owner });
  }

  /**
   * Cancel scheduled resume
   */
  cancelSchedule(runId: string): void {
    const entry = this.timers.get(runId);
    if (entry) {
      clearTimeout(entry.timer);
      this.timers.delete(runId);
    }
  }

  getStats(): SchedulerStats {
    return {
      ...this.metrics.getStats(),
      reads: { ...this.metrics.reads },
      queriesPerMinute: this.metrics.queriesPerMinute(),
      discoveryInterval: this.discoveryInterval,
      workflowIds: this.workflowIds,
    };
  }

  isHealthy(): boolean {
    return this.metrics.isHealthy();
  }

  /** Current polling interval */
  getCurrentInterval(): number {
    return this.currentInterval;
  }

  // ============ Polling ============

  private startPolling(): void {
    if (this.isPolling) return;

    this.isPolling = true;
    this.metrics.start(this.currentInterval);
    // First poll NOW: polling only starts because work was just found.
    this.schedulePoll(0);
    this.resetIdleTimer();
  }

  private stopPolling(): void {
    if (!this.isPolling) return;

    this.isPolling = false;
    this.metrics.stop();

    if (this.pollInterval) {
      clearTimeout(this.pollInterval);
      this.pollInterval = undefined;
    }

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Start the idle discovery loop and the telemetry event. */
  private startStaleCheck(): void {
    if (this.isStaleCheckActive) return;
    this.isStaleCheckActive = true;
    this.armDiscovery(this.discoveryInterval);

    const every = this.config.telemetryInterval ?? DEFAULT_SCHEDULER_CONFIG.telemetryInterval ?? 0;
    if (every > 0) {
      this.telemetryTimer = setInterval(() => this.emitReads(), every);
      this.telemetryTimer.unref();
    }
  }

  private armDiscovery(delay: number): void {
    if (this.staleCheckTimer) clearTimeout(this.staleCheckTimer);
    if (!this.isStaleCheckActive) return;
    this.staleCheckTimer = setTimeout(() => {
      this.staleCheckTimer = undefined;
      void this.discoverWork();
    }, delay);
    this.staleCheckTimer.unref();
  }

  private stopStaleCheck(): void {
    this.isStaleCheckActive = false;

    if (this.staleCheckTimer) {
      clearTimeout(this.staleCheckTimer);
      this.staleCheckTimer = undefined;
    }
    this.clearDeadline();
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = undefined;
    }
  }

  private clearDeadline(): void {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    this.deadlineAt = undefined;
  }

  /**
   * One idle discovery tick: a single `findDueWork` read. Due work starts polling and resets
   * the tick; a draft due before the ceiling arms one timer; nothing doubles the tick up to
   * `maxIdleInterval`. While polling, a tick reads nothing.
   */
  private discoverWork(): Promise<boolean> {
    if (this.discovering) {
      this.rediscover = true;
      return this.discovering;
    }
    // The body starts on a microtask, so its `finally` always runs after this assignment.
    this.discovering = Promise.resolve().then(async () => {
      try {
        if (this.isPolling) {
          this.discoveryInterval = this.config.staleCheckInterval;
          return true;
        }
        if (this.routes.size === 0) return false;
        const due = await this.probe('discovery', resolveMaxIdleInterval(this.config));
        if (due && !due.dueAt) {
          logger.info('Background discovery found work - starting polling');
          this.discoveryInterval = this.config.staleCheckInterval;
          this.startPolling();
          return true;
        }
        this.discoveryInterval = Math.min(
          this.discoveryInterval * 2,
          resolveMaxIdleInterval(this.config),
        );
        return false;
      } catch (error) {
        this.emitError('discovery', error);
        return false;
      } finally {
        this.discovering = undefined;
        if (this.rediscover) {
          this.rediscover = false;
          this.armDiscovery(0);
        } else if (!this.isPolling) {
          this.armDiscovery(Math.min(this.discoveryInterval, this.nextDraftRecheck()));
        } else {
          this.armDiscovery(this.config.staleCheckInterval);
        }
      }
    });
    return this.discovering;
  }

  /**
   * The one read that decides whether there is anything to do. A draft due within `lookahead`
   * ms arms a single timer that starts polling when it is due.
   */
  private async probe(
    loop: 'discovery' | 'poll',
    lookahead: number,
    only?: string,
  ): Promise<DueWork | null> {
    const now = new Date();
    const due = await this.read(loop, () =>
      this.repository.findDueWork(
        {
          now,
          staleThresholdMs: this.config.staleThreshold,
          lookaheadUntil: new Date(now.getTime() + lookahead),
        },
        { bypassTenant: true, ...this.scopeOption(only), ...this.skipDrafts() },
      ),
    );
    if (due?.dueAt) this.armDeadline(due.dueAt);
    return due;
  }

  /** Workflows whose drafts wait behind a full slot and are not due for a re-check. */
  private skipDrafts(): { skipDraftsOf?: string[] } {
    const now = Date.now();
    const held = [...this.heldDrafts].filter(([, h]) => h.recheckAt > now).map(([id]) => id);
    return held.length > 0 ? { skipDraftsOf: held } : {};
  }

  /** Ms until the earliest held draft is due for a re-check; `Infinity` when none is. */
  private nextDraftRecheck(): number {
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const { recheckAt } of this.heldDrafts.values()) {
      if (recheckAt > now) next = Math.min(next, recheckAt - now);
    }
    return next;
  }

  /**
   * Try to promote one concurrency draft. A refusal holds the workflow's drafts back for the
   * current backoff (doubled once per re-check round, capped at `maxIdleInterval`).
   */
  private async promoteDraft(
    runId: string,
    owner: string,
    retry: (runId: string) => Promise<unknown>,
  ): Promise<unknown> {
    const promoted = await retry(runId);
    if (promoted !== null && promoted !== undefined) {
      this.heldDrafts.delete(owner);
      return promoted;
    }
    const now = Date.now();
    const held = this.heldDrafts.get(owner);
    if (held && held.recheckAt > now) return promoted; // already held this round
    const backoff = held
      ? Math.min(held.backoff * 2, resolveMaxIdleInterval(this.config))
      : this.config.staleCheckInterval;
    this.heldDrafts.set(owner, { recheckAt: now + backoff, backoff });
    if (!this.isPolling) this.armDiscovery(Math.min(this.discoveryInterval, backoff));
    return promoted;
  }

  private scopeOption(only?: string): { workflowId?: WorkflowScope } {
    const scope = this.scope(only);
    return scope === undefined ? {} : { workflowId: scope };
  }

  /** Keep ONE timer, for the earliest known draft deadline. */
  private armDeadline(at: Date): void {
    const when = at.getTime();
    if (this.deadlineAt !== undefined && this.deadlineAt <= when) return;
    this.clearDeadline();
    this.deadlineAt = when;
    this.deadlineTimer = setTimeout(
      () => {
        this.deadlineTimer = undefined;
        this.deadlineAt = undefined;
        if (!this.isStaleCheckActive) return;
        this.discoveryInterval = this.config.staleCheckInterval;
        if (this.isPolling) this.wake();
        else this.startPolling();
      },
      Math.max(0, when - Date.now()),
    );
    this.deadlineTimer.unref();
  }

  private schedulePoll(delay: number = this.currentInterval): void {
    if (!this.isPolling) return;

    // Stays at this time until the poll ENDS and re-arms — a hung poll shows up
    // as overdue in `isHealthy()`.
    this.metrics.scheduled(new Date(Date.now() + delay));
    this.pollInterval = setTimeout(async () => {
      this.pollInterval = undefined;
      this.pollRunning = true;
      try {
        await this.poll();
      } finally {
        this.pollRunning = false;
      }
      if (this.pollAgain) {
        this.pollAgain = false;
        this.schedulePoll(0);
      } else {
        this.schedulePoll();
      }
    }, delay);
    this.pollInterval.unref();
  }

  private async poll(only?: string): Promise<void> {
    const startTime = Date.now();

    try {
      // One read first: when nothing is due, the recovery and admission reads below would
      // all come back empty.
      const due = await this.probe('poll', this.currentInterval, only);
      if (!due || due.dueAt) {
        this.recordPollOutcome(startTime, 0, 0);
        return;
      }

      // ── Maintenance: recover runs that already COUNT as executing (stale
      // `running`, stuck `compensating`). Never gated by the execution cap —
      // stale runs occupy the very slots their recovery would free.
      const recovery = await this.recoverStuck(only);

      // ── Admission: new work, under the execution cap and ONE shared budget.
      // (`countRunning` is an observation, not a reservation — a cross-replica
      // hard cap needs a durable counter; this bounds each worker's intake.)
      const workflows = Math.max(1, this.routes.size);
      let budget = Math.min(this.config.maxWorkflowsPerPoll * workflows, this.freeSlots());
      if (this.config.maxConcurrentExecutions !== Infinity) {
        const activeCount = await this.read('poll', () =>
          this.repository.countRunning({ bypassTenant: true }),
        );
        budget = Math.min(budget, Math.max(0, this.config.maxConcurrentExecutions - activeCount));
      }
      // Everything below DISPATCHES into the pool and moves on — the claims
      // inside the callbacks keep concurrent drivers to one winner.
      const now = new Date();
      const repo = this.repository;
      const opts = { bypassTenant: true as const, ...this.scopeOption(only) };
      const draftOpts = { ...opts, ...this.skipDrafts() };
      const fetch = (query: (n: number) => Promise<RunRow[]>) => (n: number) =>
        this.read('poll', () => query(n));
      const categories: AdmissionCategory[] = [
        // Timer waits ready to resume (runs an in-memory timer will resume are skipped).
        {
          context: 'resume-workflow',
          fetch: fetch((n) => repo.getReadyToResume(now, n, opts)),
          work: (run) =>
            this.timers.has(run._id) ? null : () => this.resumeWorkflow(run._id, run.workflowId),
        },
        // Exponential-backoff retries: execute() re-runs the step.
        {
          context: 'retry-workflow',
          fetch: fetch((n) => repo.getReadyForRetry(now, n, opts)),
          work: (run, route) => callFor(route.retry, run._id),
        },
        // Orphaned childWorkflow / branchJoin waits (no listener after a crash):
        // engine.resume reconciles against the children.
        {
          context: 'resume-workflow',
          fetch: fetch((n) => repo.getChildWaitingRuns(now, n, opts)),
          work: (run) => () => this.resumeWorkflow(run._id, run.workflowId),
        },
        {
          context: 'resume-workflow',
          fetch: fetch((n) => repo.getBranchJoinWaitingRuns(now, n, opts)),
          work: (run) => () => this.resumeWorkflow(run._id, run.workflowId),
        },
        // Human/webhook waits past `expiresAt` resume WITH a timeout sentinel.
        {
          context: 'expire-wait',
          fetch: fetch((n) => repo.getExpiredWaits(now, n, opts)),
          work: (run, route) => callFor(route.expire, run._id),
        },
        // Due scheduled drafts — executeRetry() owns the draft→running claim.
        {
          context: 'execute-scheduled',
          fetch: fetch((n) => repo.getScheduledReady(now, n, opts)),
          work: (run, route) => callFor(route.retry, run._id),
        },
        // Concurrency-queued drafts awaiting a free slot.
        {
          context: 'promote-concurrency-draft',
          fetch: fetch((n) => repo.getConcurrencyDrafts(n, draftOpts)),
          work: (run, route) => {
            const retry = route.retry;
            if (!retry) return null;
            const owner = run.workflowId ?? route.workflowId;
            return () => this.promoteDraft(run._id, owner, retry);
          },
        },
        // Durable signals stranded by a crash between push and delivery.
        {
          context: 'deliver-signal',
          fetch: fetch((n) => repo.getSignalReadyRuns(n, opts)),
          work: (run, route) => callFor(route.deliverSignal, run._id),
        },
      ];

      const admitted = await this.admitFairly(categories, budget);
      let resumedCount = recovery.dispatched;
      for (const { category, runs } of admitted) {
        for (const run of runs) {
          const route = this.routeFor(run);
          if (!route) continue; // not ours: never run a foreign workflow's run
          const work = category.work(run, route);
          const owner = run.workflowId ?? route.workflowId;
          if (work && this.dispatch(run._id, owner, category.context, work, route)) resumedCount++;
        }
      }

      const totalWorkflows = admitted.reduce((sum, a) => sum + a.runs.length, 0) + recovery.found;
      this.recordPollOutcome(startTime, totalWorkflows, resumedCount);
    } catch (error) {
      const duration = Date.now() - startTime;
      this.metrics.recordPoll(duration, false, 0);
      this.consecutiveFailures++;

      this.emitError('poll', error);

      // Circuit breaker: Stop if too many failures
      if (this.consecutiveFailures >= this.config.maxConsecutiveFailures) {
        const payload = {
          error: new Error(
            `Circuit breaker triggered after ${this.consecutiveFailures} consecutive failures`,
          ),
          context: 'circuit-breaker',
        };
        for (const bus of this.buses()) bus.emit('scheduler:circuit-open', payload);
        this.stopPolling();
      }
    }
  }

  private recordPollOutcome(startTime: number, found: number, dispatched: number): void {
    this.metrics.recordPoll(Date.now() - startTime, true, found);
    this.consecutiveFailures = 0;

    if (this.config.adaptivePolling) {
      this.adjustInterval(found);
    }

    if (found === 0 && dispatched === 0) {
      // Respect the idleTimeout from the FIRST empty poll.
      if (!this.idleTimer) {
        this.resetIdleTimer();
      }
    } else if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /**
   * Maintenance phase of a poll: recover runs left `running` (stale heartbeat)
   * or `compensating` / `failed`-awaiting-saga after a crash. Has its own
   * budget and is NEVER gated by `maxConcurrentExecutions` or by the dispatch
   * pool being full — a pool busy with long steps must not delay crash recovery.
   */
  private async recoverStuck(only?: string): Promise<{ found: number; dispatched: number }> {
    const budget = this.config.maxWorkflowsPerPoll * Math.max(1, this.routes.size);
    const threshold = this.config.staleThreshold;
    const opts = { bypassTenant: true as const, ...this.scopeOption(only) };
    let found = 0;
    let dispatched = 0;

    // Stale running — streamed; the loop breaks at the budget.
    this.metrics.countRead('recovery');
    for await (const run of this.repository.cursorStaleRunning(threshold, opts)) {
      if (found >= budget) break;
      found++;
      const route = this.routeFor(run);
      if (!route?.recoverStale) {
        logger.warn(`Stale workflow detected but no recovery callback set`, { runId: run._id });
        continue;
      }
      const recover = route.recoverStale;
      if (
        this.dispatch(
          run._id,
          run.workflowId,
          'recover-stale',
          () => recover(run._id, threshold),
          route,
        )
      ) {
        dispatched++;
      }
    }

    // Stuck sagas: a crashed rollback (stale `compensating`) or a crash before
    // the saga was entered (`failed` + `compensationDue`).
    if (found < budget) {
      const stuck = await this.read('recovery', () =>
        this.repository.getStaleCompensatingRuns(threshold, budget - found, opts),
      );
      for (const run of stuck) {
        found++;
        const route = this.routeFor(run);
        const recover = route?.recoverCompensation;
        if (!recover) continue;
        if (
          this.dispatch(
            run._id,
            run.workflowId,
            'recover-compensation',
            () => recover(run._id, threshold),
            route,
          )
        ) {
          dispatched++;
        }
      }
    }

    return { found, dispatched };
  }

  /** Resume one run on its own engine, recording the outcome. Never throws. */
  private async resumeWorkflow(runId: string, workflowId?: string): Promise<void> {
    const route = this.routeFor(
      workflowId === undefined || workflowId === '*' ? { _id: runId } : { _id: runId, workflowId },
    );
    if (!route) return;
    try {
      await route.resume(runId);
      this.metrics.recordResume(true);
    } catch (error) {
      this.emitError('resume-workflow', error, runId, route);
      this.metrics.recordResume(false);
    }
  }

  private adjustInterval(workflowCount: number): void {
    const { minPollInterval, maxPollInterval, basePollInterval } = this.config;

    if (workflowCount === 0) {
      this.currentInterval = maxPollInterval;
    } else if (workflowCount >= 100) {
      this.currentInterval = minPollInterval;
    } else if (workflowCount >= 10) {
      this.currentInterval = basePollInterval / 2;
    } else {
      this.currentInterval = basePollInterval;
    }

    this.metrics.start(this.currentInterval);
  }

  /**
   * Polling stops after `idleTimeout` of empty polls. A wait with no deadline does not keep it
   * alive, and pending in-memory timers survive the stop (they resume their runs directly).
   */
  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }

    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      logger.info('No due work for idle timeout - stopping polling');
      this.stopPolling();
      // Drafts held behind a full slot are no reason to look again soon: keep their backoff.
      let interval = this.config.staleCheckInterval;
      for (const { backoff } of this.heldDrafts.values()) interval = Math.max(interval, backoff);
      this.discoveryInterval = interval;
      if (this.isStaleCheckActive) {
        this.armDiscovery(Math.min(this.discoveryInterval, this.nextDraftRecheck()));
      }
    }, this.config.idleTimeout);
    this.idleTimer.unref();
  }
}
