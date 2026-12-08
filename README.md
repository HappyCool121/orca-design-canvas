# Design Canvas for Orca

An infinite collaborative design canvas built natively for **Orca** (`>= 1.4.291`) so humans and coding agents share visual design intent directly inside the workspace.

## Install in Orca

```bash
orca plugin install HappyCool121/orca-design-canvas
```

Orca will display the plugin's capability summary and an approval command (`--approve <fingerprint>`). Re-run with the printed approval flag (or approve in Orca Desktop) to enable it.

To update later:

```bash
orca plugin update HappyCool121.design-canvas
```

## Features

- **Native `.canvas.json` Editor & New File Template** — Open or create `.canvas.json` boards right alongside your code with 3-way sync and automatic git-exclusion for workspace boards (`.orca/design.canvas.json`).
- **Unified Native Orca Right Sidebar** — Inspect & edit nodes/groups, jump to spatial comment pins, manage named **Focus Sessions**, browse **Version History & Diffs**, switch boards, and launch or dispatch briefs to running Orca agents—all flush inside Orca's native sidebar.
- **Auto-Wired MCP Server** — Registers `design-canvas` (`http://127.0.0.1:4310/mcp`) automatically for launched agents and injects `DESIGN_CANVAS_BOARD` / `DESIGN_CANVAS_URL` via `agent.launch.before`.
- **Spatial Media & Live Previews** — Drop/paste images (with non-destructive cropping), videos (with timestamped comment pins), sticky notes, inline HTML/CSS prototypes, and live website previews.
  - Turn on **Settings → Browser → Agent Browser Use** in Orca for 1-click Live Browser tabs with unrestricted interactive `http://localhost:*` previews.
- **Smart Grouping & Card Stacking** — Group related items (`G` / `⌘G`), drag cards freely in or out of groups (or directly between groups), attach shared Group Context for agents, collapse groups to reclaim GPU/DOM budget, or resize a group smaller to smoothly tile its cards into an interactive displaced stack.
- **Focus Sessions & Agent Sandboxing** — Spotlight items (`F`), lock write scopes (`Open`, `Write-Scoped`, `Isolated`, `Exclusive Write-Lock`), and launch or message Orca agents scoped directly to a focus collection.

## Quick Shortcuts

| Shortcut | Action |
|---|---|
| `Cmd/Ctrl + Shift + D` | Open Design Canvas for the active workspace |
| `V` / `H` | Select & Move / Pan Canvas |
| `C` | Pin Comment on any image, video frame, preview, or canvas spot |
| `N` / `W` / `I` | Add Note / Add Web Preview / Upload Image |
| `G` / `⌘G` | Add Group / Group selected items |
| `F` | Toggle selected items in active Focus Session |
| `⌘Z` | Undo last canvas change |
| `Shift + 1` | Fit all items to screen |

## Permissions Requested

Design Canvas runs as an Orca `trusted-worker` to host its local loopback HTTP/WebSocket/MCP server (`127.0.0.1:4310`) and manage workspace board files:

- `workspace:read` / `workspace:write` — Map active Orca workspaces to boards, focus terminals, and open `.canvas.json` files.
- `agent:read` / `agent:launch` / `terminal:send` — Display running Orca agents, launch agents on Focus Sessions, and send pin/focus briefs to agent terminals.
- `storage:own` / `settings:own` / `notifications:show` — Persist board registry/settings and notify on agent canvas updates.

## Source Code

Built from the [HappyCool121/design-canvas](https://github.com/HappyCool121/design-canvas) source repository. This repository contains the self-contained, zero-`node_modules` prebuilt Orca plugin distribution.

## License

MIT © HappyCool121
