import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeError,
  formatFatalDiagnostic,
  formatRequestFailure,
  formatStartupDiagnostic,
} from '../src/diagnostics.js';

type CodedError = Error & { cause?: unknown; code?: string };

function errorWith(properties: Partial<CodedError>): CodedError {
  return Object.assign(new Error(properties.message), properties);
}

test('uses the first nested network code and actionable message', () => {
  const nested = errorWith({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.agent-brains.com' });
  const error = errorWith({ message: 'request failed', cause: nested });

  assert.deepEqual(describeError(error, []), {
    code: 'ENOTFOUND',
    cause: 'getaddrinfo ENOTFOUND api.agent-brains.com',
  });
});

test('normalizes timeout and abort errors to ETIMEDOUT', () => {
  assert.equal(describeError(errorWith({ name: 'TimeoutError', message: 'request timed out' }), []).code, 'ETIMEDOUT');
  assert.equal(describeError(errorWith({ name: 'AbortError', message: 'request aborted' }), []).code, 'ETIMEDOUT');
});

test('gives timeout errors precedence over network codes anywhere in the cause chain', () => {
  const timeout = errorWith({ name: 'TimeoutError', message: 'request timed out' });
  const error = errorWith({ code: 'ECONNRESET', message: 'request failed', cause: timeout });

  assert.equal(describeError(error, []).code, 'ETIMEDOUT');
});

test('preserves connection reset and TLS error codes', () => {
  assert.equal(describeError(errorWith({ code: 'ECONNRESET', message: 'socket closed' }), []).code, 'ECONNRESET');
  assert.equal(
    describeError(errorWith({ code: 'ERR_TLS_CERT_ALTNAME_INVALID', message: 'certificate mismatch' }), []).code,
    'ERR_TLS_CERT_ALTNAME_INVALID',
  );
});

test('redacts secrets and sensitive header values in request diagnostics', () => {
  const apiKey = 'sk-live-123456';
  const line = formatRequestFailure({
    operation: 'tools/list',
    host: 'https://api.agent-brains.com/v1/mcp?trace=true',
    requestId: 'request-123',
    attempt: 1,
    maxAttempts: 3,
    durationMs: 42,
    retry: true,
    error: new Error(
      `Authorization: Bearer ${apiKey}; X-API-Key=${apiKey}; Cookie: session=${apiKey}; failed at https://api.agent-brains.com/v1/mcp?api_key=${apiKey}`,
    ),
    secrets: [apiKey],
  });

  assert.equal(line.includes(apiKey), false);
  assert.equal(line.includes('Bearer'), false);
  assert.equal(line.includes('session='), false);
  assert.equal(line.includes('cause="Remote request failed"'), true);
  assert.equal(line.includes('attempt=1/3'), true);
  assert.equal(line.includes('maxAttempts='), false);
});

test('redacts secrets found in an untrusted error code', () => {
  const apiKey = 'sk-live-code-secret';
  const line = formatRequestFailure({
    operation: 'tools/list',
    host: 'api.agent-brains.com',
    requestId: 'request-code',
    attempt: 1,
    maxAttempts: 3,
    durationMs: 1,
    retry: false,
    error: errorWith({ code: apiKey, message: 'request failed' }),
    secrets: [apiKey],
  });

  assert.equal(line.includes(apiKey), false);
  assert.equal(line.includes('code=UNKNOWN'), true);
});

test('reduces URLs with paths and queries to hostnames', () => {
  const line = formatRequestFailure({
    operation: 'initialize',
    host: 'https://api.agent-brains.com/v1/mcp?trace=true',
    requestId: 'request-456',
    attempt: 2,
    maxAttempts: 3,
    durationMs: 5000,
    retry: false,
    error: new Error('upstream URL https://api.agent-brains.com/v1/mcp?trace=true failed'),
    secrets: [],
  });

  assert.equal(line.includes('host=api.agent-brains.com'), true);
  assert.equal(line.includes('/v1/mcp'), false);
  assert.equal(line.includes('?trace=true'), false);
});

test('reduces URLs whose queries contain quotes to hostnames', () => {
  const cause = describeError(
    new Error('request to https://api.example.test/path?input="quoted-query-secret" failed'),
    [],
  ).cause;

  assert.equal(cause.includes('api.example.test'), true);
  assert.equal(cause.includes('/path'), false);
  assert.equal(cause.includes('quoted-query-secret'), false);
});

test('sanitizes secret request IDs and adversarial host fields', () => {
  const secret = 'request-secret';
  const line = formatRequestFailure({
    operation: 'initialize',
    host: `https://api.agent-brains.com/private/path?token=${secret}\r\nignored=value`,
    requestId: secret,
    attempt: 1,
    maxAttempts: 3,
    durationMs: 1,
    retry: false,
    error: new Error('request failed'),
    secrets: [secret],
  });

  assert.equal(line.includes(secret), false);
  assert.equal(line.includes('requestId=[Redacted]'), true);
  assert.equal(line.includes('host=api.agent-brains.com'), true);
  assert.equal(line.includes('/private/path'), false);
  assert.equal(line.includes('?token='), false);
  assert.equal(/[\r\n]/.test(line), false);
  assert.equal(line.includes('ignored=value'), false);
});

test('fails closed for labelled body and environment values', () => {
  const cause = describeError(
    new Error(
      'gateway rejected request body={token: body-secret}; requestBody=request-secret; responseBody=response-secret; env={TOKEN: env-secret}; environment={TOKEN: environment-secret}; before retry',
    ),
    [],
  ).cause;

  assert.equal(cause.includes('body-secret'), false);
  assert.equal(cause.includes('request-secret'), false);
  assert.equal(cause.includes('response-secret'), false);
  assert.equal(cause.includes('env-secret'), false);
  assert.equal(cause.includes('environment-secret'), false);
  assert.equal(cause, 'Remote request failed');
});

test('fails closed for raw process environment values', () => {
  const cause = describeError(
    new Error(
      "startup configuration invalid: process.env.AGENT_BRAINS_API_KEY=env-value-secret process.env['AGENT_BRAINS_API_KEY']=env-value-secret process.env={AGENT_BRAINS_API_KEY: env-value-secret}",
    ),
    [],
  ).cause;

  assert.equal(cause.includes('env-value-secret'), false);
  assert.equal(cause, 'Remote request failed');
});

test('fails closed for known and unknown sensitive header labels', () => {
  const marker = 'header-secret-marker';
  const cause = describeError(
    new Error(
      `X-API-Key=${marker}; retry: later headers={"cookie":"${marker}","x-custom-token":"${marker}"} x-custom-token: ${marker}; x-session-key=${marker}; x-access-token: ${marker}; retry: later`,
    ),
    [],
  ).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause, 'Remote request failed');
});

test('fails closed for quoted and structured body and environment values', () => {
  const marker = 'body-env-secret-marker';
  const cause = describeError(
    new Error(
      `body="one ${marker}"; requestBody={"nested":"${marker}"}; responseBody=["${marker}"]; env={KEY: ${marker}}; process.env.AGENT_BRAINS_API_KEY=${marker}; process.env['AGENT_BRAINS_API_KEY']="${marker}"; process.env={AGENT_BRAINS_API_KEY: ${marker}}; retry: later`,
    ),
    [],
  ).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause, 'Remote request failed');
});

test('reduces websocket and escaped serialized URLs to hostnames', () => {
  const marker = 'url-secret-marker';
  const escapedUrl = 'https:\\/\\/escaped.example.test/private?token=' + marker;
  const quotedEscapedUrl = '"https:\\/\\/quoted.example.test/private?token=' + marker + '"';
  const cause = describeError(
    new Error(
      `wss://socket.example.test/private?token=${marker} ws://plain.example.test/private?token=${marker} ${escapedUrl} ${quotedEscapedUrl}`,
    ),
    [],
  ).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause.includes('/private'), false);
  assert.equal(cause.includes('?token='), false);
  assert.equal(cause.includes('socket.example.test'), true);
  assert.equal(cause.includes('plain.example.test'), true);
  assert.equal(cause.includes('escaped.example.test'), true);
  assert.equal(cause.includes('quoted.example.test'), true);
});

test('bounds hostile cause traversal with fresh cause objects', () => {
  let causeReads = 0;
  const nextCause = (): { message: string; readonly cause: unknown } => ({
    message: 'request failed',
    get cause(): unknown {
      causeReads += 1;
      return nextCause();
    },
  });

  const description = describeError(nextCause(), []);

  assert.equal(description.cause, 'request failed');
  assert.equal(causeReads <= 32, true);
});

test('bounds huge sanitized causes with a stable truncation marker', () => {
  const cause = describeError(new Error(`safe context ${'x'.repeat(3_000)}`), []).cause;

  assert.equal(cause.length <= 2_048, true);
  assert.equal(cause.endsWith('…[Truncated]'), true);
});

test('redacts sensitive quoted JSON fields and nested containers', () => {
  const marker = 'quoted-json-secret-marker';
  const cause = describeError(
    new Error(
      `payload {"body":"${marker}"} {"authorization":"Bearer ${marker}"} {"x-api-key":"${marker}"} {"environment":{"TOKEN":"${marker}"}} retry: later`,
    ),
    [],
  ).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause, 'Remote request failed');
});

test('fails closed for proxy authorization values', () => {
  const marker = 'proxy-authorization-secret-marker';
  const cause = describeError(new Error(`Proxy-Authorization: Bearer ${marker}; retry: later`), []).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause, 'Remote request failed');
});

test('reduces arbitrary URI schemes and escaped forms to hostnames', () => {
  const marker = 'ftp-uri-secret-marker';
  const escapedUri = 'ftp:\\/\\/escaped-files.example.test/private?token=' + marker;
  const cause = describeError(
    new Error(`ftp://files.example.test/private?token=${marker} ${escapedUri}`),
    [],
  ).cause;

  assert.equal(cause.includes(marker), false);
  assert.equal(cause.includes('/private'), false);
  assert.equal(cause.includes('?token='), false);
  assert.equal(cause.includes('files.example.test'), true);
  assert.equal(cause.includes('escaped-files.example.test'), true);
});

test('bounds sanitized request ID fields with a stable truncation marker', () => {
  const line = formatRequestFailure({
    operation: 'tools/list',
    host: 'api.agent-brains.com',
    requestId: `request-${'x'.repeat(5_000)}`,
    attempt: 1,
    maxAttempts: 3,
    durationMs: 1,
    retry: false,
    error: new Error('request failed'),
    secrets: [],
  });
  const requestId = /requestId=([^\s]+)/.exec(line)?.[1];

  assert.notEqual(requestId, undefined);
  assert.equal(requestId?.length <= 256, true);
  assert.equal(requestId?.endsWith('…[Truncated]'), true);
});

test('fails closed for encoded structured values and URI forms', () => {
  const marker = 'encoded-bypass-secret-marker';
  const messages = [
    String.raw`{"bo\u0064y":"${marker}"}`,
    String.raw`{"\u0061uthorization":"Bearer ${marker}"}`,
    String.raw`{"api_key":"${marker}"}`,
    String.raw`{"apiKey":"${marker}"}`,
    String.raw`https\u003a\/\/example.test/private?token=${marker}`,
  ];

  for (const message of messages) {
    const cause = describeError(new Error(message), []).cause;

    assert.equal(cause, 'Remote request failed');
    assert.equal(cause.includes(marker), false);
    assert.equal(cause.includes('/private'), false);
    assert.equal(cause.includes('?token='), false);
  }
});

test('preserves clean ordinary operational messages', () => {
  assert.equal(describeError(new Error('fetch failed'), []).cause, 'fetch failed');
  assert.equal(describeError(new Error('Connect timeout'), []).cause, 'Connect timeout');
});

test('maps untrusted error codes to UNKNOWN without exposing their content', () => {
  const marker = 'untrusted-code-secret-marker';
  const codes = [
    `api_key=${marker}`,
    String.raw`https\u003a\/\/example.test/private?token=${marker}`,
  ];

  for (const code of codes) {
    const description = describeError(errorWith({ code, message: 'fetch failed' }), []);

    assert.equal(description.code, 'UNKNOWN');
    assert.equal(description.cause, 'fetch failed');
    assert.equal(description.code.includes(marker), false);
    assert.equal(description.code.includes('/private'), false);
    assert.equal(description.code.includes('?token='), false);
  }
});

test('preserves recognized HTTP diagnostic codes', () => {
  assert.equal(describeError(errorWith({ code: 'HTTP_503', message: 'fetch failed' }), []).code, 'HTTP_503');
});

test('preserves recognized Undici diagnostic codes only', () => {
  assert.equal(
    describeError(errorWith({ code: 'UND_ERR_CONNECT_TIMEOUT', message: 'fetch failed' }), []).code,
    'UND_ERR_CONNECT_TIMEOUT',
  );
  assert.equal(describeError(errorWith({ code: 'UND_ERR_SOCKET', message: 'fetch failed' }), []).code, 'UND_ERR_SOCKET');

  const marker = 'undici-code-secret-marker';
  const description = describeError(errorWith({ code: `UND_ERR_api_key=${marker}`, message: 'fetch failed' }), []);
  assert.equal(description.code, 'UNKNOWN');
  assert.equal(description.code.includes(marker), false);
});

test('bounds recognized diagnostic codes before formatting', () => {
  const code = describeError(errorWith({ code: `E${'A'.repeat(5_000)}`, message: 'fetch failed' }), []).code;

  assert.equal(code.length <= 256, true);
  assert.equal(code.endsWith('…[Truncated]'), true);
});

test('fails closed for unsafe dynamic field tokens while preserving normal fields', () => {
  const marker = 'untrusted-field-secret-marker';
  const unsafeRequestIds = [
    `api_key=${marker}`,
    String.raw`api\u005fkey=${marker}`,
    `https://example.test/private?token=${marker}`,
    'password-value',
    `bearer-${marker}`,
    `access-key-${marker}`,
  ];

  for (const requestId of unsafeRequestIds) {
    const line = formatRequestFailure({
      operation: 'tools/list',
      host: 'api.agent-brains.com',
      requestId,
      attempt: 1,
      maxAttempts: 3,
      durationMs: 1,
      retry: false,
      error: new Error('fetch failed'),
      secrets: [],
    });

    assert.equal(line.includes(marker), false);
    assert.equal(line.includes('requestId=[Redacted]'), true);
  }

  const safeLine = formatRequestFailure({
    operation: 'tools/list',
    host: 'api.agent-brains.com',
    requestId: '550e8400-e29b-41d4-a716-446655440000',
    attempt: 1,
    maxAttempts: 3,
    durationMs: 1,
    retry: false,
    error: new Error('fetch failed'),
    secrets: [],
  });

  assert.equal(safeLine.includes('operation=tools/list'), true);
  assert.equal(safeLine.includes('host=api.agent-brains.com'), true);
  assert.equal(safeLine.includes('requestId=550e8400-e29b-41d4-a716-446655440000'), true);
});

test('normalizes schemeless host paths to a hostname without disclosing their suffixes', () => {
  const marker = 'schemeless-host-secret-marker';

  for (const host of ['api.example.test/private-path', `api.example.test/private-path?secret=${marker}`]) {
    const line = formatRequestFailure({
      operation: 'tools/list',
      host,
      requestId: 'request-123',
      attempt: 1,
      maxAttempts: 3,
      durationMs: 1,
      retry: false,
      error: new Error('fetch failed'),
      secrets: [],
    });

    assert.equal(line.includes('host=api.example.test'), true);
    assert.equal(line.includes('/private-path'), false);
    assert.equal(line.includes('?secret='), false);
    assert.equal(line.includes(marker), false);
  }
});

test('formats the exact startup diagnostic', () => {
  assert.equal(
    formatStartupDiagnostic({
      version: '1.3.0',
      nodeVersion: 'v24.13.1',
      platform: 'win32',
      arch: 'x64',
      host: 'https://api.agent-brains.com/hidden?query=true',
      timeoutMs: 5000,
      maxAttempts: 3,
    }),
    '[agent-brains-mcp] event=startup version=1.3.0 node=v24.13.1 platform=win32 arch=x64 host=api.agent-brains.com timeoutMs=5000 maxAttempts=3',
  );
});

test('formats fatal diagnostics on one redacted line without a stack', () => {
  const apiKey = 'sk-live-987654';
  const error = errorWith({
    message: `Authorization: Bearer ${apiKey}\nboom`,
    stack: `Error: leaked ${apiKey}\n    at secret.ts:1:1`,
  });
  const line = formatFatalDiagnostic(error, [apiKey]);

  assert.equal(line.startsWith('[agent-brains-mcp] event=startup_failed code='), true);
  assert.equal(line.includes(apiKey), false);
  assert.equal(line.includes('cause="Remote request failed"'), true);
  assert.equal(/[\r\n]/.test(line), false);
  assert.equal(line.includes('at secret.ts'), false);
});

test('handles a cyclic cause chain safely', () => {
  const error = errorWith({ code: 'ENOTFOUND', message: 'host unavailable' });
  error.cause = error;

  assert.deepEqual(describeError(error, []), { code: 'ENOTFOUND', cause: 'host unavailable' });
});
