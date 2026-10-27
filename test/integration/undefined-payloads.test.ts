/**
 * Persisted `undefined` reads back as ABSENT, not `null`.
 *
 * The MongoDB driver stores an `undefined` object value as `null`, so a payload
 * with an optional field set to `undefined` used to come back with `null` — a
 * schema that allows "absent" but rejects `null` (AI SDK messages persisted in a
 * loop checkpoint) then rejected the engine's own state. Every user-payload
 * write strips `undefined` keys first.
 */

import { describe, expect, it } from 'vitest';
import { stripUndefined } from '../../src/utils/helpers.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

/** The shape from the bug report: a top-level and a nested optional field left `undefined`. */
const payload = () => ({ a: 1, b: undefined, nested: { c: undefined, d: 'x' } });

/** Absent — not present as a key at all (a `null` would fail `toEqual` against this AND `hasOwn`). */
function expectStripped(value: unknown): void {
  expect(value).toEqual({ a: 1, nested: { d: 'x' } });
  const record = value as Record<string, unknown>;
  expect(Object.hasOwn(record, 'b')).toBe(false);
  expect(Object.hasOwn(record.nested as Record<string, unknown>, 'c')).toBe(false);
}

describe('stripUndefined', () => {
  it('drops undefined keys deeply through objects and arrays, copy-on-write', () => {
    const date = new Date(0);
    const bytes = new Uint8Array([1, 2]);
    class Box {
      v = undefined;
    }
    const box = new Box();
    const input = {
      a: 1,
      b: undefined,
      list: [{ c: undefined, d: 2 }, undefined],
      date,
      bytes,
      box,
    };

    const out = stripUndefined(input);
    expect(out).toEqual({ a: 1, list: [{ d: 2 }, undefined], date, bytes, box });
    expect(Object.hasOwn(out, 'b')).toBe(false);
    // Non-plain objects are untouched (same reference, own undefined kept).
    expect(out.date).toBe(date);
    expect(out.bytes).toBe(bytes);
    expect(out.box).toBe(box);
    // The caller's object is not mutated.
    expect(Object.hasOwn(input, 'b')).toBe(true);
    // Nothing to strip → same reference.
    const clean = { a: 1, nested: { b: [1, 2] } };
    expect(stripUndefined(clean)).toBe(clean);
    expect(stripUndefined(undefined)).toBeUndefined();
  });
});

describe('persisted undefined reads back as absent', () => {
  it('step output (and the run output it becomes)', async () => {
    const wf = env.workflow('undef-output', {
      steps: { produce: async () => payload() },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    const stored = await env.runs.get(run._id);
    expectStripped(stored?.steps[0]?.output);
    expectStripped(stored?.output);
  });

  it('ctx.checkpoint', async () => {
    const wf = env.workflow('undef-checkpoint', {
      steps: {
        work: async (ctx) => {
          await ctx.checkpoint(payload());
          return ctx.wait('hold');
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    const stored = await env.runs.get(run._id);
    const output = stored?.steps[0]?.output as { __checkpoint: unknown };
    expectStripped(output.__checkpoint);
  });

  it('ctx.loop state', async () => {
    const wf = env.workflow('undef-loop', {
      steps: {
        agent: async (ctx) => {
          await ctx.loop({ ...payload(), n: 0 }, async (state) => ({
            state: { ...state, n: state.n + 1 },
            done: true,
          }));
          return ctx.wait('hold');
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    const stored = await env.runs.get(run._id);
    const output = stored?.steps[0]?.output as {
      __checkpoint: { __loopIteration: number; state: Record<string, unknown> };
    };
    const { n, ...rest } = output.__checkpoint.state;
    expect(n).toBe(1);
    expectStripped(rest);
  });

  it('ctx.dedupe', async () => {
    const wf = env.workflow('undef-dedupe', {
      steps: {
        work: async (ctx) => {
          await ctx.dedupe('k', async () => payload());
          return ctx.wait('hold');
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    const stored = await env.runs.get(run._id);
    expectStripped(stored?.steps[0]?.dedupeCache?.k);
  });

  it('ctx.set context values', async () => {
    const wf = env.workflow<{ shape?: unknown }>('undef-context', {
      steps: {
        work: async (ctx) => {
          await ctx.set('shape', payload());
          return 'ok';
        },
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);

    const stored = await env.runs.get(run._id);
    const context = stored?.context as { shape?: unknown } | undefined;
    expectStripped(context?.shape);
  });

  it('resume payloads and signal data', async () => {
    const wf = env.workflow('undef-resume', {
      steps: {
        human: async (ctx) => ctx.wait('approve'),
        event: async (ctx) => ctx.waitFor('go'),
        done: async () => 'ok',
      },
    });
    const run = await wf.start({});
    await wf.execute(run._id);
    await wf.resume(run._id, payload());
    // Queued while waiting on a different event: the inbox entry itself is stripped.
    await wf.signal(run._id, 'go', payload());

    const stored = await env.runs.get(run._id);
    expect(stored?.status).toBe('done');
    expectStripped(stored?.steps[0]?.output);
    expectStripped(stored?.steps[1]?.output);
  });

  it('a queued inbox entry has no null data', async () => {
    const wf = env.workflow('undef-inbox', {
      steps: { gate: async (ctx) => ctx.waitFor('later') },
    });
    const run = await wf.start({});
    await wf.signal(run._id, 'later', payload());
    await wf.signal(run._id, 'later');

    const stored = await env.runs.get(run._id);
    const [withData, withoutData] = stored?.signals ?? [];
    expectStripped(withData?.data);
    expect(Object.hasOwn(withoutData ?? {}, 'data')).toBe(false);
  });
});
