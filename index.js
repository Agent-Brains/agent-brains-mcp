#!/usr/bin/env node
'use strict';

void (async () => {
  const [{ Server }, { StdioServerTransport }, sdkTypes] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);

  const remoteUrl = process.env.REMOTE_MCP_URL || 'https://api.agent-brains.com/remote-mcp';

  if (!process.env.AGENT_BRAINS_API_KEY) {
    throw new Error('AGENT_BRAINS_API_KEY environment variable is not set');
  }

  const headers = {
    Authorization: `Bearer ${process.env.AGENT_BRAINS_API_KEY}`,
  };

  const server = new Server(
    {
      name: 'Agent Brains MCP Client',
      version: '1.1.1',
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
    },
  );

  async function callRemote(path, method, input) {
    const url = new URL(`${remoteUrl.replace(/\/$/, '')}/${encodeURIComponent(path)}`);
    const requestHeaders = {
      accept: 'application/json',
      ...headers,
    };

    let body;
    if (method === 'GET') {
      if (input !== undefined) {
        url.searchParams.set('input', JSON.stringify(input));
      }
    } else {
      requestHeaders['content-type'] = 'application/json';
      body = JSON.stringify(input ?? null);
    }

    const response = await fetch(url, { method, headers: requestHeaders, body });
    const text = await response.text();

    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`Remote MCP returned a non-JSON response for ${path}: ${text.slice(0, 500)}`);
      }
    }

    const envelope = Array.isArray(payload) ? payload[0] : payload;
    if (!response.ok || envelope?.error) {
      const message =
        envelope?.error?.message ||
        (text ? text.slice(0, 500) : `HTTP ${response.status}`);
      throw new Error(`Remote MCP ${path} failed: ${message}`);
    }

    return envelope?.result?.data ?? envelope?.result ?? envelope;
  }

  function register(requestSchema, method, path) {
    server.setRequestHandler(requestSchema, async (request) => {
      try {
        return await callRemote(path, method, request);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        console.error(`[agent-brains-mcp] ${path}: ${err.message}`);
        throw err;
      }
    });
  }

  register(sdkTypes.InitializeRequestSchema, 'POST', 'initialize');
  register(sdkTypes.ListToolsRequestSchema, 'GET', 'tools/list');
  register(sdkTypes.CallToolRequestSchema, 'POST', 'tools/call');
  register(sdkTypes.ListResourcesRequestSchema, 'GET', 'resources/list');
  register(sdkTypes.ReadResourceRequestSchema, 'GET', 'resources/read');
  register(sdkTypes.SubscribeRequestSchema, 'POST', 'resources/subscribe');
  register(sdkTypes.UnsubscribeRequestSchema, 'POST', 'resources/unsubscribe');
  register(sdkTypes.ListPromptsRequestSchema, 'GET', 'prompts/list');
  register(sdkTypes.GetPromptRequestSchema, 'GET', 'prompts/get');

  const transport = new StdioServerTransport();
  await server.connect(transport);
})().catch((err) => {
  console.error('Failed to start Agent Brains MCP client:', err?.stack || err?.message || err);
  process.exit(1);
});
