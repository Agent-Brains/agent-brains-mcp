#!/usr/bin/env node
'use strict';

// Uses dynamic import() so this file works as CommonJS on any Node.js >=18,
// regardless of how the process is spawned (npx, MCP inspector, direct node call).
void (async () => {
  const { RemoteMCPClient } = await import('@remote-mcp/client/dist/client.js');

  const remoteUrl = process.env.REMOTE_MCP_URL || 'http://api.agent-brains.com/remote-mcp';

  if (!process.env.AGENT_BRAINS_API_KEY) {
    throw new Error('AGENT_BRAINS_API_KEY environment variable is not set');
  }

  const headers = {};

  headers['Authorization'] = `Bearer ${process.env.AGENT_BRAINS_API_KEY}`;

  const client = new RemoteMCPClient({ remoteUrl, headers });
  await client.start();
})().catch((err) => {
  console.error('Failed to start Agent Brains MCP client:', err?.stack || err?.message || err);
  process.exit(1);
});
