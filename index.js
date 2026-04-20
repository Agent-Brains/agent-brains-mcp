#!/usr/bin/env node
'use strict';

// Uses dynamic import() so this file works as CommonJS on any Node.js >=18,
// regardless of how the process is spawned (npx, MCP inspector, direct node call).
void (async () => {
  const { RemoteMCPClient } = await import('@remote-mcp/client/dist/client.js');

  const remoteUrl = process.env.REMOTE_MCP_URL || 'http://api.agent-brains.com/remote-mcp';

  // Collect headers from HTTP_HEADER_* env vars
  // e.g. HTTP_HEADER_Authorization=API-Key foo  →  { Authorization: 'API-Key foo' }
  const headers = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('HTTP_HEADER_')) {
      headers[key.slice('HTTP_HEADER_'.length)] = value || '';
    }
  }

  headers['Authorization'] = `Bearer ${process.env.AGENT_BRAINS_API_KEY}`;

  const client = new RemoteMCPClient({ remoteUrl, headers });
  await client.start();
})().catch((err) => {
  console.error('Failed to start Agent Brains MCP client:', err?.stack || err?.message || err);
  process.exit(1);
});
