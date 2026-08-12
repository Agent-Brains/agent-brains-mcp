import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RemoteMcpClient,
  type FetchFunction,
  type RemoteMcpClientOptions,
} from '../src/remote-client.js';

type CodedError = Error & { code?: string };

const remoteUrl = 'https://gateway.example.test/remote-mcp/';
const apiKey = 'api-key-that-must-not-be-logged';

function codedError(code: string, message: string): CodedError {
  return Object.assign(new Error(message), { code });
}

function jsonResponse(payload: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clientOptions(overrides: Partial<RemoteMcpClientOptions> = {}): RemoteMcpClientOptions {
  return {
    remoteUrl,
    apiKey,
    fetchFn: async (): Promise<Response> => jsonResponse({ result: { data: { ok: true } } }),
    requestIdFactory: () => 'request-123',
    sleep: async (): Promise<void> => undefined,
    writeDiagnostic: (): void => undefined,
    now: () => 100,
    ...overrides,
  };
}

test('retries a safe network failure with one request ID and fresh timeout signals', async () => {
  const signals: AbortSignal[] = [];
  const headers: Headers[] = [];
  const diagnostics: string[] = [];
  const delays: number[] = [];
  let attempts = 0;
  const fetchFn: FetchFunction = async (_url, init): Promise<Response> => {
    attempts += 1;
    assert.ok(init?.signal instanceof AbortSignal);
    signals.push(init.signal);
    headers.push(new Headers(init.headers));
    if (attempts === 1) {
      throw codedError('ENOTFOUND', 'getaddrinfo ENOTFOUND gateway.example.test');
    }
    return jsonResponse({ result: { data: { tools: [] } } });
  };

  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn,
      sleep: async (delay): Promise<void> => {
        delays.push(delay);
      },
      writeDiagnostic: (line): void => {
        diagnostics.push(line);
      },
      now: () => attempts * 10,
    }),
  );

  assert.deepEqual(await client.call('initialize', 'POST', { protocolVersion: '2025-06-18' }), { tools: [] });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [250]);
  assert.equal(headers[0]?.get('x-request-id'), 'request-123');
  assert.equal(headers[1]?.get('x-request-id'), 'request-123');
  assert.notEqual(signals[0], signals[1]);
  assert.match(diagnostics[0] ?? '', /code=ENOTFOUND/);
  assert.match(diagnostics[0] ?? '', /retry=true/);
  assert.equal(diagnostics.join('\n').includes(apiKey), false);
});

test('retries a safe response body-read failure without logging response contents', async () => {
  const bodySecret = 'streamed-response-body-secret';
  const diagnostics: string[] = [];
  const delays: number[] = [];
  const bodyReadError = codedError('ETIMEDOUT', 'response stream timed out');
  const failedResponse = new Response(bodySecret);
  failedResponse.text = async (): Promise<string> => {
    throw bodyReadError;
  };
  let attempts = 0;
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => {
        attempts += 1;
        return attempts === 1 ? failedResponse : jsonResponse({ result: { data: { tools: [] } } });
      },
      sleep: async (delay): Promise<void> => {
        delays.push(delay);
      },
      writeDiagnostic: (line): void => {
        diagnostics.push(line);
      },
    }),
  );

  assert.deepEqual(await client.call('initialize', 'POST', {}), { tools: [] });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [250]);
  assert.match(diagnostics[0] ?? '', /code=ETIMEDOUT/);
  assert.match(diagnostics[0] ?? '', /retry=true/);
  assert.equal(diagnostics.join('\n').includes(bodySecret), false);
});

test('retries each transient status once for safe tools/list requests', async () => {
  for (const status of [408, 429, 502, 503, 504]) {
    let attempts = 0;
    const delays: number[] = [];
    const client = new RemoteMcpClient(
      clientOptions({
        maxAttempts: 2,
        fetchFn: async (): Promise<Response> => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: { message: 'temporary upstream failure' } }, status)
            : jsonResponse({ result: { data: { status } } });
        },
        sleep: async (delay): Promise<void> => {
          delays.push(delay);
        },
      }),
    );

    assert.deepEqual(await client.call('tools/list', 'GET', {}), { status });
    assert.equal(attempts, 2, `HTTP ${status}`);
    assert.deepEqual(delays, [250], `HTTP ${status}`);
  }
});

test('does not retry non-transient HTTP statuses', async () => {
  for (const status of [400, 401, 403, 500]) {
    let attempts = 0;
    const delays: number[] = [];
    const client = new RemoteMcpClient(
      clientOptions({
        fetchFn: async (): Promise<Response> => {
          attempts += 1;
          return jsonResponse({ error: { message: 'request rejected' } }, status);
        },
        sleep: async (delay): Promise<void> => {
          delays.push(delay);
        },
      }),
    );

    await assert.rejects(client.call('tools/list', 'GET', {}), (error: unknown) => {
      return typeof error === 'object' && error !== null && Reflect.get(error, 'status') === status;
    });
    assert.equal(attempts, 1, `HTTP ${status}`);
    assert.deepEqual(delays, [], `HTTP ${status}`);
  }
});

test('does not retry an unsafe network failure', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => {
        attempts += 1;
        throw codedError('ECONNRESET', 'socket reset');
      },
      sleep: async (delay): Promise<void> => {
        delays.push(delay);
      },
    }),
  );

  await assert.rejects(client.call('tools/call', 'POST', { name: 'dangerous' }), /socket reset/);
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test('stops a safe retrying request at the third failed attempt', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const diagnostics: string[] = [];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => {
        attempts += 1;
        return jsonResponse({ error: { message: 'temporarily unavailable' } }, 503);
      },
      sleep: async (delay): Promise<void> => {
        delays.push(delay);
      },
      writeDiagnostic: (line): void => {
        diagnostics.push(line);
      },
    }),
  );

  await assert.rejects(client.call('resources/list', 'GET', {}));
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [250, 750]);
  assert.match(diagnostics[2] ?? '', /attempt=3\/3/);
  assert.match(diagnostics[2] ?? '', /retry=false/);
});

test('decodes plain JSON and tRPC array response envelopes', async () => {
  const payloads = [
    jsonResponse({ plain: true }),
    jsonResponse({ result: { data: { source: 'plain-envelope' } } }),
    jsonResponse({ result: { data: null } }),
    jsonResponse({ result: 'legacy-result' }),
    jsonResponse([{ result: { data: { source: 'trpc-envelope' } } }]),
  ];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => payloads.shift() ?? jsonResponse({}),
    }),
  );

  assert.deepEqual(await client.call('tools/list', 'GET', {}), { plain: true });
  assert.deepEqual(await client.call('tools/list', 'GET', {}), { source: 'plain-envelope' });
  assert.equal(await client.call('tools/list', 'GET', {}), null);
  assert.equal(await client.call('tools/list', 'GET', {}), 'legacy-result');
  assert.deepEqual(await client.call('tools/list', 'GET', {}), { source: 'trpc-envelope' });
});

test('keeps remote response details out of diagnostics', async () => {
  const remoteSecret = 'response-body-secret';
  const diagnostics: string[] = [];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => jsonResponse({ error: { message: remoteSecret } }, 401),
      writeDiagnostic: (line): void => {
        diagnostics.push(line);
      },
    }),
  );

  await assert.rejects(client.call('tools/list', 'GET', {}), (error: unknown) => {
    return error instanceof Error && error.message.includes(remoteSecret);
  });
  assert.match(diagnostics[0] ?? '', /status=401/);
  assert.match(diagnostics[0] ?? '', /code=HTTP_401/);
  assert.match(diagnostics[0] ?? '', /cause="request failed"/);
  assert.equal(diagnostics.join('\n').includes(remoteSecret), false);
});

test('sends GET input as a query and POST input as a JSON body', async () => {
  const requests: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (url, init): Promise<Response> => {
        requests.push({ url: new URL(String(url)), init });
        return jsonResponse({ result: { data: { ok: true } } });
      },
    }),
  );

  await client.call('tools/list', 'GET', { cursor: 'next' });
  await client.call('initialize', 'POST', { clientInfo: { name: 'test' } });

  assert.equal(requests[0]?.url.pathname, '/remote-mcp/tools%2Flist');
  assert.equal(requests[0]?.url.searchParams.get('input'), JSON.stringify({ cursor: 'next' }));
  assert.equal(requests[0]?.init?.body, undefined);
  assert.equal(new Headers(requests[0]?.init?.headers).get('content-type'), null);
  assert.equal(requests[1]?.url.pathname, '/remote-mcp/initialize');
  assert.equal(requests[1]?.url.search, '');
  assert.equal(requests[1]?.init?.body, JSON.stringify({ clientInfo: { name: 'test' } }));
  assert.equal(new Headers(requests[1]?.init?.headers).get('content-type'), 'application/json');
  assert.equal(new Headers(requests[1]?.init?.headers).get('authorization'), `Bearer ${apiKey}`);
  assert.equal(new Headers(requests[1]?.init?.headers).get('accept'), 'application/json');
});

test('constructs operation endpoints independently of remote URL query and fragment values', async () => {
  let requestUrl: URL | undefined;
  const client = new RemoteMcpClient(
    clientOptions({
      remoteUrl: 'https://gateway.example.test/remote-mcp/?tenant=untrusted#fragment',
      fetchFn: async (url): Promise<Response> => {
        requestUrl = new URL(String(url));
        return jsonResponse({ result: { data: { ok: true } } });
      },
    }),
  );

  await client.call('tools/list', 'GET', { cursor: 'next' });

  assert.equal(requestUrl?.pathname, '/remote-mcp/tools%2Flist');
  assert.equal(requestUrl?.searchParams.get('tenant'), null);
  assert.equal(requestUrl?.searchParams.get('input'), JSON.stringify({ cursor: 'next' }));
  assert.equal(requestUrl?.hash, '');
});

test('returns a bounded error for a non-JSON response without exposing it to diagnostics', async () => {
  const remoteSecret = 'non-json-response-secret';
  const diagnostics: string[] = [];
  const client = new RemoteMcpClient(
    clientOptions({
      fetchFn: async (): Promise<Response> => new Response(remoteSecret.repeat(100), { status: 502 }),
      writeDiagnostic: (line): void => {
        diagnostics.push(line);
      },
      maxAttempts: 1,
    }),
  );

  await assert.rejects(client.call('tools/list', 'GET', {}), (error: unknown) => {
    return error instanceof Error && error.message.length <= 700 && error.message.includes(remoteSecret);
  });
  assert.match(diagnostics[0] ?? '', /code=HTTP_502/);
  assert.match(diagnostics[0] ?? '', /cause="request failed"/);
  assert.equal(diagnostics.join('\n').includes(remoteSecret), false);
});

test('rejects invalid remote URL, timeout, and maximum attempts', () => {
  assert.throws(() => new RemoteMcpClient(clientOptions({ remoteUrl: 'not a URL' })), TypeError);
  for (const remoteUrl of ['ftp://gateway.example.test/remote-mcp', 'ws://gateway.example.test/remote-mcp']) {
    assert.throws(() => new RemoteMcpClient(clientOptions({ remoteUrl })), TypeError);
  }
  for (const timeoutMs of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2_147_483_648,
    Number.MAX_SAFE_INTEGER,
  ]) {
    assert.throws(() => new RemoteMcpClient(clientOptions({ timeoutMs })), TypeError);
  }
  for (const maxAttempts of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(() => new RemoteMcpClient(clientOptions({ maxAttempts })), TypeError);
  }
});
