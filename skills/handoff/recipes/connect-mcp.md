# Connect a coding agent to Handoff MCP

Every Handoff docs app that runs as a server serves a Model Context Protocol
endpoint at `/api/mcp/` (stateless Streamable HTTP). An agent uses it to find
the components, tokens and pages that exist, so it does not invent markup or
values. A static export serves no endpoint.

| Target | Endpoint | Credential |
| --- | --- | --- |
| Workspace (`npm run start`) | `http://localhost:3000/api/mcp/` | None |
| Registry | `<registry url>/api/mcp/` | Access token with read access |

Keep the trailing slash. `/api/mcp` answers with a 308 redirect.

## Steps

1. Get the URL. For a local workspace, start it with `npm run start` (or
   `npm run handoff:dev` in the subdirectory layout). For a registry, ask the
   user for its URL.
2. For a registry, get a token: `npx handoff-app login --url <registry url>`
   (device flow; the user approves in the browser), or a token from Account →
   Access tokens. Read access is enough.
3. Add the server to the agent's config. Claude Code:

   ```bash
   claude mcp add --transport http handoff http://localhost:3000/api/mcp/
   claude mcp add --transport http handoff https://registry.example.com/api/mcp/ --header "Authorization: Bearer $HANDOFF_TOKEN"
   ```

   Cursor reads this shape from `.cursor/mcp.json`. VS Code reads the same
   entry from `.vscode/mcp.json`, under a top-level `servers` key instead of
   `mcpServers`:

   ```json
   {
     "mcpServers": {
       "handoff": {
         "type": "http",
         "url": "https://registry.example.com/api/mcp/",
         "headers": { "Authorization": "Bearer ${env:HANDOFF_TOKEN}" }
       }
     }
   }
   ```

   Never write a real token into a committed file. The docs app shows a
   ready-made config behind the plug icon in its header.

4. Discovery: a server deployment also serves a server card at
   `/api/mcp/server-card/` and an AI Catalog at
   `/.well-known/ai-catalog.json` (MCP SEP-2127). Clients that support
   discovery can find the endpoint from the site URL alone.

## How to use the tools

The server sends these instructions on connect. In short:

1. Start with `handoff_search_components` to find what exists, then
   `handoff_get_component` for its props, previews and guidance.
2. Take colors, type and spacing from `handoff_get_tokens`. Do not invent values.
3. Compose only from catalog components. If nothing fits, say so instead of
   writing a lookalike.
4. Read guidance with `handoff_search_pages` and `handoff_get_page`.
5. Before you hand off, check each component you used against its
   `shouldDo` / `shouldNotDo` and its `argsSchema`.

## Verify

```bash
curl -s -X POST http://localhost:3000/api/mcp/ \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The response lists `handoff_search_components` and the other `handoff_*`
tools. A registry returns 401 without a token.
