/**
 * One `SmartScheduler` per process for each (repository, scheduler config): every worker
 * engine on it attaches a route, so N workflows cost one discovery read per tick, not N.
 * Producers never attach. The last engine to detach stops and drops the scheduler.
 */

import type { EventTransport } from '@classytic/primitives/events';
import { STREAMLINE_EVENTS } from '../events/event-constants.js';
import { InProcessStreamlineBus } from '../events/in-process-bus.js';
import type { WorkflowRunRepository } from '../storage/run.repository.js';
import { logger } from '../utils/logger.js';
import {
  type SchedulerRoute,
  type SchedulerStats,
  SmartScheduler,
  type SmartSchedulerConfig,
} from './smart-scheduler.js';

/** What an engine holds: its view of the shared scheduler, scoped to its own workflow. */
export interface SchedulerHandle {
  startIfNeeded(): Promise<boolean>;
  start(): void;
  /** Detach this engine; the scheduler stops when no engine is left on it. */
  stop(): void;
  scheduleResume(runId: string, resumeAt: Date): void;
  cancelSchedule(runId: string): void;
  getStats(): SchedulerStats;
  isHealthy(): boolean;
  /** One poll of this engine's workflow only. */
  pollOnce(): Promise<void>;
  /** Await this engine's in-flight runs. */
  drain(): Promise<void>;
}

interface Shared {
  scheduler: SmartScheduler;
  key: string;
  engines: number;
  /** Remote-start subscriptions, one per transport, ref-counted by engine. */
  transports: Map<EventTransport, { refs: number; unsubscribe?: () => void; closed: boolean }>;
}

const byRepository = new WeakMap<WorkflowRunRepository, Map<string, Shared>>();
/** Every live shared scheduler, for `wakeSchedulers`. */
const live = new Set<Shared>();

/** Scheduler config that changes scheduler behaviour; engines differing here get separate schedulers. */
function configKey(config: SmartSchedulerConfig): string {
  const { heartbeatInterval: _engineOnly, ...rest } = config;
  return JSON.stringify(rest, (_k, v) => (v === Infinity ? 'Infinity' : v));
}

/**
 * A remote producer's `workflow.started`, arriving over a shared transport (Redis, Kafka),
 * wakes the scheduler. The in-process default transport carries only local events, which
 * wake it directly.
 */
function subscribeRemoteStarts(shared: Shared, transport: EventTransport): void {
  const entry = shared.transports.get(transport);
  if (entry) {
    entry.refs++;
    return;
  }
  const created: { refs: number; unsubscribe?: () => void; closed: boolean } = {
    refs: 1,
    closed: false,
  };
  shared.transports.set(transport, created);
  if (transport instanceof InProcessStreamlineBus || !transport.subscribe) return;
  transport
    .subscribe(STREAMLINE_EVENTS.WORKFLOW_STARTED, async () => {
      shared.scheduler.wake();
    })
    .then((unsubscribe) => {
      if (created.closed) unsubscribe();
      else created.unsubscribe = unsubscribe;
    })
    .catch((error: unknown) => {
      logger.warn('[streamline] scheduler could not subscribe to remote starts', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function releaseTransport(shared: Shared, transport: EventTransport): void {
  const entry = shared.transports.get(transport);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  entry.closed = true;
  entry.unsubscribe?.();
  shared.transports.delete(transport);
}

/**
 * Attach one worker engine's route to the process's shared scheduler for this repository and
 * config, creating it on first use.
 */
export function attachToSharedScheduler(
  repository: WorkflowRunRepository,
  config: SmartSchedulerConfig,
  route: SchedulerRoute,
  transport?: EventTransport,
): SchedulerHandle {
  let pools = byRepository.get(repository);
  if (!pools) {
    pools = new Map();
    byRepository.set(repository, pools);
  }
  const key = configKey(config);
  let shared = pools.get(key);
  if (!shared) {
    shared = {
      scheduler: new SmartScheduler(repository, undefined, config),
      key,
      engines: 0,
      transports: new Map(),
    };
    pools.set(key, shared);
    live.add(shared);
  }
  const s = shared;
  s.engines++;
  const detach = s.scheduler.attach(route);
  if (transport) subscribeRemoteStarts(s, transport);

  let attached = true;
  const workflowId = route.workflowId;
  return {
    startIfNeeded: () => s.scheduler.startIfNeeded(),
    start: () => s.scheduler.start(),
    stop: () => {
      if (!attached) return;
      attached = false;
      detach();
      if (transport) releaseTransport(s, transport);
      s.engines--;
      if (s.engines === 0) {
        s.scheduler.stop();
        if (pools.get(s.key) === s) pools.delete(s.key);
        live.delete(s);
      }
    },
    scheduleResume: (runId, resumeAt) => s.scheduler.scheduleResume(runId, resumeAt, workflowId),
    cancelSchedule: (runId) => s.scheduler.cancelSchedule(runId),
    getStats: () => {
      const stats = s.scheduler.getStats();
      return attached ? stats : { ...stats, isPolling: false };
    },
    isHealthy: () => s.scheduler.isHealthy(),
    pollOnce: () => s.scheduler.pollOnce(workflowId),
    drain: () => s.scheduler.drain(workflowId),
  };
}

/** A scheduler handle that does nothing: a producer's (it never executes, so never polls). */
export function detachedSchedulerHandle(config: SmartSchedulerConfig): SchedulerHandle {
  const stats: SchedulerStats = {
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
    reads: { discovery: 0, poll: 0, recovery: 0 },
    queriesPerMinute: 0,
    discoveryInterval: config.staleCheckInterval,
    workflowIds: [],
  };
  return {
    startIfNeeded: async () => false,
    start: () => {},
    stop: () => {},
    scheduleResume: () => {},
    cancelSchedule: () => {},
    getStats: () => ({ ...stats, reads: { ...stats.reads } }),
    isHealthy: () => true,
    pollOnce: async () => {},
    drain: async () => {},
  };
}

/**
 * Work for `workflowId` was just written in this process (an in-process producer's start):
 * wake every shared scheduler serving it, now, instead of at its next idle tick.
 */
export function wakeSchedulers(workflowId: string): void {
  for (const shared of live) {
    if (shared.scheduler.serves(workflowId)) shared.scheduler.wake();
  }
}

/** A concurrency slot of `workflowId` was released in this process: re-check its held drafts. */
export function notifySlotReleased(workflowId: string): void {
  for (const shared of live) {
    if (shared.scheduler.serves(workflowId)) shared.scheduler.slotReleased(workflowId);
  }
}
