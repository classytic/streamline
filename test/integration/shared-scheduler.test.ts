/**
 * One scheduler per process for all workflows on a repository: idle traffic is one read per
 * discovery tick whatever the workflow count, the tick backs off to `maxIdleInterval`, work
 * from another process is found within that ceiling (at once over a shared transport), an
 * in-process producer wakes it at once, and a run only ever reaches its own workflow's engine.
 */

import { EventEmitter } from 'node:events';
import type { DomainEvent, EventHandler, EventTransport } from '@classytic/primitives/events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCHEDULER_CONFIG,
  type SchedulerReadsPayload,
  type SchedulerRoute,
  SmartScheduler,
  type SmartSchedulerConfig,
} from '../../src/execution/smart-scheduler.js';
import { SchedulerConfigError } from '../../src/utils/errors.js';
import { createWorkflow, type Workflow } from '../../src/workflow/define.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fast pickup while busy, a short idle ceiling, so backoff completes inside a test. */
const IDLE: Partial<SmartSchedulerConfig> = {
  staleCheckInterval: 50,
  maxIdleInterval: 400,
  basePollInterval: 50,
  minPollInterval: 50,
  maxPollInterval: 50,
  idleTimeout: 200,
  telemetryInterval: 0,
};

const owned: Array<{ shutdown(): void }> = [];
afterEach(() => {
  for (const w of owned.splice(0)) w.shutdown();
});

/** A transport two "processes" share (what Redis would be), not the in-process default. */
function remoteTransport(): EventTransport {
  const wire = new EventEmitter();
  return {
    name: 'test-remote',
    async publish(event: DomainEvent) {
      wire.emit(event.type, event);
    },
    async subscribe(pattern: string, handler: EventHandler) {
      const fn = (e: DomainEvent) => void handler(e);
      wire.on(pattern, fn);
      return () => wire.off(pattern, fn);
    },
  };
}

describe('shared scheduler — idle traffic', () => {
  it('11 idle workflows cost at most one read per ceiling interval after backoff', async () => {
    const wfs = Array.from({ length: 11 }, (_, i) =>
      env.workflow(`idle-${i}`, {
        scheduler: IDLE,
        steps: { only: async () => ({}) },
      }),
    );
    // A wait with no deadline is not due-able work: it must not keep the scheduler busy.
    await env.runs.waitingFor(wfs[0] as Workflow<Record<string, unknown>>, 'approval');

    const stats = () => wfs[0]?.engine.getSchedulerStats();
    await env.eventually(
      () => stats()?.discoveryInterval === IDLE.maxIdleInterval && stats()?.isPolling === false,
      { timeout: 5_000 },
    );
    // Every engine is on the one scheduler.
    expect(new Set(stats()?.workflowIds)).toEqual(new Set(wfs.map((w) => w.engine.definition.id)));
    for (const wf of wfs) expect(wf.engine.getSchedulerStats().reads).toEqual(stats()?.reads);

    const window = 2_000;
    const before = stats()?.reads;
    const trace = await env.trace(() => sleep(window));
    const after = stats()?.reads;

    const ceiling = IDLE.maxIdleInterval as number;
    const allowed = Math.ceil(window / ceiling) + 1;
    // Counted by the database driver (every command) and by the scheduler's own telemetry.
    expect(trace.commands.length).toBeLessThanOrEqual(allowed);
    expect((after?.discovery ?? 0) - (before?.discovery ?? 0)).toBeLessThanOrEqual(allowed);
    expect(after?.poll).toBe(before?.poll);
    expect(after?.recovery).toBe(before?.recovery);
  });

  it('counts reads by loop and emits them as scheduler:reads', async () => {
    const wf = env.workflow('reads-event', {
      scheduler: { ...IDLE, telemetryInterval: 100 },
      steps: { only: async () => ({}) },
    });
    const seen: SchedulerReadsPayload[] = [];
    wf.container.eventBus.on('scheduler:reads', (p) => seen.push(p));
    await env.runs.scheduledDue(wf);
    await env.eventually(() => seen.some((p) => p.reads.poll > 0 && p.reads.discovery > 0), {
      timeout: 3_000,
    });
    const last = seen.at(-1);
    expect(last?.workflowIds).toEqual([wf.engine.definition.id]);
    expect(last?.queriesPerMinute).toBeGreaterThan(0);
    expect(wf.engine.getSchedulerStats().reads.recovery).toBeGreaterThan(0);
  });
});

describe('shared scheduler — waking', () => {
  it('a run another process wrote is picked up within the idle ceiling', async () => {
    const wf = env.workflow('cross-process', {
      scheduler: IDLE,
      steps: { only: async () => ({ ran: true }) },
    });
    const ceiling = IDLE.maxIdleInterval as number;
    await env.eventually(() => wf.engine.getSchedulerStats().discoveryInterval === ceiling, {
      timeout: 5_000,
    });
    // Backoff stops at the ceiling: several ticks later the tick is still the ceiling.
    await sleep(3 * ceiling);
    expect(wf.engine.getSchedulerStats().discoveryInterval).toBe(ceiling);

    // Written straight to the collection: no in-process signal, no transport.
    const run = await env.runs.scheduledDue(wf);
    const writtenAt = Date.now();
    await env.until(run._id, 'done', { timeout: 3_000 });
    expect(Date.now() - writtenAt).toBeLessThanOrEqual((IDLE.maxIdleInterval as number) + 300);
  });

  it('discovery still runs after a busy spell: a later run from another process is picked up', async () => {
    const wf = env.workflow('after-busy', {
      scheduler: IDLE,
      steps: { only: async () => ({ ran: true }) },
    });
    // Busy: polling runs, and discovery ticks fire while it does.
    const first = await env.runs.scheduledDue(wf);
    await env.until(first._id, 'done', { timeout: 3_000 });
    await env.eventually(() => wf.engine.getSchedulerStats().isPolling === false, {
      timeout: 5_000,
    });
    const ceiling = IDLE.maxIdleInterval as number;
    await sleep(2 * ceiling);

    const later = await env.runs.scheduledDue(wf);
    const writtenAt = Date.now();
    await env.until(later._id, 'done', { timeout: 3_000 });
    expect(Date.now() - writtenAt).toBeLessThanOrEqual(ceiling + 300);
  });

  it('a remote start on a shared transport wakes the scheduler at once', async () => {
    const transport = remoteTransport();
    const id = 'remote-wake';
    const workerContainer = env.createContainer({ eventTransport: transport });
    const worker = createWorkflow(id, {
      container: workerContainer,
      autoExecute: false,
      scheduler: { ...IDLE, maxIdleInterval: 30_000 },
      steps: { only: async () => ({ ran: true }) },
    });
    owned.push(worker);
    await env.eventually(() => worker.engine.getSchedulerStats().discoveryInterval >= 1_600, {
      timeout: 5_000,
    });

    // Another process: wrote the run, published its start on the shared transport.
    const run = await env.runs.scheduledDue(worker);
    const writtenAt = Date.now();
    await transport.publish({
      type: 'streamline:workflow.started',
      payload: { runId: run._id },
      meta: { id: `evt-${run._id}`, timestamp: new Date() },
    } as DomainEvent);
    await env.until(run._id, 'done', { timeout: 3_000 });
    expect(Date.now() - writtenAt).toBeLessThan(1_000);
  });

  it('an in-process producer start is picked up at once', async () => {
    const id = 'in-process-wake';
    const producer = createWorkflow(id, {
      role: 'producer',
      container: env.createContainer(),
      steps: { only: async () => ({}) },
    });
    owned.push(producer);
    const worker = env.worker(producer, {
      scheduler: { ...IDLE, maxIdleInterval: 30_000 },
      steps: { only: async () => ({ ran: true }) },
    });
    await env.eventually(() => worker.engine.getSchedulerStats().discoveryInterval >= 1_600, {
      timeout: 5_000,
    });

    const startedAt = Date.now();
    const run = await producer.start({});
    await env.until(run._id, 'done', { timeout: 3_000 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

describe('shared scheduler — dispatch stays per workflow', () => {
  it('a run goes only to the route of its own workflow; an unattached workflow is never read', async () => {
    const s = new SmartScheduler(env.container.repository, undefined, {
      ...DEFAULT_SCHEDULER_CONFIG,
      ...IDLE,
    } as SmartSchedulerConfig);
    const route = (workflowId: string): SchedulerRoute & { retry: ReturnType<typeof vi.fn> } => ({
      workflowId,
      resume: vi.fn(async () => {}),
      retry: vi.fn(async (_runId: string) => {}),
    });
    const a = route('owner-a');
    const b = route('owner-b');
    s.attach(a);
    s.attach(b); // attached last: a route lookup that ignored workflowId would pick B
    try {
      const runA = await env.runs.scheduledDue('owner-a');
      const runB = await env.runs.scheduledDue('owner-b');
      const runC = await env.runs.scheduledDue('owner-c');
      const trace = await env.trace(async () => {
        await s.pollOnce();
        await s.drain();
      });
      // Every read is scoped to the attached workflows, so C's run is never even returned.
      const reads = trace.commands.filter((c) => c.collection === 'workflow_runs');
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        const filter = JSON.stringify(read.command.filter ?? read.command.query ?? {});
        expect(filter).toContain('"$in":["owner-a","owner-b"]');
      }
      expect(a.retry.mock.calls.map(([id]) => id)).toEqual([runA._id]);
      expect(b.retry.mock.calls.map(([id]) => id)).toEqual([runB._id]);
      expect(JSON.stringify([...a.retry.mock.calls, ...b.retry.mock.calls])).not.toContain(
        runC._id,
      );
    } finally {
      s.stop();
    }
  });

  it('engines sharing a scheduler each run only their own runs', async () => {
    const ranOn: Record<string, string[]> = { a: [], b: [] };
    const wa = env.workflow('engine-a', {
      scheduler: IDLE,
      steps: {
        only: async (ctx) => {
          ranOn.a?.push(ctx.runId);
        },
      },
    });
    const wb = env.workflow('engine-b', {
      scheduler: IDLE,
      steps: {
        only: async (ctx) => {
          ranOn.b?.push(ctx.runId);
        },
      },
    });
    expect(wa.engine.getSchedulerStats().workflowIds).toContain(wb.engine.definition.id);
    const runA = await env.runs.scheduledDue(wa);
    const runB = await env.runs.scheduledDue(wb);
    await env.until(runA._id, 'done', { timeout: 3_000 });
    await env.until(runB._id, 'done', { timeout: 3_000 });
    expect(ranOn).toEqual({ a: [runA._id], b: [runB._id] });
  });
});

describe('shared scheduler — drafts behind a full concurrency slot', () => {
  /** Run 1 holds the only slot on a wait with no deadline; run 2 is queued as a draft. */
  async function heldSlot(id: string, scheduler: Partial<SmartSchedulerConfig>) {
    const wf = env.workflow<{ userId: string }, { userId: string }>(id, {
      scheduler,
      steps: { hold: async (ctx) => ctx.wait('hold the slot') },
      concurrency: { limit: 1, key: (input) => input.userId },
      context: (input) => ({ userId: input.userId }),
    });
    const holder = await wf.start({ userId: 'u1' });
    await wf.execute(holder._id);
    expect((await env.runs.get(holder._id))?.status).toBe('waiting');
    const draft = await wf.start({ userId: 'u1' });
    expect(draft.status).toBe('draft');
    return { wf, holder, draft };
  }

  it('a blocked draft backs off to the idle ceiling instead of polling at the base interval', async () => {
    const { wf, draft } = await heldSlot('held-backoff', IDLE);
    const ceiling = IDLE.maxIdleInterval as number;
    const attempts = vi.spyOn(wf.container.repository, 'countActiveByConcurrencyKey');
    await env.eventually(
      () =>
        wf.engine.getSchedulerStats().isPolling === false &&
        wf.engine.getSchedulerStats().discoveryInterval === ceiling,
      { timeout: 5_000 },
    );

    const window = 2_000;
    attempts.mockClear();
    const trace = await env.trace(() => sleep(window));
    // One promotion attempt per ceiling, not one per base interval (40 in this window).
    const rechecks = Math.ceil(window / ceiling) + 1;
    expect(attempts.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(attempts.mock.calls.length).toBeLessThanOrEqual(rechecks);
    // A re-check is one short polling spell (about 20 reads), not a poll every base interval.
    expect(trace.commands.length).toBeLessThanOrEqual(rechecks * 25);
    expect((await env.runs.get(draft._id))?.status).toBe('draft');
  });

  it('a slot released in this process promotes the draft at once', async () => {
    const { wf, holder, draft } = await heldSlot('held-release', {
      ...IDLE,
      maxIdleInterval: 30_000,
    });
    const attempts = vi.spyOn(wf.container.repository, 'countActiveByConcurrencyKey');
    await env.eventually(() => wf.engine.getSchedulerStats().discoveryInterval >= 1_600, {
      timeout: 8_000,
    });
    // Release just after a failed re-check: the next one is at least 3.2 s away.
    const seen = attempts.mock.calls.length;
    await env.eventually(() => attempts.mock.calls.length > seen, { timeout: 8_000 });
    await sleep(50);
    const releasedAt = Date.now();
    await wf.engine.cancel(holder._id);
    await env.until(draft._id, 'waiting', { timeout: 5_000 });
    expect(Date.now() - releasedAt).toBeLessThan(1_000);
  });

  it('a slot released by another process promotes the draft within the idle ceiling', async () => {
    const { wf, holder, draft } = await heldSlot('held-remote', IDLE);
    const ceiling = IDLE.maxIdleInterval as number;
    await env.eventually(() => wf.engine.getSchedulerStats().isPolling === false, {
      timeout: 5_000,
    });
    await sleep(3 * ceiling);
    // Another process ended the holder: a write to the collection, no in-process signal.
    await wf.container.repository.updateOne(
      { _id: holder._id },
      { $set: { status: 'cancelled', endedAt: new Date() } },
      { bypassTenant: true },
    );
    const releasedAt = Date.now();
    await env.until(draft._id, 'waiting', { timeout: 3_000 });
    expect(Date.now() - releasedAt).toBeLessThanOrEqual(ceiling + 300);
  });
});

describe('scheduler config validation', () => {
  it('refuses an idle ceiling below its floor and inverted interval pairs, with a coded error', () => {
    let n = 0;
    const make = (scheduler: Partial<SmartSchedulerConfig>) => () =>
      createWorkflow(`invalid-${++n}`, {
        container: env.container,
        autoExecute: false,
        scheduler,
        steps: { only: async () => ({}) },
      });
    expect(make({ staleCheckInterval: 5_000, maxIdleInterval: 1_000 })).toThrow(
      SchedulerConfigError,
    );
    expect(make({ maxIdleInterval: 30_000 })).toThrow(/below staleCheckInterval/); // default 5 min
    expect(make({ minPollInterval: 5_000, basePollInterval: 1_000 })).toThrow(
      /minPollInterval .* is above basePollInterval/,
    );
    expect(make({ basePollInterval: 0 })).toThrow(/positive number/);
    expect(make({ dispatchConcurrency: 0 })).toThrow(/positive integer/);
    try {
      make({ staleCheckInterval: 2_000, maxIdleInterval: 1_000 })();
    } catch (err) {
      expect(err).toMatchObject({ code: 'workflow.config.invalid_scheduler', status: 400 });
    }
    // Fast pickup while busy with a separate idle ceiling is valid.
    const ok = make({
      staleCheckInterval: 2_000,
      basePollInterval: 2_000,
      minPollInterval: 2_000,
      maxPollInterval: 2_000,
      maxIdleInterval: 60_000,
    })();
    ok.shutdown();
  });
});
