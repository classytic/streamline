/**
 * A run reads `waiting` only once the database holds it. `get()` serves the engine
 * cache, which holds the object the executor updates; were that object marked
 * `waiting` before the write landed, a `resume()` in the gap would fail its
 * `steps.N.status: 'waiting'` CAS, be taken for a lost race, and drop the payload.
 */

import { describe, expect, it, vi } from 'vitest';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

type UpdateOne = (typeof env.container.repository)['updateOne'];

const setsStepWaiting = (update: Parameters<UpdateOne>[1]): boolean => {
  const set = (update as { $set?: Record<string, unknown> }).$set ?? {};
  return Object.entries(set).some(([k, v]) => /^steps\.\d+\.status$/.test(k) && v === 'waiting');
};

describe('wait → resume visibility', () => {
  it('does not report waiting before the wait is written, and the resume then completes', async () => {
    const wf = env.workflow('wait-visibility', {
      steps: {
        submit: async () => ({ submitted: true }),
        approve: async (ctx) => ctx.wait('approve this'),
        finish: async (ctx) => ({ decision: ctx.getOutput('approve') }),
      },
    });

    const repo = env.container.repository;
    const original: UpdateOne = repo.updateOne.bind(repo);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedWaitWrite!: () => void;
    const held = new Promise<void>((resolve) => {
      reachedWaitWrite = resolve;
    });
    const spy = vi.spyOn(repo, 'updateOne').mockImplementation((async (filter, update, options) => {
      if (setsStepWaiting(update)) {
        reachedWaitWrite();
        await gate;
      }
      return original(filter, update, options);
    }) as UpdateOne);

    const { _id: runId } = await wf.start({});
    try {
      const executing = wf.execute(runId);
      await held;

      expect((await wf.get(runId))?.status).not.toBe('waiting');
      expect((await env.runs.get(runId))?.status).not.toBe('waiting');

      release();
      await executing;
    } finally {
      release();
      spy.mockRestore();
    }

    expect((await wf.get(runId))?.status).toBe('waiting');

    await wf.resume(runId, { approved: true });
    const done = await env.until(runId, 'done');
    expect(done.steps.find((s) => s.stepId === 'finish')?.output).toEqual({
      decision: { approved: true },
    });
  });
});
