# Install the testfaf MCP server (instructions for agents)

testfaf is a self-hosted Streamable HTTP MCP server. It is a long-running local process, not a stdio command, so start it first and then register its URL.

## 1. Check for Bun

`bun --version` must print 1.3 or newer. If Bun is missing, ask the user to install it from https://bun.sh. Node.js alone cannot run testfaf.

## 2. Start the server

Run this in a terminal that stays open:

```bash
bunx testfaf serve
```

If the package cannot be fetched, run it from source:

```bash
git clone https://github.com/johnstryder/testfaf.git
cd testfaf && bun install && bun run serve
```

`curl http://127.0.0.1:8787/health` should return JSON with `"ok":true`. If port 8787 is taken, add `--port <port>` and use that port below.

The server runs code from the repos it is given. Keep it on `127.0.0.1` unless `TESTFAF_API_TOKEN` is set.

## 3. Register it

Cline (`cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "testfaf": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

If the server was started with `TESTFAF_API_TOKEN`, add `"headers": { "Authorization": "Bearer <token>" }`. For Claude Code, Cursor and Codex, see the [README](./README.md#2-connect-your-agent).

## 4. Check it

The client should list five tools: `upload_test`, `modify_test`, `run_test`, `send_code_diff` and `mutate_diff`. [AGENT.md](./AGENT.md) explains how to use them.
