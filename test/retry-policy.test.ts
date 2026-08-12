import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_TIMEOUT_MS,
  retryDelayMs,
  shouldRetry,
} from '../src/retry-policy.js';

test('defines the bounded retry constants', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 5_000);
  assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
  assert.deepEqual(DEFAULT_RETRY_DELAYS_MS, [250, 750]);
});

test('retries network errors only for safe operations', () => {
  for (const operation of ['initialize', 'tools/list', 'resources/list', 'prompts/list'] as const) {
    assert.equal(
      shouldRetry({ operation, attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, networkError: true }),
      true,
    );
  }

  assert.equal(
    shouldRetry({
      operation: 'tools/call',
      attempt: 1,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      networkError: true,
    }),
    false,
  );
});

test('retries only the configured transient HTTP statuses', () => {
  for (const status of [408, 429, 502, 503, 504]) {
    assert.equal(
      shouldRetry({ operation: 'tools/list', attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, status }),
      true,
    );
  }

  for (const status of [400, 401, 403, 404, 500, 501]) {
    assert.equal(
      shouldRetry({ operation: 'tools/list', attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, status }),
      false,
    );
  }
});

test('never retries unsafe operations, even for network errors or 503', () => {
  for (const operation of [
    'tools/call',
    'resources/read',
    'resources/subscribe',
    'resources/unsubscribe',
    'prompts/get',
  ] as const) {
    assert.equal(
      shouldRetry({ operation, attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, networkError: true }),
      false,
    );
    assert.equal(
      shouldRetry({ operation, attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, status: 503 }),
      false,
    );
  }
});

test('stops retrying at the custom attempt limit', () => {
  assert.equal(shouldRetry({ operation: 'tools/list', attempt: 1, maxAttempts: 2, networkError: true }), true);
  assert.equal(shouldRetry({ operation: 'tools/list', attempt: 2, maxAttempts: 2, networkError: true }), false);
  assert.equal(shouldRetry({ operation: 'tools/list', attempt: 2, maxAttempts: 2, status: 503 }), false);
});

test('does not retry with an invalid maximum attempt count', () => {
  for (const maxAttempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      shouldRetry({ operation: 'tools/list', attempt: 1, maxAttempts, networkError: true }),
      false,
    );
  }
});

test('does not retry with an invalid attempt count', () => {
  for (const attempt of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      shouldRetry({ operation: 'tools/list', attempt, maxAttempts: DEFAULT_MAX_ATTEMPTS, networkError: true }),
      false,
    );
  }
});

test('does not retry a contradictory failure classification', () => {
  assert.equal(
    shouldRetry({
      operation: 'tools/list',
      attempt: 1,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      networkError: true,
      status: 503,
    }),
    false,
  );
});

test('does not retry without a failure classification', () => {
  assert.equal(
    shouldRetry({ operation: 'tools/list', attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS }),
    false,
  );
});

test('returns the retry delay after failed attempts one and two only', () => {
  assert.equal(retryDelayMs(1), 250);
  assert.equal(retryDelayMs(2), 750);
  assert.equal(retryDelayMs(3), 0);
  assert.equal(retryDelayMs(4), 0);
});

test('exposes an immutable retry delay array', () => {
  assert.equal(Object.isFrozen(DEFAULT_RETRY_DELAYS_MS), true);
  assert.equal(Reflect.set(DEFAULT_RETRY_DELAYS_MS, 0, 999), false);
  assert.equal(DEFAULT_RETRY_DELAYS_MS[0], 250);
});
