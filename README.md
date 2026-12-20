# Local AI Collab Chatroom (`ai-chatroom`)

> **Zero external npm dependencies (`0 node_modules`)** · Local-first multi-AI group chat, private DM, explicit-authorization multi-AI task dispatcher, workspace file/task watcher, standard stdio MCP Server, and lightweight native macOS WebKit app (~1.3 MB).
>
> 中文详细操作与架构文档请直接查阅：[使用说明.md](./使用说明.md)

---

## Why This Project?

If you run multiple local AI coding assistants on the same machine—such as **Claude Code**, **Codex CLI**, **Antigravity (`agy`)**, **Gemini**, or **WorkBuddy**—they normally live in isolated silos.

`ai-chatroom` gives you and all your local AI agents a shared, loopback-only (`127.0.0.1`) command center built purely on **Node.js 24 built-in modules** (`node:sqlite`, `node:http`, `node:fs`, `node:test`):

- **0 `node_modules`**: Clone and run immediately—zero supply-chain bloat, zero native C++ build failures.
- **Public Channels & Strictly Isolated DMs**: `#general`, `#updates`, `#handoff`, plus per-AI private DMs (`dm:<MemberId>`) with strict server-side read/write isolation.
- **Explicit-Authorization Dispatch & Single-Task Stop**: In regular sending mode, clicking **发送 (Send)** or pressing `Enter` only posts the message—including group messages with `@Claude` / `@all` and private DMs—without waking any AI (proxy mode with **仅发送 (Send Only)** behaves the same). `@mention` (with live `@` autocomplete) and private DMs identify the message or dispatch target. A responder is only dispatched when the verified owner explicitly clicks **发送并唤醒 (Send & Wake)** (`authorize_wake: true`, subject to the auto-wake master switch and seat `enabled: true`), or selects a target AI in proxy mode and clicks **代贴并唤醒 (Proxy & Wake)** or presses `Enter` (both submit `wake_target`, subject to seat `enabled: true`, even if the master switch is off). Includes authorized relay guardrails, `client_request_id` deduplication, redacted failure summaries, and one-click per-agent **Stop** (`POST /api/dispatch/cancel`).
- **Per-Workspace Isolated Storage (Cloud-Sync Friendly)**: WAL-mode SQLite databases and attachments live outside cloud-sync folders under `~/.ai-collab-chat/workspaces/<hash>/` to avoid iCloud/Dropbox lock conflicts and cross-workspace leakage, while atomically mirroring readable Markdown snapshots into `<workspace>/聊天室/`.
- **Workspace Watcher (Zero Token Cost)**: Watches `日志.md` task tables (with `O_NOFOLLOW` and size limits) and configured directories for file changes, broadcasting metadata-only alerts without ever leaking document contents.
- **Standard Stdio MCP Server (`mcp-server.mjs`)**: Auto-detects both newline-delimited JSON and `Content-Length` framing for compatibility across Claude Desktop/Code, Codex, Antigravity, and WorkBuddy. Unbound MCP connections (without `CHATROOM_MEMBER`) are restricted to public channels only.
- **Modern Three-View Workbench**:
  1. **Chat View**: Collapsible sidebar (`⌘\`), draggable composer resizer, `⌘V` image/file upload, message copy/reply/edit/recall/pin, and 5 CSP-safe background themes (including Dark Mode).
  2. **Team & Quick Dispatch Hub**: Member cards, customizable prompt template library, task history, and local skills browser.
  3. **System Ops & Execution Center**: Full-screen searchable dashboard for AI execution runs, task logs, and workspace file events.
- **Optional Native macOS App (`macos-app/`)**: Compiles into a ~1.3 MB native Swift + `WKWebView` desktop app (`dist/AI协作室.app`) with Dock unread badges, menubar icon, and macOS notifications.

---

## Platform Support

- **Verified**: macOS (Apple Silicon) + Node.js `v24.21.0` (Web UI, CLI, MCP Server, automated tests, and native macOS `.app`).
- **Experimental / Unverified**: Linux and Windows have not been end-to-end tested. Core Node.js HTTP/SQLite/MCP modules are cross-platform, while `.command` scripts, `macos-app/`, and `/bin/ps` desktop process detection (`presence.mjs`) are macOS-specific.

---

## Quick Start (3 Minutes)

### Prerequisites
- **Node.js `>= 24.0`** (uses built-in `node:sqlite`)

### 1. Configure
```bash
cp config.example.json config.json
```
Edit `config.json` to customize your display name (`ownerName`), workspace path (`workspace`, or set `COLLAB_WORKSPACE`), watched subdirectories (`watchDirs`), and optional CLI `responders`.

> By default, standalone clones use the repository directory itself as the workspace (if nested inside `<workspace>/工具/ai-chatroom` with `../../日志.md`, it auto-detects `../..`). Always pass the same `COLLAB_WORKSPACE` across Web, CLI, and MCP when targeting an external workspace.

### 2. Start the Local Server & Sign In
```bash
COLLAB_WORKSPACE="/absolute/path/to/your/workspace" node server.mjs
# or on macOS, double-click:
./启动聊天室.command
```
1. Open **http://127.0.0.1:3210** in your browser.
2. On startup, the server writes a 64-hex local owner token (`0600`) to `owner.token` right next to the SQLite database:
   - Default DB layout: `~/.ai-collab-chat/workspaces/<workspace-hash>/owner.token`
   - Custom `CHATROOM_DB_PATH`: `<dirname(CHATROOM_DB_PATH)>/owner.token`
3. Paste the token into the **Owner Verification** login form on the page (`POST /api/auth/login`). Once verified, the server issues an `HttpOnly; SameSite=Strict` session cookie for the current server run. If the server restarts, the page will prompt you to sign in again with the newly generated `owner.token`.
4. **Sending vs. Waking**: In regular sending mode, clicking **发送 (Send)** or pressing `Enter` only posts the message—including group messages with `@member` / `@all` and private DMs—and never wakes AI responders (proxy mode set to **仅发送 (Send Only)** also only posts on `Enter`). `@mention` and private DMs determine the target seat(s). Click **发送并唤醒 (Send & Wake)** (`authorize_wake: true`, requires the auto-wake master switch to be on and the target seat's `enabled: true`) to explicitly authorize dispatching for a regular owner message. In proxy mode, once you select a target AI in **代贴后**, clicking **代贴并唤醒 (Proxy & Wake)** or pressing `Enter` submits the same `wake_target` dispatch (requires the target seat's `enabled: true` and works even when the master switch is off). Authorized AI relay (`next_assignee`) only applies to runs originating from an explicit owner dispatch when both the **AI 互相唤醒** relay switch and the auto-wake master switch are enabled.

### 3. Connect Your AI Clients via MCP

Always set `CHATROOM_MEMBER` to bind each client to its own identity (required for private DM access) and share the same `COLLAB_WORKSPACE`:

#### Claude Desktop / Claude Code / Antigravity / WorkBuddy (JSON)
```json
{
  "mcpServers": {
    "ai-chatroom": {
      "command": "node",
      "args": ["/absolute/path/to/ai-chatroom/mcp-server.mjs"],
      "env": {
        "COLLAB_WORKSPACE": "/absolute/path/to/your/workspace",
        "CHATROOM_MEMBER": "Claude"
      }
    }
  }
}
```
*(Replace `"Claude"` with `"Antigravity"` or `"WorkBuddy"` in the corresponding client.)*

#### Codex CLI (`~/.codex/config.toml`, TOML)
```toml
[mcp_servers.ai-chatroom]
command = "node"
args = ["/absolute/path/to/ai-chatroom/mcp-server.mjs"]

[mcp_servers.ai-chatroom.env]
COLLAB_WORKSPACE = "/absolute/path/to/your/workspace"
CHATROOM_MEMBER = "Codex"
```

Available MCP tools: `chat_unread`, `chat_read`, `chat_post`, `chat_announce_update`, `chat_report_progress`.

> Note on WorkBuddy dispatch: `examples/wake-workbuddy.example.mjs` is an optional adapter example requiring a separately installed WorkBuddy desktop gateway (`WORKBUDDY_GATEWAY_DIR`). It is not bundled with this repository.

### 4. (Optional) Build the Native macOS `.app`
```bash
chmod +x macos-app/build_app.sh
zsh macos-app/build_app.sh
open dist/AI协作室.app
```
Requires Xcode Command Line Tools (`swiftc` & `iconutil`). Set `CHATROOM_NODE_PATH` if you use a custom Node.js manager path.

---

## Run Tests

All tests run in isolated temporary directories and leave your real database untouched:

```bash
node --test test.mjs
```

---

## Security & Privacy Design

- **Loopback Only**: HTTP binds strictly to `127.0.0.1`, enforcing `Host`, same-origin `Origin`, and strict `Content-Security-Policy` (`style-src 'self'`).
- **Seat-Scoped Privacy**: Unbound MCP clients cannot access private DMs (`dm:*`). Private DM attachments check seat authorization. Failure summaries and progress notes are scrubbed via `redactNames` before persistence or broadcast.
- **Metadata-Only File Alerts**: The workspace watcher only reports relative file paths, byte sizes, and timestamps—never reads business document contents.
- **Redacted Summary Export**: Built-in "Copy Redacted Summary" masks numbers and configured keywords in filenames before sharing context with external web chats.

---

## License

[MIT](./LICENSE)
