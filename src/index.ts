#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  EmptyResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  InitializeRequestSchema,
  InitializeResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  McpError,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  type ServerResult,
} from '@modelcontextprotocol/sdk/types.js';

import packageMetadata from '../package.json';
import { formatFatalDiagnostic, formatStartupDiagnostic } from './diagnostics.js';
import { RemoteMcpClient } from './remote-client.js';
import { DEFAULT_MAX_ATTEMPTS, DEFAULT_TIMEOUT_MS, type RemoteOperation } from './retry-policy.js';

const DEFAULT_REMOTE_URL = 'https://api.agent-brains.com/remote-mcp';
const REMOTE_MCP_ERROR_MESSAGE = 'Remote MCP request failed';

interface ResultSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

const resultSchemas: Readonly<Record<RemoteOperation, ResultSchema<ServerResult>>> = {
  initialize: InitializeResultSchema,
  'tools/list': ListToolsResultSchema,
  'tools/call': CallToolResultSchema,
  'resources/list': ListResourcesResultSchema,
  'resources/read': ReadResourceResultSchema,
  'resources/subscribe': EmptyResultSchema,
  'resources/unsubscribe': EmptyResultSchema,
  'prompts/list': ListPromptsResultSchema,
  'prompts/get': GetPromptResultSchema,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function packageVersion(metadata: unknown): string {
  if (isRecord(metadata) && typeof metadata.version === 'string' && metadata.version.length > 0) {
    return metadata.version;
  }

  throw new Error('package metadata must include a version');
}

function extractRemoteInput(request: unknown): unknown {
  let current = request;

  while (isRecord(current) && 'params' in current) {
    current = current.params ?? {};
  }

  return current ?? {};
}

function validateRemoteResult(operation: RemoteOperation, result: unknown): ServerResult {
  const parsed = resultSchemas[operation].safeParse(result);
  if (!parsed.success) {
    throw new Error('Remote MCP returned an invalid result');
  }

  return parsed.data;
}

async function callRemote(
  client: RemoteMcpClient,
  operation: RemoteOperation,
  method: 'GET' | 'POST',
  input: unknown,
): Promise<ServerResult> {
  try {
    return validateRemoteResult(operation, await client.call(operation, method, input));
  } catch {
    throw new McpError(ErrorCode.InternalError, REMOTE_MCP_ERROR_MESSAGE);
  }
}

function writeDiagnostic(line: string): void {
  process.stderr.write(`${line}\n`);
}

async function run(): Promise<void> {
  const version = packageVersion(packageMetadata);

  if (process.argv.includes('--version')) {
    process.stdout.write(`${version}\n`);
    return;
  }

  const apiKey = process.env.AGENT_BRAINS_API_KEY;
  if (!apiKey) {
    throw new Error('AGENT_BRAINS_API_KEY environment variable is not set');
  }

  const remoteUrl = process.env.REMOTE_MCP_URL ?? DEFAULT_REMOTE_URL;
  const remoteClient = new RemoteMcpClient({
    remoteUrl,
    apiKey,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    writeDiagnostic,
  });
  const remoteHost = new URL(remoteUrl).hostname;

  writeDiagnostic(
    formatStartupDiagnostic({
      version,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      host: remoteHost,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
    }),
  );

  const server = new Server(
    { name: 'Agent Brains MCP Client', version },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
    },
  );

  const register = (
    requestSchema:
      | typeof InitializeRequestSchema
      | typeof ListToolsRequestSchema
      | typeof CallToolRequestSchema
      | typeof ListResourcesRequestSchema
      | typeof ReadResourceRequestSchema
      | typeof SubscribeRequestSchema
      | typeof UnsubscribeRequestSchema
      | typeof ListPromptsRequestSchema
      | typeof GetPromptRequestSchema,
    method: 'GET' | 'POST',
    operation: RemoteOperation,
  ): void => {
    server.setRequestHandler(requestSchema, async (request) => {
      return callRemote(remoteClient, operation, method, extractRemoteInput(request));
    });
  };

  register(InitializeRequestSchema, 'POST', 'initialize');
  register(ListToolsRequestSchema, 'GET', 'tools/list');
  register(CallToolRequestSchema, 'POST', 'tools/call');
  register(ListResourcesRequestSchema, 'GET', 'resources/list');
  register(ReadResourceRequestSchema, 'GET', 'resources/read');
  register(SubscribeRequestSchema, 'POST', 'resources/subscribe');
  register(UnsubscribeRequestSchema, 'POST', 'resources/unsubscribe');
  register(ListPromptsRequestSchema, 'GET', 'prompts/list');
  register(GetPromptRequestSchema, 'GET', 'prompts/get');

  await server.connect(new StdioServerTransport());
}

void run().catch((error: unknown) => {
  const apiKey = process.env.AGENT_BRAINS_API_KEY;
  writeDiagnostic(formatFatalDiagnostic(error, apiKey ? [apiKey] : []));
  process.exitCode = 1;
});
