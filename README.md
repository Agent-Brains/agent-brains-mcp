# @agent-brains/mcp-client

`@agent-brains/mcp-client` 1.3.0 is a local stdio MCP proxy. It lets MCP clients such as Claude Desktop and Cursor connect to an Agent Brains remote MCP gateway.

## Install and configure

When version 1.3.0 is available from the npm registry, run it with `npx`:

```bash
npx --yes @agent-brains/mcp-client@1.3.0 --version
```

The proxy reads these environment variables:

| Variable | Required | Description |
| --- | --- | --- |
| `AGENT_BRAINS_API_KEY` | Yes | API key sent to the gateway as a bearer token. |
| `REMOTE_MCP_URL` | No | Remote MCP gateway URL. Defaults to `https://api.agent-brains.com/remote-mcp`. Set it explicitly for another gateway. |

For example, an MCP client configuration can launch that package this way:

```json
{
  "mcpServers": {
    "agent-brains": {
      "command": "npx",
      "args": ["--yes", "@agent-brains/mcp-client@1.3.0"],
      "env": {
        "REMOTE_MCP_URL": "https://api.agent-brains.com/remote-mcp",
        "AGENT_BRAINS_API_KEY": "<your-api-key>"
      }
    }
  }
}
```

`--version` writes only the package version to standard output and exits; it does not need gateway configuration.

## Run locally

From this package directory:

```bash
npm install
npm run build
REMOTE_MCP_URL="https://api.agent-brains.com/remote-mcp" AGENT_BRAINS_API_KEY="<your-api-key>" node dist/index.js
```

The process uses standard input and output for MCP JSON-RPC. Start it from an MCP host rather than typing requests manually in a terminal.

## Retries and diagnostics

Only four safe discovery operations have up to three total attempts: `initialize`, `tools/list`, `resources/list`, and `prompts/list`. They retry only transient native network failures and HTTP `408`, `429`, `502`, `503`, or `504`; each attempt has a five-second timeout with bounded backoff. Every other operation is attempted once: `resources/read`, `resources/subscribe`, `resources/unsubscribe`, `prompts/get`, and `tools/call`.

Standard output is reserved exclusively for MCP JSON-RPC messages. Lifecycle and retry diagnostics go to standard error. Those diagnostics use an allowlist of operational fields and redact credentials, headers, URLs, request or response bodies, and environment values as `[Redacted]`.

## Verify the package archive

Before a release, run:

```bash
npm run verify:pack
```

This checks the dry-run archive for `dist/index.js` and `package.json`, packs a real tarball in a temporary directory, installs it with lifecycle scripts disabled, and runs the compiled installed CLI through the stdio integration harness. The command verifies a local archive only; it does not publish anything.
