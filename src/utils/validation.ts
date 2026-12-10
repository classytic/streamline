/**
 * Input validation utilities for workflows
 * Centralized validation to prevent common errors with clear messages
 */

import { LIMITS } from '../config/constants.js';
import type { WorkflowDefinition, WorkflowHandlers } from '../core/types.js';
import { resolveMaxIdleInterval, type SmartSchedulerConfig } from '../execution/smart-scheduler.js';
import { RecoveryTimingError, SchedulerConfigError } from './errors.js';

// ============================================================================
// ID Validation
// ============================================================================

/**
 * Validate workflow/step ID format
 * Must be alphanumeric with hyphens/underscores only
 */
export function validateId(id: string, type: 'workflow' | 'step' = 'workflow'): void {
  if (!id || typeof id !== 'string') {
    throw new Error(`${type} ID must be a non-empty string`);
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(
      `${type} ID "${id}" contains invalid characters. ` +
        `Only alphanumeric characters, hyphens, and underscores are allowed.`,
    );
  }

  if (id.length > LIMITS.MAX_ID_LENGTH) {
    throw new Error(`${type} ID "${id}" is too long (max ${LIMITS.MAX_ID_LENGTH} characters)`);
  }
}

/**
 * Validate retry/timeout/backoff configuration
 */
export function validateRetryConfig(
  retries?: number,
  timeout?: number,
  retryDelay?: number,
  retryBackoff?: 'exponential' | 'linear' | 'fixed' | number,
): void {
  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0)) {
    throw new Error(`retries must be a non-negative integer, got: ${retries}`);
  }

  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new Error(`timeout must be a positive integer (milliseconds), got: ${timeout}`);
  }

  if (retryDelay !== undefined && (!Number.isInteger(retryDelay) || retryDelay < 0)) {
    throw new Error(`retryDelay must be a non-negative integer (milliseconds), got: ${retryDelay}`);
  }

  if (
    retryBackoff !== undefined &&
    !(
      retryBackoff === 'exponential' ||
      retryBackoff === 'linear' ||
      retryBackoff === 'fixed' ||
      (typeof retryBackoff === 'number' && Number.isFinite(retryBackoff) && retryBackoff > 0)
    )
  ) {
    throw new Error(
      `retryBackoff must be 'exponential', 'linear', 'fixed', or a positive number, got: ${String(retryBackoff)}`,
    );
  }
}

// ============================================================================
// Workflow Definition Validation
// ============================================================================

/**
 * Validate workflow definition and handlers.
 * Keeps it simple - validates IDs, checks for duplicates, ensures handlers exist.
 */
export function validateWorkflowDefinition<TContext>(
  definition: WorkflowDefinition<TContext>,
  handlers: WorkflowHandlers<TContext>,
): void {
  if (!definition.id) throw new Error('Workflow ID is required');
  if (!definition.name) throw new Error('Workflow name is required');
  if (!definition.version) throw new Error('Workflow version is required');
  if (definition.steps.length === 0) throw new Error('Workflow must have at least one step');

  // Check for duplicate step IDs and missing handlers
  const stepIds = new Set<string>();
  for (const step of definition.steps) {
    if (stepIds.has(step.id)) {
      throw new Error(`Duplicate step ID "${step.id}"`);
    }
    stepIds.add(step.id);

    if (!handlers[step.id]) {
      throw new Error(`Handler for step "${step.id}" not found`);
    }
  }
}

/** `staleThreshold` must be at least this many heartbeats: one late beat never reclaims a live run. */
export const MIN_HEARTBEATS_PER_THRESHOLD = 2;

/**
 * Refuse crash-detection timing that could reclaim a live run or never detect a dead one:
 * every interval positive and finite, `staleThreshold >= 2 * heartbeatInterval`.
 */
export function validateRecoveryTiming(
  workflowId: string,
  timing: { heartbeatInterval: number; staleThreshold: number; staleCheckInterval: number },
): void {
  for (const key of ['heartbeatInterval', 'staleThreshold', 'staleCheckInterval'] as const) {
    const value = timing[key];
    if (!Number.isFinite(value) || value <= 0) {
      throw new RecoveryTimingError(
        workflowId,
        timing,
        `scheduler.${key} must be a positive number of ms, got ${String(value)}.`,
      );
    }
  }
  if (timing.staleThreshold < MIN_HEARTBEATS_PER_THRESHOLD * timing.heartbeatInterval) {
    throw new RecoveryTimingError(
      workflowId,
      timing,
      `scheduler.staleThreshold (${timing.staleThreshold} ms) must be at least ` +
        `${MIN_HEARTBEATS_PER_THRESHOLD} x heartbeatInterval (${timing.heartbeatInterval} ms), or a live run ` +
        `is reclaimed between two beats. Raise staleThreshold or lower heartbeatInterval.`,
    );
  }
}

/** Interval keys that must be a positive, finite number of ms when set. */
const SCHEDULER_INTERVAL_KEYS = [
  'basePollInterval',
  'minPollInterval',
  'maxPollInterval',
  'idleTimeout',
  'maxIdleInterval',
] as const;

/** Count keys that must be a positive integer when set. */
const SCHEDULER_COUNT_KEYS = [
  'maxWorkflowsPerPoll',
  'dispatchConcurrency',
  'maxConsecutiveFailures',
] as const;

/**
 * Refuse a scheduler config that cannot work as written. `explicit` is what the caller set;
 * an ordering is checked only between two keys the caller set both of, so overriding one
 * interval never trips over a default. `maxIdleInterval` must be at least the resolved
 * `staleCheckInterval` (the idle tick starts there and only grows).
 */
export function validateSchedulerConfig(
  workflowId: string,
  explicit: Partial<SmartSchedulerConfig>,
  resolved: SmartSchedulerConfig,
): void {
  const fail = (key: string, value: unknown, reason: string): never => {
    throw new SchedulerConfigError(workflowId, key, value, `scheduler.${key}: ${reason}`);
  };
  for (const key of SCHEDULER_INTERVAL_KEYS) {
    const value = explicit[key];
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      fail(key, value, `must be a positive number of ms, got ${String(value)}.`);
    }
  }
  for (const key of SCHEDULER_COUNT_KEYS) {
    const value = explicit[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      fail(key, value, `must be a positive integer, got ${String(value)}.`);
    }
  }
  const cap = explicit.maxConcurrentExecutions;
  if (cap !== undefined && cap !== Infinity && (!Number.isInteger(cap) || cap < 1)) {
    fail('maxConcurrentExecutions', cap, `must be a positive integer or Infinity, got ${cap}.`);
  }
  const telemetry = explicit.telemetryInterval;
  if (telemetry !== undefined && (!Number.isFinite(telemetry) || telemetry < 0)) {
    fail('telemetryInterval', telemetry, `must be 0 (off) or a positive number of ms.`);
  }

  const ordered = (low: keyof SmartSchedulerConfig, high: keyof SmartSchedulerConfig) => {
    const a = explicit[low];
    const b = explicit[high];
    if (typeof a === 'number' && typeof b === 'number' && a > b) {
      fail(low, a, `${low} (${a} ms) is above ${high} (${b} ms).`);
    }
  };
  ordered('minPollInterval', 'basePollInterval');
  ordered('basePollInterval', 'maxPollInterval');
  ordered('minPollInterval', 'maxPollInterval');

  if (explicit.maxIdleInterval !== undefined) {
    const ceiling = resolveMaxIdleInterval(resolved);
    if (ceiling < resolved.staleCheckInterval) {
      fail(
        'maxIdleInterval',
        ceiling,
        `the idle ceiling (${ceiling} ms) is below staleCheckInterval (${resolved.staleCheckInterval} ms), ` +
          `where the idle tick starts. Raise maxIdleInterval or lower staleCheckInterval.`,
      );
    }
  }
}
