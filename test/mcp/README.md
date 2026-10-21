# surf MCP server

`src/mcp.js` lets any MCP client drive surf. It speaks JSON-RPC over stdio and
talks to the same daemon as the `surf` command, so the browser, its profile and
its logins are shared. If a daemon is already running for your home, the MCP
server uses it. If not, the first tool call starts one.

## Register with Claude Code

Use the absolute path to this repo:

```
claude mcp add surf -- node C:/Users/WorkHorizon/Desktop/html/cli/src/mcp.js
```

Add `--scope user` to make it available in every project. Check it with
`claude mcp list`.

## Register with a JSON config

Cursor (`~/.cursor/mcp.json`), Claude Desktop (`claude_desktop_config.json`) and
most other clients take the same shape:

```json
{
  "mcpServers": {
    "surf": {
      "command": "node",
      "args": ["C:/Users/WorkHorizon/Desktop/html/cli/src/mcp.js"]
    }
  }
}
```

To use a separate browser profile, add an `env` block:

```json
"env": { "SURF_HOME": "C:/Users/you/.surf-work" }
```

`SURF_SESSION=name` picks a named profile under the default home.

## Tools

| Tool | Use |
|---|---|
| `surf_open` | Go to a URL, optionally get the page back as text. |
| `surf_snap` | Read the page. Interactive elements get refs like `@e3`. |
| `surf_act` | click, fill, type, press, select, check, uncheck, hover, scroll. |
| `surf_screenshot` | Returns an image and its file path. |
| `surf_eval` | Run JavaScript in the page. |
| `surf_run` | Batch of commands, e.g. `open x.com ;; snap`. Covers tabs, wait, text, html, show, hide, stop. |

To sign in to a site, call `surf_run` with `show`, sign in by hand in the window
that opens, then call `surf_run` with `hide`.

## Test

```
node test/mcp/run.js
```

It starts the server with `SURF_HOME` set to a folder under your temp directory,
walks through every tool against example.com, then stops the daemon and deletes
the folder. It needs network access and Chrome.
