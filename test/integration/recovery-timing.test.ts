/**
 * Crash-detection timing is configured per workflow: `heartbeatInterval`, `staleThreshold` and
 * `staleCheckInterval` / `maxIdleInterval` under `scheduler`. A live run keeps beating and is never
 * reclaimed; a killed one is recovered within `staleThreshold + maxIdleInterval` (the idle tick's
 * ceiling); a threshold under twice the heartbeat is refused at createWorkflow.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkflow, type Workflow } from '../../src/workflow/define.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

const TIMING = {
  heartbeatInterval: 100,
  staleThreshold: 400,
  staleCheckInterval: 100,
  maxIdleInterval: 100,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
const owned: Workflow<Record<string, unknown>, unknown>[] = [];
afterEach(() => {
  for (const w of owned.splice(0)) w.shutdown();
  vi.restoreAllMocks();
});

describe('recovery timing', () => {
  it('a live run is never reclaimed; a killed one is recovered within staleThreshold + maxIdleInterval', async () => {
    const id = `recovery-timing-${++seq}`;
    const producer = createWorkflow<Record<string, unknown>, unknown>(id, {
      role: 'producer',
      container: env.container,
      scheduler: TIMING,
      steps: { slow: async () => {} },
    });
    owned.push(producer);

    let startedOnA = 0;
    const a = env.worker(producer, {
      scheduler: TIMING,
      steps: {
        slow: async () => {
          startedOnA++;
          await new Promise(() => {}); // a step that outlives its process
        },
      },
    });
    const run = await producer.start({});
    await a.engine.pollScheduler({ wait: false });
    await env.until(run._id, (r) => r.steps[0]?.status === 'running');

    let recoveredAt = 0;
    const b = env.worker(producer, {
      scheduler: TIMING,
      steps: {
        slow: async () => {
          recoveredAt ||= Date.now();
        },
      },
    });

    // Alive: A beats every 100 ms, so B never sees the run as stale.
    await sleep(TIMING.staleThreshold * 4);
    expect(recoveredAt, 'a live run was reclaimed').toBe(0);
    expect((await env.runs.get(run._id))?.status).toBe('running');

    // Kill A: its process writes nothing more (a frozen or dead worker).
    vi.spyOn(a.container.repository, 'updateOne').mockImplementation(() => new Promise(() => {}));
    const killedAt = Date.now();

    await env.until(run._id, 'done', { timeout: 5000 });
    const bound = TIMING.staleThreshold + TIMING.maxIdleInterval + TIMING.heartbeatInterval;
    expect(startedOnA).toBe(1);
    expect(recoveredAt - killedAt).toBeLessThanOrEqual(bound + 300);
    void b;
  });

  it('refuses a staleThreshold under twice the heartbeat, with a coded error', () => {
    const define = (scheduler: Record<string, number>) =>
      createWorkflow(`recovery-timing-${++seq}`, {
        container: env.container,
        autoExecute: false,
        scheduler,
        steps: { only: async () => {} },
      });

    for (const scheduler of [
      { heartbeatInterval: 1000, staleThreshold: 1500 },
      { staleThreshold: 30_000 }, // default heartbeat 30 s
      { heartbeatInterval: 0 },
    ]) {
      let caught: unknown;
      try {
        owned.push(define(scheduler));
      } catch (err) {
        caught = err;
      }
      expect(caught, JSON.stringify(scheduler)).toMatchObject({
        code: 'workflow.config.invalid_recovery_timing',
        status: 400,
      });
    }

    owned.push(define({ heartbeatInterval: 1000, staleThreshold: 2000 }));
    owned.push(define({ staleThreshold: 60_000 }));
  });
});
