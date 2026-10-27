import { LIMITS } from '../config/constants.js';
import { NonRetriableError } from './errors.js';
import { logger } from './logger.js';

/**
 * Calculate retry delay with exponential backoff and jitter
 *
 * Jitter prevents thundering herd problem where many workflows
 * retry at exactly the same time after a system failure.
 *
 * @param baseDelay - Starting delay (e.g., 1000ms)
 * @param attempt - Current attempt number (0-indexed)
 * @param multiplier - Exponential multiplier (e.g., 2 for doubling)
 * @param maxDelay - Cap for maximum delay
 * @param jitterFactor - Randomness factor (0.3 = ±30%)
 * @returns Delay in milliseconds with applied jitter
 *
 * @example
 * // Attempt 0: 1000ms ± 30% = 700-1300ms
 * // Attempt 1: 2000ms ± 30% = 1400-2600ms
 * // Attempt 2: 4000ms ± 30% = 2800-5200ms
 */
export function calculateRetryDelay(
  baseDelay: number,
  attempt: number,
  multiplier: number,
  maxDelay: number,
  jitterFactor: number = 0.3,
): number {
  const exponentialDelay = baseDelay * multiplier ** attempt;
  const cappedDelay = Math.min(exponentialDelay, maxDelay);

  // Apply jitter: ±jitterFactor (e.g., ±30%)
  const jitter = 1 + (Math.random() * 2 - 1) * jitterFactor; // 0.7 to 1.3 for 30%
  const delayWithJitter = Math.round(cappedDelay * jitter);

  return Math.max(delayWithJitter, 0); // Ensure non-negative
}

/**
 * Resolve a retryBackoff config value into a numeric multiplier.
 * - 'exponential' → TIMING.RETRY_MULTIPLIER (default 2)
 * - 'linear' | 'fixed' → 1 (constant delay)
 * - number → used directly as multiplier
 */
export function resolveBackoffMultiplier(
  backoff: 'exponential' | 'linear' | 'fixed' | number | undefined,
  defaultMultiplier: number,
): number {
  if (backoff === undefined || backoff === 'exponential') return defaultMultiplier;
  if (typeof backoff === 'number') return backoff;
  return 1; // linear / fixed
}

/** A plain object literal (or `Object.create(null)`) — NOT a Date, Buffer, ObjectId or class instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Drop `undefined`-valued keys from a user payload, deeply, before it is
 * persisted. The MongoDB driver stores an `undefined` object value as `null`,
 * so `{ a: 1, b: undefined }` would read back as `{ a: 1, b: null }` — and a
 * schema that allows "absent" but rejects `null` (an AI SDK message, a zod
 * `.optional()`) then rejects the value it wrote itself.
 *
 * Recurses through plain objects and arrays only. Array ELEMENTS that are
 * `undefined` are kept (removing them would shift indexes; they persist as
 * `null`, same as JSON). Non-plain objects — Date, Buffer/Uint8Array,
 * ObjectId, class instances — are returned untouched.
 *
 * Copy-on-write: returns the SAME reference when nothing had to be dropped, so
 * the common case allocates nothing and identity-sensitive callers are safe.
 */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      const next = stripUndefined(item);
      if (next !== item) {
        copy ??= value.slice();
        copy[i] = next;
      }
    }
    return (copy ?? value) as T;
  }
  if (!isPlainObject(value)) return value;

  let copy: Record<string, unknown> | undefined;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) {
      copy ??= { ...value };
      delete copy[key];
      continue;
    }
    const next = stripUndefined(item);
    if (next !== item) {
      copy ??= { ...value };
      copy[key] = next;
    }
  }
  return (copy ?? value) as T;
}

/**
 * Approximate the persisted size of a JSON-document value in bytes (UTF-8
 * JSON length — close enough to BSON for guard purposes). Returns `undefined`
 * for values that can't be stringified (circular refs etc.); callers skip the
 * guard in that case (Mongo will reject the write with its own error).
 */
export function approxByteSize(value: unknown): number | undefined {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Guard a payload about to be persisted inline on the run document (step
 * output / checkpoint). Warn-only past {@link LIMITS.PAYLOAD_WARN_BYTES}
 * (1MB); throws {@link NonRetriableError} past the opt-in `maxPayloadBytes`
 * hard cap — retrying cannot shrink the payload, and failing loudly here
 * beats dying later at Mongo's 16MB BSON limit with an opaque driver error.
 */
export function guardPayloadSize(
  kind: 'output' | 'checkpoint',
  value: unknown,
  info: { runId: string; stepId: string; maxPayloadBytes?: number },
): void {
  const size = approxByteSize(value);
  if (size === undefined) return;
  guardPayloadBytes(kind, size, info);
}

/**
 * {@link guardPayloadSize} for a size the caller already tracks — scatter keeps
 * a running total instead of re-serializing its whole checkpoint per task.
 * Returns true when it warned, so a caller can warn once per crossing.
 */
export function guardPayloadBytes(
  kind: 'output' | 'checkpoint',
  size: number,
  info: { runId: string; stepId: string; maxPayloadBytes?: number },
  options: { warn?: boolean } = {},
): boolean {
  if (info.maxPayloadBytes !== undefined && size > info.maxPayloadBytes) {
    throw new NonRetriableError(
      `Step "${info.stepId}" (run ${info.runId}) ${kind} is ${size} bytes — exceeds ` +
        `maxPayloadBytes (${info.maxPayloadBytes}). Store a reference/handle (e.g. an ` +
        `object-store key), not the payload itself; run documents are capped at 16MB BSON.`,
    );
  }
  if (size > LIMITS.PAYLOAD_WARN_BYTES) {
    if (options.warn !== false) {
      logger.warn(`Large ${kind} payload — run document growing toward Mongo's 16MB cap`, {
        runId: info.runId,
        stepId: info.stepId,
        bytes: size,
      });
    }
    return true;
  }
  return false;
}
