import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const PACKAGE_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = process.env.MCP_CLIENT_ENTRY ?? path.join(PACKAGE_DIRECTORY, 'dist', 'index.js');
const API_KEY = 'integration-secret-api-key';
const REQUEST_TIMEOUT_MS = 5_000;
const CHILD_EXIT_TIMEOUT_MS = 1_000;

interface GatewayRequest {
  operation: string;
  method: string | undefined;
  pathname: string;
  authorization: string | undefined;
  searchInput: string | null;
  body: string;
}

interface Gateway {
  url: string;
  operations: Map<string, number>;
  requests: GatewayRequest[];
  close(): Promise<void>;
}

interface Cli {
  child: ChildProcessWithoutNullStreams;
  stderr(): string;
  stdout(): string;
  request(message: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(message: Record<string, unknown>): void;
  close(): Promise<void>;
}

interface PendingResponse {
  id: number;
  resolve(message: Record<string, unknown>): void;
  reject(error: Error): void;
}

function trpcResponse(data: unknown): string {
  return JSON.stringify({ result: { data } });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request) body += chunk;
  return body;
}

async function createGateway(
  handler: (request: GatewayRequest, response: ServerResponse, count: number) => void | Promise<void>,
): Promise<Gateway> {
  const operations = new Map<string, number>();
  const requests: GatewayRequest[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const operation = decodeURIComponent(url.pathname.slice(1));
      const count = (operations.get(operation) ?? 0) + 1;
      const captured = {
        operation,
        method: request.method,
        pathname: url.pathname,
        authorization: request.headers.authorization,
        searchInput: url.searchParams.get('input'),
        body: await readBody(request),
      };
      operations.set(operation, count);
      requests.push(captured);

      try {
        await handler(captured, response, count);
      } catch {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'test gateway failed' } }));
      }
    })();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return {
    url: `http://127.0.0.1:${address.port}`,
    operations,
    requests,
    async close() {
      server.close();
      await once(server, 'close');
    },
  };
}

async function waitForChildExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;

  const exited = once(child, 'exit').then(() => true);
  const exitedBeforeDeadline = await Promise.race([exited, delay(CHILD_EXIT_TIMEOUT_MS).then(() => false)]);
  if (exitedBeforeDeadline || child.exitCode !== null) return;

  child.kill('SIGKILL');
  await exited;
}

async function startCli(remoteUrl: string): Promise<Cli> {
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, AGENT_BRAINS_API_KEY: API_KEY, REMOTE_MCP_URL: remoteUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdout = '';
  let stdoutHistory = '';
  const received: Record<string, unknown>[] = [];
  const waiters: PendingResponse[] = [];

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutHistory += chunk;
    stdout += chunk;
    const lines = stdout.split('\n');
    stdout = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length === 0) continue;
      const message = JSON.parse(line) as Record<string, unknown>;
      const id = message.id;
      if (typeof id === 'number') {
        const index = waiters.findIndex((waiter) => waiter.id === id);
        if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
        else received.push(message);
      }
    }
  });
  child.once('exit', (code, signal) => {
    const error = new Error(`CLI exited before responding (code=${String(code)} signal=${String(signal)})`);
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  });

  return {
    child,
    stderr: () => stderr,
    stdout: () => stdoutHistory,
    request(message) {
      const id = message.id;
      assert.equal(typeof id, 'number');
      const existing = received.findIndex((response) => response.id === id);
      if (existing >= 0) return Promise.resolve(received.splice(existing, 1)[0]);

      return new Promise((resolve, reject) => {
        const settle = (callback: () => void): void => {
          clearTimeout(timeout);
          callback();
        };
        const pending: PendingResponse = {
          id,
          resolve: (response) => settle(() => resolve(response)),
          reject: (error) => settle(() => reject(error)),
        };
        const timeout = setTimeout(() => {
          const index = waiters.indexOf(pending);
          if (index >= 0) waiters.splice(index, 1);
          pending.reject(new Error(`Timed out waiting for MCP response ${id}`));
        }, REQUEST_TIMEOUT_MS);
        waiters.push(pending);
        child.stdin.write(`${JSON.stringify(message)}\n`);
      });
    },
    notify(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      const exited = waitForChildExit(child);
      if (child.exitCode === null && !child.killed) child.kill();
      await exited;
    },
  };
}

function initializeRequest(id: number): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  };
}

function remoteResult(operation: string): unknown {
  switch (operation) {
    case 'initialize':
      return { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'gateway', version: '1.0.0' } };
    case 'tools/list':
      return { tools: [{ name: 'echo', description: 'Echoes input', inputSchema: { type: 'object' } }] };
    case 'tools/call':
      return { content: [{ type: 'text', text: 'hello' }] };
    case 'resources/list':
      return { resources: [] };
    case 'resources/read':
      return { contents: [{ uri: 'file:///example.txt', text: 'example' }] };
    case 'resources/subscribe':
    case 'resources/unsubscribe':
      return {};
    case 'prompts/list':
      return { prompts: [] };
    case 'prompts/get':
      return { messages: [{ role: 'user', content: { type: 'text', text: 'prompt' } }] };
    default:
      throw new Error(`Unexpected operation ${operation}`);
  }
}

test('stdio proxy retries initialize and preserves all remote MCP mappings', async (t) => {
  const gateway = await createGateway((request, response, count) => {
    if (request.operation === 'initialize' && count === 1) {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'temporarily unavailable' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(trpcResponse(remoteResult(request.operation)));
  });
  const cli = await startCli(gateway.url);
  t.after(async () => {
    await cli.close();
    await gateway.close();
  });

  const inputs = new Map<string, Record<string, unknown>>([
    ['initialize', initializeRequest(1).params as Record<string, unknown>],
    ['tools/list', { cursor: 'tools cursor', _meta: { progressToken: 'tools-list' } }],
    ['tools/call', { name: 'echo', arguments: { nested: { value: 'hello' } }, _meta: { progressToken: 'tools-call' } }],
    ['resources/list', { cursor: 'resources cursor', _meta: { progressToken: 'resources-list' } }],
    ['resources/read', { uri: 'file:///example.txt', _meta: { progressToken: 'resources-read' } }],
    ['resources/subscribe', { uri: 'file:///example.txt', _meta: { progressToken: 'subscribe' } }],
    ['resources/unsubscribe', { uri: 'file:///example.txt', _meta: { progressToken: 'unsubscribe' } }],
    ['prompts/list', { cursor: 'prompts cursor', _meta: { progressToken: 'prompts-list' } }],
    ['prompts/get', { name: 'welcome', arguments: { user: 'Ada' }, _meta: { progressToken: 'prompt-get' } }],
  ]);
  const requests = [
    initializeRequest(1),
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: inputs.get('tools/list') },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: inputs.get('tools/call') },
    { jsonrpc: '2.0', id: 4, method: 'resources/list', params: inputs.get('resources/list') },
    { jsonrpc: '2.0', id: 5, method: 'resources/read', params: inputs.get('resources/read') },
    { jsonrpc: '2.0', id: 6, method: 'resources/subscribe', params: inputs.get('resources/subscribe') },
    { jsonrpc: '2.0', id: 7, method: 'resources/unsubscribe', params: inputs.get('resources/unsubscribe') },
    { jsonrpc: '2.0', id: 8, method: 'prompts/list', params: inputs.get('prompts/list') },
    { jsonrpc: '2.0', id: 9, method: 'prompts/get', params: inputs.get('prompts/get') },
  ];
  const responses: Record<string, unknown>[] = [];
  for (const request of requests) {
    responses.push(await cli.request(request));
    if (request.method === 'initialize') {
      cli.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    }
  }

  assert.deepEqual(responses.map((response) => response.result), [
    remoteResult('initialize'),
    remoteResult('tools/list'),
    remoteResult('tools/call'),
    remoteResult('resources/list'),
    remoteResult('resources/read'),
    remoteResult('resources/subscribe'),
    remoteResult('resources/unsubscribe'),
    remoteResult('prompts/list'),
    remoteResult('prompts/get'),
  ]);
  assert.equal(gateway.operations.get('initialize'), 2);
  assert.match(cli.stderr(), /event=startup version=1\.3\.0/);
  assert.match(cli.stderr(), /operation=initialize.*attempt=1\/3.*retry=true/);
  assert.equal(cli.stderr().includes(API_KEY), false);

  const expectedMappings: ReadonlyArray<readonly [string, 'GET' | 'POST']> = [
    ['initialize', 'POST'], ['initialize', 'POST'], ['tools/list', 'GET'], ['tools/call', 'POST'],
    ['resources/list', 'GET'], ['resources/read', 'GET'], ['resources/subscribe', 'POST'],
    ['resources/unsubscribe', 'POST'], ['prompts/list', 'GET'], ['prompts/get', 'GET'],
  ];
  assert.equal(gateway.requests.length, expectedMappings.length);
  for (const [index, [operation, method]] of expectedMappings.entries()) {
    const captured = gateway.requests[index];
    const input = inputs.get(operation);
    assert.ok(input);
    assert.equal(captured.operation, operation);
    assert.equal(captured.method, method);
    assert.equal(captured.pathname, `/${encodeURIComponent(operation)}`);
    assert.equal(captured.authorization, `Bearer ${API_KEY}`);
    if (method === 'GET') {
      assert.notEqual(captured.searchInput, null);
      assert.deepEqual(JSON.parse(captured.searchInput), input);
      assert.equal(captured.body, '');
    } else {
      assert.equal(captured.searchInput, null);
      assert.deepEqual(JSON.parse(captured.body), input);
    }
  }
});

test('stdio proxy returns a static MCP error without leaking a sensitive remote body', async (t) => {
  const remoteBodyMarker = 'API_KEY=remote-response-secret';
  const gateway = await createGateway((request, response) => {
    if (request.operation === 'tools/call') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: remoteBodyMarker } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(trpcResponse(remoteResult(request.operation)));
  });
  const cli = await startCli(gateway.url);
  t.after(async () => {
    await cli.close();
    await gateway.close();
  });

  await cli.request(initializeRequest(1));
  cli.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = await cli.request({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } });

  assert.deepEqual(call.error, { code: -32603, message: 'MCP error -32603: Remote MCP request failed' });
  assert.equal(gateway.operations.get('tools/call'), 1);
  assert.match(cli.stderr(), /operation=tools\/call.*attempt=1\/3.*retry=false/);
  assert.equal(cli.stdout().includes(remoteBodyMarker), false);
  assert.equal(cli.stderr().includes(remoteBodyMarker), false);
  assert.equal(cli.stderr().includes(API_KEY), false);
});

test('stdio proxy rejects an invalid remote result without exposing its contents', async (t) => {
  const remoteBodyMarker = 'API_KEY=invalid-result-secret';
  const gateway = await createGateway((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(trpcResponse(
      request.operation === 'tools/call'
        ? { content: remoteBodyMarker }
        : remoteResult(request.operation),
    ));
  });
  const cli = await startCli(gateway.url);
  t.after(async () => {
    await cli.close();
    await gateway.close();
  });

  await cli.request(initializeRequest(1));
  cli.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = await cli.request({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } });

  assert.deepEqual(call.error, { code: -32603, message: 'MCP error -32603: Remote MCP request failed' });
  assert.equal(cli.stdout().includes(remoteBodyMarker), false);
  assert.equal(cli.stderr().includes(remoteBodyMarker), false);
});

test('compiled CLI preserves the executable shebang and reports its package version', async () => {
  const firstLine = (await readFile(ENTRY, 'utf8')).split('\n', 1)[0];
  assert.equal(firstLine, '#!/usr/bin/env node');

  const child = spawn(process.execPath, [ENTRY, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'exit');

  assert.equal(code, 0);
  assert.equal(stdout, '1.3.0\n');
  assert.equal(stderr, '');
});
