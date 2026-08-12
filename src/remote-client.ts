import { randomUUID } from 'node:crypto';

import { formatRequestFailure } from './diagnostics.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  retryDelayMs,
  shouldRetry,
  type RemoteOperation,
} from './retry-policy.js';

const MAX_REMOTE_ERROR_DETAIL_LENGTH = 500;
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type { RemoteOperation } from './retry-policy.js';

export type FetchFunction = (input: URL, init: RequestInit) => Promise<Response>;

export interface RemoteMcpClientOptions {
  remoteUrl: string;
  apiKey: string;
  fetchFn?: FetchFunction;
  timeoutMs?: number;
  maxAttempts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  requestIdFactory?: () => string;
  writeDiagnostic?: (line: string) => void;
  now?: () => number;
}

export class RemoteMcpResponseError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(operation: RemoteOperation, status: number, detail: string) {
    super(`Remote MCP ${operation} failed: ${detail}`);
    this.name = 'RemoteMcpResponseError';
    this.status = status;
    this.code = `HTTP_${status}`;
  }
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function boundedDetail(value: string): string {
  return value.slice(0, MAX_REMOTE_ERROR_DETAIL_LENGTH);
}

function remoteErrorDetail(envelope: unknown, body: string, status: number): string {
  if (isRecord(envelope) && isRecord(envelope.error) && typeof envelope.error.message === 'string') {
    return boundedDetail(envelope.error.message);
  }

  return boundedDetail(body) || `HTTP ${status}`;
}

function hasRemoteError(envelope: unknown): boolean {
  return isRecord(envelope) && envelope.error !== undefined && envelope.error !== null;
}

function responseDiagnosticError(status: number): Error & { code: string } {
  return Object.assign(new Error('request failed'), { code: `HTTP_${status}` });
}

export class RemoteMcpClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchFunction;
  private readonly host: string;
  private readonly maxAttempts: number;
  private readonly now: () => number;
  private readonly requestIdFactory: () => string;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly writeDiagnostic: (line: string) => void;

  constructor(options: RemoteMcpClientOptions) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.remoteUrl);
    } catch {
      throw new TypeError('remoteUrl must be a valid URL');
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new TypeError('remoteUrl must use http or https');
    }
    if (parsedUrl.hostname.length === 0) {
      throw new TypeError('remoteUrl must include a hostname');
    }
    if (!isPositiveSafeInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)) {
      throw new TypeError('timeoutMs must be a finite positive safe integer');
    }
    if ((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) > MAX_TIMEOUT_MS) {
      throw new TypeError(`timeoutMs must not exceed ${MAX_TIMEOUT_MS}`);
    }
    if (!isPositiveSafeInteger(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) {
      throw new TypeError('maxAttempts must be a finite positive safe integer');
    }

    parsedUrl.search = '';
    parsedUrl.hash = '';

    this.apiKey = options.apiKey;
    this.baseUrl = parsedUrl.toString().replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.host = parsedUrl.hostname;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.now = options.now ?? Date.now;
    this.requestIdFactory = options.requestIdFactory ?? randomUUID;
    this.sleep = options.sleep ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.writeDiagnostic = options.writeDiagnostic ?? console.error;
  }

  async call(operation: RemoteOperation, method: 'GET' | 'POST', input: unknown): Promise<unknown> {
    const requestId = this.requestIdFactory();

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const startedAt = this.now();
      let bodyReadInProgress = false;
      let fetchPending = false;
      let receivedResponse = false;

      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        const request = this.buildRequest(operation, method, input, requestId, signal);
        fetchPending = true;
        const response = await this.fetchFn(request.url, request.init);
        fetchPending = false;
        receivedResponse = true;
        bodyReadInProgress = true;
        const body = await response.text();
        bodyReadInProgress = false;
        const payload = this.parseResponseBody(operation, response.status, body);
        const envelope = Array.isArray(payload) ? payload[0] : payload;

        if (!response.ok || hasRemoteError(envelope)) {
          throw new RemoteMcpResponseError(
            operation,
            response.status,
            remoteErrorDetail(envelope, body, response.status),
          );
        }

        if (isRecord(envelope)) {
          const result = envelope.result;
          if (isRecord(result)) {
            return 'data' in result ? result.data : result;
          }
          return result ?? envelope;
        }

        return envelope;
      } catch (error) {
        const responseError = error instanceof RemoteMcpResponseError ? error : undefined;
        const status = responseError?.status;
        const networkError = (fetchPending && !receivedResponse) || bodyReadInProgress;
        const retry = shouldRetry({
          operation,
          attempt,
          maxAttempts: this.maxAttempts,
          networkError,
          status,
        });
        const diagnosticError = responseError
          ? responseDiagnosticError(responseError.status)
          : networkError
            ? error
            : new Error('error');

        this.writeRequestFailure({
          operation,
          requestId,
          attempt,
          startedAt,
          retry,
          status,
          error: diagnosticError,
        });

        if (!retry) {
          throw error;
        }

        await this.sleep(retryDelayMs(attempt));
      }
    }

    throw new Error('Remote MCP retry loop exhausted');
  }

  private buildRequest(
    operation: RemoteOperation,
    method: 'GET' | 'POST',
    input: unknown,
    requestId: string,
    signal: AbortSignal,
  ): { url: URL; init: RequestInit } {
    const url = new URL(`${this.baseUrl}/${encodeURIComponent(operation)}`);
    const headers = new Headers({
      accept: 'application/json',
      authorization: `Bearer ${this.apiKey}`,
      'x-request-id': requestId,
    });

    if (method === 'GET') {
      if (input !== undefined) {
        url.searchParams.set('input', JSON.stringify(input));
      }
      return { url, init: { method, headers, signal } };
    }

    headers.set('content-type', 'application/json');
    return {
      url,
      init: { method, headers, body: JSON.stringify(input ?? null), signal },
    };
  }

  private parseResponseBody(operation: RemoteOperation, status: number, body: string): unknown {
    if (body.length === 0) {
      return null;
    }

    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new RemoteMcpResponseError(
        operation,
        status,
        `Remote MCP returned a non-JSON response: ${boundedDetail(body)}`,
      );
    }
  }

  private writeRequestFailure({
    operation,
    requestId,
    attempt,
    startedAt,
    retry,
    status,
    error,
  }: {
    operation: RemoteOperation;
    requestId: string;
    attempt: number;
    startedAt: number;
    retry: boolean;
    status?: number;
    error: unknown;
  }): void {
    try {
      this.writeDiagnostic(
        formatRequestFailure({
          operation,
          host: this.host,
          requestId,
          attempt,
          maxAttempts: this.maxAttempts,
          durationMs: Math.max(0, this.now() - startedAt),
          retry,
          status,
          error,
          secrets: [this.apiKey],
        }),
      );
    } catch {
      // Diagnostics must not hide the request's original failure.
    }
  }
}
