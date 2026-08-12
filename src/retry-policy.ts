export type RemoteOperation =
  | 'initialize'
  | 'tools/list'
  | 'tools/call'
  | 'resources/list'
  | 'resources/read'
  | 'resources/subscribe'
  | 'resources/unsubscribe'
  | 'prompts/list'
  | 'prompts/get';

export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([250, 750]);

const SAFE_RETRY_OPERATIONS: ReadonlySet<RemoteOperation> = new Set([
  'initialize',
  'tools/list',
  'resources/list',
  'prompts/list',
]);

const RETRIABLE_STATUS_CODES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

export interface RetryDecision {
  operation: RemoteOperation;
  attempt: number;
  maxAttempts: number;
  networkError?: boolean;
  status?: number;
}

export function shouldRetry({
  operation,
  attempt,
  maxAttempts,
  networkError = false,
  status,
}: RetryDecision): boolean {
  if (
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1
  ) {
    return false;
  }

  if (networkError && status !== undefined) {
    return false;
  }

  if (attempt >= maxAttempts) {
    return false;
  }

  if (!SAFE_RETRY_OPERATIONS.has(operation)) {
    return false;
  }

  return networkError || (status !== undefined && RETRIABLE_STATUS_CODES.has(status));
}

export function retryDelayMs(failedAttempt: number): number {
  return DEFAULT_RETRY_DELAYS_MS[failedAttempt - 1] ?? 0;
}
