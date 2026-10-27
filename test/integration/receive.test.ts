/**
 * `ctx.receive(name)` — a durable mid-step await that CONTINUES the step.
 *
 * `ctx.waitFor(name)` completes the step with the signal's payload. `receive`
 * returns the payload to the handler instead: a queued signal is consumed
 * without suspending; otherwise the step suspends, and delivery re-runs it
 * (checkpoint + dedupe cache intact) so `receive` can take the signal from the
 * inbox — which is what lets it work inside `ctx.loop`.
 */

import { describe, expect, it } from 'vitest';
import { InvalidStateError } from '../../src/index.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

/** The slice of a workflow `countWaits` subscribes through. */
interface WithBus {
  container: { eventBus: { on: (e: string, fn: (p: unknown) => void) => void } };
}

/** Count `step:waiting` emissions for one run on the workflow's bus. */
function countWaits(wf: WithBus) {
  const seen: string[] = [];
  wf.container.eventBus.on('step:waiting', (p) => {
    seen.push((p as { runId: string }).runId);
  });
  return (runId: string) => seen.filter((id) => id === runId).length;
}

describe('ctx.receive', () => {
  it('returns a signal already in the inbox without suspending', async () => {
    let calls = 0;
    const wf = env.workflow('receive-queued', {
      steps: {
        gate: async (ctx) => {
          calls++;
          const data = await ctx.receive<{ by: string }>('approved');
          return { got: data.by };
        },
      },
    });
    const waits = countWaits(wf);
    const run = await wf.start({});
    expect((await wf.signal(run._id, 'approved', { by: 'ops' })).status).toBe('queued');

    const result = await wf.execute(run._id);
    expect(result.status).toBe('done');
    expect(result.output).toEqual({ got: 'ops' });
    expect(calls).toBe(1);
    expect(waits(run._id)).toBe(0);

    const stored = await env.runs.get(run._id);
    expect(stored?.signals ?? []).toEqual([]);
    expect(stored?.steps[0]?.dedupeCache?.['receive:approved']).toMatchObject({
      data: { by: 'ops' },
    });
  });

  it('suspends, then the SAME step continues with the delivered payload', async () => {
    let calls = 0;
    const wf = env.workflow('receive-suspend', {
      steps: {
        compute: async (ctx) => {
          calls++;
          const { n } = await ctx.receive<{ n: number }>('input');
          // One-shot slot: the same name in the same step returns the first payload.
          const again = await ctx.receive<{ n: number }>('input');
          return { doubled: n * 2, again: again.n };
        },
        after: async (ctx) => ({ saw: ctx.getOutput('compute') }),
      },
    });
    const run = await wf.start({});

    const waiting = await wf.execute(run._id);
    expect(waiting.status).toBe('waiting');
    const step = (await env.runs.get(run._id))?.steps[0];
    expect(step?.status).toBe('waiting');
    expect(step?.waitingFor).toMatchObject({ type: 'event', eventName: 'input', resume: 'rerun' });

    const sent = await wf.signal(run._id, 'input', { n: 21 });
    expect(sent.status).toBe('delivered');
    expect(sent.run.status).toBe('done');
    expect(sent.run.output).toEqual({ saw: { doubled: 42, again: 21 } });
    expect(calls).toBe(2);

    // Resuming a receive is not a retry — the step is still on its first attempt.
    const stored = await env.runs.get(run._id);
    expect(stored?.steps[0]?.attempts).toBe(1);
    expect(stored?.signals ?? []).toEqual([]);
  });

  it('works inside ctx.loop: completed iterations never re-run', async () => {
    const entered = [0, 0, 0];
    const continued = [0, 0, 0];
    const wf = env.workflow('receive-loop', {
      steps: {
        agent: async (ctx) =>
          ctx.loop({ msgs: [] as unknown[] }, async (state, i) => {
            entered[i] = (entered[i] ?? 0) + 1;
            const msg = await ctx.receive(`msg:${i}`);
            continued[i] = (continued[i] ?? 0) + 1;
            return { state: { msgs: [...state.msgs, msg] }, done: i === 2 };
          }),
      },
    });
    const run = await wf.start({});
    expect((await wf.execute(run._id)).status).toBe('waiting');

    for (const [i, text] of ['first', 'second', 'third'].entries()) {
      const sent = await wf.signal(run._id, `msg:${i}`, { text });
      expect(sent.status).toBe('delivered');
      if (i < 2) {
        expect(sent.run.status).toBe('waiting');
        const stored = await env.runs.get(run._id);
        const output = stored?.steps[0]?.output as
          | { __checkpoint: { __loopIteration: number } }
          | undefined;
        expect(output?.__checkpoint.__loopIteration).toBe(i + 1);
        expect(stored?.steps[0]?.waitingFor?.eventName).toBe(`msg:${i + 1}`);
      }
    }

    const done = await env.until(run._id, 'done');
    expect(done.output).toEqual({
      msgs: [{ text: 'first' }, { text: 'second' }, { text: 'third' }],
    });
    // Each iteration's post-receive work ran exactly once; its pre-receive part
    // ran once to suspend and once on delivery — never again afterwards.
    expect(continued).toEqual([1, 1, 1]);
    expect(entered).toEqual([2, 2, 2]);
    expect(done.steps[0]?.attempts).toBe(1);
  });

  it('a signal queued for a LATER iteration is taken without suspending', async () => {
    const entered = [0, 0];
    const wf = env.workflow('receive-loop-early', {
      steps: {
        agent: async (ctx) =>
          ctx.loop([] as unknown[], async (state, i) => {
            entered[i] = (entered[i] ?? 0) + 1;
            const msg = await ctx.receive(`msg:${i}`);
            return { state: [...state, msg], done: i === 1 };
          }),
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);
    // Waiting on msg:0 — msg:1 is not this wait's, so it is only queued.
    expect((await wf.signal(run._id, 'msg:1', 'b')).status).toBe('queued');
    expect((await wf.signal(run._id, 'msg:0', 'a')).status).toBe('delivered');

    const done = await env.until(run._id, 'done');
    expect(done.output).toEqual(['a', 'b']);
    expect(entered).toEqual([2, 1]);
  });

  it('a crash after consumption: the retry reads the payload from the step cache', async () => {
    let calls = 0;
    let crashed = false;
    const wf = env.workflow('receive-crash', {
      steps: {
        work: {
          handler: async (ctx) => {
            calls++;
            const data = await ctx.receive<string>('go');
            if (!crashed) {
              crashed = true;
              throw new Error('crash after receive returned');
            }
            return { data, attempt: ctx.attempt };
          },
          retries: 3,
          retryDelay: 1,
        },
      },
    });
    const waits = countWaits(wf);
    const run = await wf.start({});
    await wf.execute(run._id);
    expect(waits(run._id)).toBe(1);

    await wf.signal(run._id, 'go', 'payload');
    const done = await env.until(run._id, 'done');

    expect(done.output).toEqual({ data: 'payload', attempt: 2 });
    expect(calls).toBe(3); // suspend, consume+crash, retry from cache
    expect(waits(run._id)).toBe(1); // the retry never waited again
    expect(done.signals ?? []).toEqual([]);
  });

  it('the scheduler sweep delivers a receive wait whose signal was pushed but not delivered', async () => {
    let calls = 0;
    const wf = env.workflow('receive-sweep', {
      steps: {
        gate: async (ctx) => {
          calls++;
          return { got: await ctx.receive('late') };
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);
    // Crash window: the push landed, the delivery never ran.
    await env.container.repository.pushSignal(
      run._id,
      { id: 's1', name: 'late', data: 7, at: new Date() },
      100,
      { dedupe: false },
    );
    const ready = await env.container.repository.getSignalReadyRuns(10, {
      bypassTenant: true,
      workflowId: wf.engine.definition.id,
    });
    expect(ready.map((r) => r._id)).toEqual([run._id]);

    await env.tick(wf);
    const done = await env.until(run._id, 'done');
    expect(done.output).toEqual({ got: 7 });
    expect(calls).toBe(2);
    expect(done.signals ?? []).toEqual([]);
  });

  it('resume(runId, payload) queues the payload and re-runs; resume(runId) alone delivers nothing', async () => {
    let calls = 0;
    const wf = env.workflow('receive-resume', {
      steps: {
        gate: async (ctx) => {
          calls++;
          return { got: await ctx.receive('decision') };
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    // Nothing queued, no payload: stays waiting, the handler is not re-run.
    expect((await wf.resume(run._id)).status).toBe('waiting');
    expect(calls).toBe(1);

    const resumed = await wf.resume(run._id, { approve: true });
    expect(resumed.status).toBe('done');
    expect(resumed.output).toEqual({ got: { approve: true } });
    expect(calls).toBe(2);
  });

  it('a bus event for the waiting name is delivered through the inbox', async () => {
    const wf = env.workflow('receive-bus', {
      steps: { gate: async (ctx) => ({ got: await ctx.receive('ping') }) },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    wf.container.eventBus.emit('ping', { runId: run._id, data: 'pong' });
    expect((await env.until(run._id, 'done')).output).toEqual({ got: 'pong' });
  });

  it('a paused run keeps the signal; operator resume delivers it', async () => {
    const wf = env.workflow('receive-paused', {
      steps: { gate: async (ctx) => ({ got: await ctx.receive('go') }) },
    });
    const run = await wf.start({});
    await wf.execute(run._id);
    await wf.pause(run._id);

    expect((await wf.signal(run._id, 'go', 'kept')).status).toBe('queued');
    expect((await env.runs.get(run._id))?.steps[0]?.status).toBe('waiting');

    const resumed = await wf.resumeOperator(run._id);
    expect(resumed.status).toBe('done');
    expect(resumed.output).toEqual({ got: 'kept' });
  });

  it('cancellation while waiting: no re-run, later signals are refused', async () => {
    let calls = 0;
    const wf = env.workflow('receive-cancel', {
      steps: {
        gate: async (ctx) => {
          calls++;
          return ctx.receive('go');
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    await wf.cancel(run._id);
    await expect(wf.signal(run._id, 'go', 1)).rejects.toBeInstanceOf(InvalidStateError);
    expect(calls).toBe(1);
    const stored = await env.runs.get(run._id);
    expect(stored?.status).toBe('cancelled');
    expect(stored?.steps[0]?.status).toBe('waiting');
  });

  it('a duplicate signalId is still deduped while pending', async () => {
    const wf = env.workflow('receive-dedupe', {
      steps: {
        agent: async (ctx) =>
          ctx.loop([] as unknown[], async (state, i) => {
            const msg = await ctx.receive(`msg:${i}`);
            return { state: [...state, msg], done: i === 1 };
          }),
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    // Queued for the later iteration; the retried send is a duplicate.
    expect((await wf.signal(run._id, 'msg:1', 'b', { signalId: 'req-b' })).status).toBe('queued');
    expect((await wf.signal(run._id, 'msg:1', 'b2', { signalId: 'req-b' })).status).toBe(
      'duplicate',
    );
    expect((await env.runs.get(run._id))?.signals).toHaveLength(1);

    expect((await wf.signal(run._id, 'msg:0', 'a', { signalId: 'req-a' })).status).toBe(
      'delivered',
    );
    const done = await env.until(run._id, 'done');
    expect(done.output).toEqual(['a', 'b']);
    expect(done.signals ?? []).toEqual([]);
  });

  it('rejects a name that cannot key a field path', async () => {
    const wf = env.workflow('receive-bad-name', {
      steps: { gate: async (ctx) => ctx.receive('a.b') },
    });
    const run = await wf.start({});
    const failed = await wf.execute(run._id);
    expect(failed.status).toBe('failed');
    expect(failed.steps[0]?.error?.message).toMatch(/ctx\.receive: invalid name/);
    expect(failed.steps[0]?.attempts).toBe(1);
  });
});
