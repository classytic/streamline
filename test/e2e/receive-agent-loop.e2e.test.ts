/**
 * Scenario: an agent loop that needs a human decision mid-way, across a
 * process restart.
 *
 * The loop's state is AI-SDK-shaped messages whose optional fields are left
 * `undefined` — they must read back ABSENT (never `null`) after the restart, or
 * the SDK's schema rejects the engine's own checkpoint. The human decision is a
 * `ctx.receive` inside the loop: the loop keeps its committed iterations and
 * the same step continues on another process once the signal lands.
 */

import { describe, expect, it } from 'vitest';
import type { WorkflowConfig } from '../../src/index.js';
import { useStreamlineEnv } from '../helpers/index.js';

const env = useStreamlineEnv();

interface Message {
  role: 'user' | 'assistant';
  content: string;
  // `| undefined`: the SDK shape this models leaves optional fields explicitly undefined.
  toolCalls?: unknown[] | undefined;
  providerOptions?: { cache?: boolean | undefined } | undefined;
}
interface AgentState {
  messages: Message[];
}

/** A strict "SDK" check: optional fields may be absent, never `null`. */
function assertSdkMessages(messages: Message[]): void {
  for (const m of messages) {
    for (const [key, value] of Object.entries(m)) {
      if (value === null) throw new Error(`message.${key} is null`);
    }
  }
}

function agentConfig(llmCalls: number[]): WorkflowConfig<Record<string, unknown>> {
  return {
    steps: {
      agent: async (ctx) =>
        ctx.loop<AgentState>(
          { messages: [{ role: 'user', content: 'plan a trip', toolCalls: undefined }] },
          async (state, i) => {
            assertSdkMessages(state.messages);
            const reply = await ctx.dedupe<Message>(`llm:${i}`, async () => {
              llmCalls.push(i);
              return {
                role: 'assistant',
                content: `draft ${i}`,
                toolCalls: undefined,
                providerOptions: { cache: undefined },
              };
            });
            const decision = await ctx.receive<{ approve: boolean; note?: string }>(
              `approval:${i}`,
            );
            const messages: Message[] = [
              ...state.messages,
              reply,
              { role: 'user', content: decision.note ?? (decision.approve ? 'ok' : 'redo') },
            ];
            return { state: { messages }, done: decision.approve };
          },
          { maxIterations: 5 },
        ),
      report: async (ctx) => {
        const state = ctx.getOutput<AgentState>('agent');
        assertSdkMessages(state?.messages ?? []);
        return { turns: state?.messages.length };
      },
    },
  };
}

describe('receive inside an agent loop (scenario)', () => {
  it('keeps the loop across a restart and continues the same step on another worker', async () => {
    const llmCalls: number[] = [];
    const first = env.workflow('agent-approval', agentConfig(llmCalls));
    const run = await first.start({});
    expect((await first.execute(run._id)).status).toBe('waiting');

    // Iteration 0: rejected with a note → the loop runs iteration 1.
    const r0 = await first.signal(run._id, 'approval:0', { approve: false, note: 'cheaper' });
    expect(r0.status).toBe('delivered');
    expect(r0.run.status).toBe('waiting');

    // The process holding the run dies; another worker picks up the signal.
    first.shutdown();
    const second = env.worker(first, agentConfig(llmCalls));
    const stored = await env.runs.get(run._id);
    const output = stored?.steps[0]?.output as { __checkpoint: { state: AgentState } } | undefined;
    const messages = output?.__checkpoint.state.messages ?? [];
    assertSdkMessages(messages);
    const draft = messages[1];
    expect(draft).toMatchObject({ role: 'assistant', content: 'draft 0' });
    expect(Object.hasOwn(draft ?? {}, 'toolCalls')).toBe(false);
    // (mongoose `minimize` may drop the then-empty `providerOptions` entirely)
    expect(draft?.providerOptions?.cache).toBeUndefined();

    const r1 = await second.signal(run._id, 'approval:1', { approve: true });
    expect(r1.status).toBe('delivered');
    const done = await env.until(run._id, 'done');

    expect(done.output).toEqual({ turns: 5 });
    // Each LLM call happened once — re-runs of a suspended iteration hit the dedupe cache.
    expect(llmCalls).toEqual([0, 1]);
    expect(done.steps[0]?.attempts).toBe(1);
    expect(done.signals ?? []).toEqual([]);
  });
});
