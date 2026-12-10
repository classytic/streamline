/**
 * `role: 'producer'` writes runs and never executes them: no scheduler, no step, no
 * recovery. A separate worker engine (same workflow id, own container) runs what it wrote.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SmartScheduler } from '../../src/execution/smart-scheduler.js';
import { createWorkflow, type StartOptions, type Workflow } from '../../src/workflow/define.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

let seq = 0;
const producers: Workflow<Record<string, unknown>, { n: number }>[] = [];

afterEach(() => {
  for (const p of producers.splice(0)) p.shutdown();
  vi.restoreAllMocks();
});

function setup() {
  const ran = { producer: 0, worker: 0 };
  const id = `producer-role-${++seq}`;
  const startIfNeeded = vi.spyOn(SmartScheduler.prototype, 'startIfNeeded');
  const start = vi.spyOn(SmartScheduler.prototype, 'start');
  // No autoExecute override: the role alone must keep this process from executing.
  const producer = createWorkflow<Record<string, unknown>, { n: number }>(id, {
    role: 'producer',
    container: env.container,
    steps: {
      first: async () => {
        ran.producer++;
      },
      second: async () => {
        ran.producer++;
      },
    },
  });
  producers.push(producer);
  const schedulerCallsAtBoot = startIfNeeded.mock.calls.length + start.mock.calls.length;
  return { ran, producer, startIfNeeded, start, schedulerCallsAtBoot };
}

describe("createWorkflow(id, { role: 'producer' })", () => {
  it('enqueues a run that a separate worker executes; the producer runs no step and starts no scheduler', async () => {
    const { ran, producer, startIfNeeded, start, schedulerCallsAtBoot } = setup();
    expect(schedulerCallsAtBoot).toBe(0);

    const run = await producer.start({ n: 1 }, { idempotencyKey: 'op-1' });
    expect(run.status).toBe('draft');
    expect(run.scheduling?.executionTime).toBeInstanceOf(Date);
    expect(startIfNeeded.mock.calls.length + start.mock.calls.length).toBe(0);
    expect(producer.engine.getSchedulerStats().isPolling).toBe(false);

    // Idempotent enqueue: the same key returns the same pending run.
    const again = await producer.start({ n: 1 }, { idempotencyKey: 'op-1' });
    expect(again._id).toBe(run._id);

    const worker = env.worker(producer, {
      steps: {
        first: async () => {
          ran.worker++;
        },
        second: async () => {
          ran.worker++;
        },
      },
    });
    await worker.engine.pollScheduler();
    const done = await env.until(run._id, 'done');

    expect(done.steps.map((s) => s.status)).toEqual(['done', 'done']);
    expect(ran).toEqual({ producer: 0, worker: 2 });
  });

  it('scheduledExecutionTime is public: the run waits for it', async () => {
    const { ran, producer } = setup();
    const at = new Date(Date.now() + 60 * 60 * 1000);
    const options: StartOptions = { scheduledExecutionTime: at };
    const run = await producer.start({ n: 2 }, options);
    expect(run.status).toBe('draft');
    expect(run.scheduling?.executionTime?.getTime()).toBe(at.getTime());

    const worker = env.worker(producer, {
      steps: { first: async () => {}, second: async () => {} },
    });
    await worker.engine.pollScheduler();
    expect((await env.runs.get(run._id))?.status).toBe('draft');
    expect(ran.producer).toBe(0);
  });

  it('refuses every execute-only call loudly', async () => {
    const { producer } = setup();
    const run = await producer.start({ n: 3 });
    const refused = /role 'producer'/;
    await expect(producer.execute(run._id)).rejects.toThrow(refused);
    await expect(producer.resume(run._id)).rejects.toThrow(refused);
    await expect(producer.resumeOperator(run._id)).rejects.toThrow(refused);
    await expect(producer.rewindTo(run._id, 'first')).rejects.toThrow(refused);
    await expect(producer.signal(run._id, 'go')).rejects.toThrow(refused);
    await expect(producer.engine.pollScheduler()).rejects.toThrow(refused);
  });

  it('refuses autoExecute: true with a producer role at definition time', () => {
    expect(() =>
      createWorkflow(`producer-role-${++seq}`, {
        role: 'producer',
        autoExecute: true,
        container: env.container,
        steps: { only: async () => {} },
      }),
    ).toThrow(/autoExecute/);
  });
});
