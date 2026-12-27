# Running a Local Runner on Windows

Connect your Windows workstation (where Godot, Unity, Unreal, or local GPU tooling lives) as a first-class AgentMesh runner so agents run directly against your native Windows filesystem and authenticated CLI tools.

---

## 1. Build or Download the Runner Executable

Download `agentmesh-runner-win32-x64.exe` (and its `.sha256` checksum) directly from the [GitHub Releases](../../releases) assets (or from the **AgentMesh Release Pipeline** workflow artifacts), **or** build the standalone Windows executable locally (`bun build --compile` primary, Node 22 SEA fallback):

```powershell
npm ci
node scripts/build-runner-binary.mjs --target=win32-x64
```

This automatically builds `@agentmesh/shared` and produces `apps/runner/dist/bin/agentmesh-runner-win32-x64.exe` (pass `--version x.y.z` to stamp a specific version string).

> For local source development instead of the compiled `.exe`, run `npm run dev -w @agentmesh/runner` with Node 22+.

---

## 2. Create a Runner Token & Configure `.env`

1. Open the AgentMesh web UI -> **Routing Console** -> **Runners** -> **Local Runner Tokens**.
2. Enter a machine name (for example `win-godot-pc`) and click **Create Token**.
3. Copy the generated `.env` snippet (shown once) and save it as `.env` in the **same folder** as `agentmesh-runner-win32-x64.exe` (for example `C:\AgentMesh\runner\.env`):

```dotenv
RUNNER_SERVER_URL=wss://agents.local.chriskingdon.com/ws/runner
RUNNER_TOKEN=amr_replace-with-generated-token
RUNNER_ID=win-godot-pc
RUNNER_ROLE=local
RUNNER_LABELS=godot,windows
RUNNER_WORKSPACES_ROOT=C:\AgentMesh\workspaces
MAX_CONCURRENT_TURNS=2
```

Notes:
- `RUNNER_SERVER_URL` (alias for `SERVER_WS_URL`) must use `ws://` or `wss://`.
- `RUNNER_TOKEN` is sent as `Authorization: Bearer <token>` and tied to that machine in the **Runners** panel (`token:win-godot-pc`). Clicking **Revoke** in **Local Runner Tokens** immediately disconnects that runner and invalidates its token.
- For headless/cluster setups, `RUNNER_TOKENS="id:secret"` env var and `RUNNER_SHARED_SECRET` are also supported.
- **Automatic CLI harness management**: Agent-capable runners automatically install any missing built-in CLIs (`claude`, `codex`, `copilot`, `agy`) in the background after connecting and keep them (plus eligible DB-configured companions) up to date every 24 hours whenever no turns are active. You can still pre-authenticate your CLIs in your Windows user profile, or control updates with:
  - `RUNNER_AUTO_MANAGE_HARNESSES=false` to disable automatic installs/updates
  - `RUNNER_HARNESS_UPDATE_INTERVAL_HOURS=0` to install missing CLIs only (no periodic updates; default `24`)
  - `RUNNER_CLAUDE_VERSION`, `RUNNER_CODEX_VERSION`, `RUNNER_COPILOT_VERSION`, `RUNNER_AGY_VERSION` to pin specific versions instead of `latest`
- **Automatic Trivy security scanner management**: Local runners automatically install a pinned, SHA256-verified Trivy binary (`v0.69.3` by default, stored under `<STATE_ROOT>/bin`) when `RUNNER_AUTO_MANAGE_HARNESSES` is enabled, or you can override the pin with `RUNNER_TRIVY_VERSION` (note: `0.69.4` is blocked).

---

## 3. First-Run Checklist

1. Run `C:\AgentMesh\runner\agentmesh-runner-win32-x64.exe` in PowerShell and confirm it logs `Starting AgentMesh v3 runner ... role=local labels=[godot,windows]`.
2. Open the AgentMesh web UI -> **Routing Console** -> **Runners** panel.
3. Verify your Windows runner appears with:
   - `LOCAL` role badge, `win32` platform, version (e.g. `v3.0.0`), free disk space, and your configured labels (`godot`, `windows`).
4. Open your game project -> **Context & Settings**:
   - Add `godot` (and/or `windows`) to **Required runner labels**.
   - Turn **Use git worktrees** **Off** so agents edit a single persistent directory that you can keep open in Godot.

---

## 4. Direct Checkout Semantics (`useWorktrees = false`)

When a project has **Use git worktrees** turned **Off**:

- **Persistent directory**: The runner clones once into `<RUNNER_WORKSPACES_ROOT>\direct\<repoSlug>` (e.g. `C:\AgentMesh\workspaces\direct\org__my-godot-game`).
- **Open in Godot**: Because the path never changes between turns or sessions, you can keep that exact folder open in the Godot editor and see live file updates immediately.
- **Sync before turn**: On subsequent turns, the runner runs `git fetch --prune origin` and hard-resets `baseBranch` to the latest `origin/<baseBranch>` head.
- **Dirty-tree protection**: If the direct checkout has uncommitted changes (modified or untracked files, including unsaved editor state), the runner **refuses the turn with `DIRECT_CHECKOUT_DIRTY`** instead of clobbering your work. Commit, stash, or discard local changes before starting the next turn.
- **Per-repo serialization**: Concurrent turns targeting the same repository on the same runner are serialized by an in-daemon mutex keyed by `repoSlug` (different repositories still run in parallel).
- **No worktree GC**: Worktree garbage collection only cleans `<workspacesRoot>\sessions\`; `direct\` checkouts are never auto-deleted.

---

## 5. Auto-Start at Windows Login (Automatic + Task Scheduler)

When `agentmesh-runner-win32-x64.exe` runs with `RUNNER_ROLE=local`, it **automatically registers a Windows Task Scheduler logon task (`AgentMeshLocalRunner`)** on startup (`RUNNER_AUTO_START` defaults to `true` for standalone Windows `local` runners).

- **No admin required**: Uses `InteractiveToken` + `LeastPrivilege` for your current Windows user, so user CLI logins, `computer-use` UIA, and keep-awake all work.
- **Silent background launch**: Launches via `conhost.exe --headless "<exePath>" --background` (falling back to direct `<exePath> --background` if needed) with `WorkingDirectory` set to the runner folder so `.env` is loaded.
- **Single-instance lock & rotating logs**:
  - `<runner-dir>\runner.lock` prevents duplicate runner processes from starting.
  - `<runner-dir>\runner.log` captures timestamped output in background/headless mode (rotates at 5 MB, keeping up to 3 backups `runner.log.1`..`.3`; override path with `RUNNER_LOG_FILE`).

### Managing Auto-Start via CLI

```powershell
# Check current Task Scheduler registration
.\agentmesh-runner-win32-x64.exe --autostart-status

# Manually install or repair the logon task
.\agentmesh-runner-win32-x64.exe --install-autostart

# Remove the logon task
.\agentmesh-runner-win32-x64.exe --uninstall-autostart
```

To opt out of automatic registration, add `RUNNER_AUTO_START=false` to `.env` (and run `--uninstall-autostart` if already registered). You can also customize the task name via `RUNNER_AUTO_START_TASK_NAME`.

### Manual Task Scheduler / Troubleshooting

If you need to start or inspect the task manually from PowerShell:

```powershell
Start-ScheduledTask -TaskName "AgentMeshLocalRunner"
Get-ScheduledTask -TaskName "AgentMeshLocalRunner"
```

---

## 6. Remote & Manual Updates

### One-Click Remote Updates (Recommended)

Standalone compiled runners (`agentmesh-runner-win32-x64.exe`) support remote updates directly from **Routing Console -> Runners**:

1. The server resolves the latest GitHub Release (`agentmesh-runner-win32-x64.exe` and its `.sha256` checksum).
2. When a newer version is available, an **Update to vX.Y.Z** button appears next to the runner.
3. Clicking **Update** safely:
   - Stops dispatching new turns (`draining`) and waits for any in-flight turns to finish.
   - Streams the release binary to `<exe>.new.exe` and enforces mandatory SHA-256 verification.
   - Spawns a detached `--apply-update` helper from the staged binary, cleanly exits the old runner (`exit 0`), rotates the previous binary to `.bak`, swaps the new executable into place (preserving `.env`), and relaunches in the same directory/session.
   - Automatically rolls back to `.bak` if the new binary crashes during its 5-second startup health window.
   - Resumes accepting turns once it reconnects on the new version.

### Manual Updates

1. Stop the running task or process (`Stop-ScheduledTask -TaskName "AgentMeshLocalRunner"` or `Ctrl+C`).
2. Replace `agentmesh-runner-win32-x64.exe` with the newly built/downloaded executable (`.env` stays intact).
3. Restart the task (`Start-ScheduledTask -TaskName "AgentMeshLocalRunner"`).
4. Confirm the updated `vX.Y.Z` string appears in the **Runners** panel.

---

## 7. Computer Use (Native Desktop & Browser Control)

AgentMesh v3 can optionally let an agent inspect and control your native Windows desktop (UI Automation first, screenshot-driven vision fallback) alongside an isolated browser window via Playwright MCP.

### Enabling `computer-use` on Your Local Runner

1. **Label the runner**:
   - Either add `computer-use` to `RUNNER_LABELS` in your runner `.env` (for example `RUNNER_LABELS=computer-use,windows,godot`), **or**
   - Edit the token's labels remotely in the web UI: **Routing Console -> Runners -> Local Runner Tokens -> Edit labels** and add `computer-use` (takes effect immediately for connected runners without restarting the `.exe`; see [ADR: Runner Label System](./adr-runner-labels.md)).
2. **Project routing**: Optionally add `computer-use` to **Required runner labels** in a project's **Context & Settings**. Any session with **Computer Use** enabled automatically appends `computer-use` to `requiredLabels` at dispatch time.
3. **Enable Computer Use on the session**: Desktop/browser turns will only execute when **Computer Use** is enabled on the session (in New Session, Composer, or the Inspector **Context** tab).

### How Desktop & Browser Tools Work

When a session has **Computer Use** enabled:

- **Native Windows Desktop (`agentmesh-desktop` MCP, `win32` only)**:
  - Runs over stdio inside the runner executable (`--desktop-mcp-server`) backed by Windows UI Automation (`System.Windows.Automation`), `SendInput`, and `System.Drawing` screen capture.
  - Agents are instructed to use `launch_app` to open GUI desktop applications directly on your interactive Windows desktop (`WinSta0\Default`) instead of shell commands that may run inside an isolated CLI sandbox.
  - Agents are instructed to use UIA first (`list_windows` -> `focus_window` -> `get_ui_tree` -> `click_element` / `type_text` / `key_press` / `scroll`).
  - `screenshot` saves PNGs into `<worktree>/.agentmesh/screenshots/` and returns MCP image content; AgentMesh automatically publishes those screenshots as `screenshot` artifacts visible inline in the chat timeline and Spec/Artifacts drawer.
  - `click_at` (coordinate fallback for canvas/game viewports without UIA trees) requires an explicit `fallbackReason` and can be disabled entirely by setting `RUNNER_DESKTOP_ALLOW_VISION_FALLBACK=false` in `.env`.
- **Keep-Awake & Windows Lock Screen Handling**:
  - `RUNNER_KEEP_AWAKE` controls Win32 `SetThreadExecutionState` (`ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED`) on a persistent worker thread:
    - `always` *(default for `win32` `local` runners)*: prevents idle display/sleep locks while the runner is running (manual `Win+L` and GPO inactivity locks are always respected). Legacy `accepting_work` values are automatically mapped to `always`.
    - `computer_use`: only holds keep-awake while a `computerUse` turn is executing.
    - `off`: never holds keep-awake.
  - When Windows is locked, the runner reports `desktopLocked: true` (shown as a **Desktop Locked** badge in **Runners**), `agentmesh-desktop` returns a structured `DESKTOP_SESSION_LOCKED` error instead of raw GDI exceptions, and `computerUse` turns trigger a rate-limited Web Push alert reminding you to unlock Windows.
- **Browser Automation (`playwright` MCP)**:
  - Launches `@playwright/mcp` against an isolated persistent automation profile under `<STATE_ROOT>\browser-profiles\<sessionId>` (never your personal Edge/Chrome profile).
  - Runs **headed** by default so you can watch actions on screen; set `RUNNER_PLAYWRIGHT_HEADLESS=true` to run headless, or `RUNNER_PLAYWRIGHT_MCP_COMMAND` to override the launcher command.

### Concurrency & Safety Notes

- **Desktop turn serialization**: Concurrent `computerUse` turns on the same local runner are serialized by an in-daemon desktop mutex so two sessions never fight over the mouse/keyboard/display simultaneously (even across different repositories). Non-`computerUse` turns continue running concurrently up to `MAX_CONCURRENT_TURNS`.
- **Scope & risk**: An enabled `computerUse` turn can see the active display and interact with any open desktop window in your logged-in Windows session. No credential vaulting is provided; keep local runners paused when unattended and only enable Computer Use per session when needed.

---

## 8. Clear RAM & Optional Standby Purge Helper

The **Clear RAM** button in the web UI (**Fleet** / **Runners** / **PolyStrata**) performs a deep memory reclaim on the runner machine:

- Closes idle desktop apps (browsers, Discord, Slack, Spotify, Steam, Ollama, LM Studio) and shuts down idle WSL2 VMs (`wsl --shutdown`).
- Trims process working sets (`EmptyWorkingSet`) for non-protected processes.
- Purges the Windows Modified & Standby Page Lists (`NtSetSystemInformation`) when privileged.
- **Never kills or trims PolyStrata, AgentMesh, or active turns/terminals**: `Clear RAM` collects all Strata fleet PIDs (from PID state files and listening ports), `process.pid`, and active terminal PIDs, expands them to full descendant process trees (`Win32_Process`), and excludes critical/protected process names (`agentmesh-runner*`, `polystrata*`, `strata*`, `llama-server*`, core Windows processes).

### Optional One-Time Elevated Standby Purge Helper

Because local Windows runners intentionally run with `LeastPrivilege` (so CLI logins and `computer-use` work), purging the Windows Standby Page List (`SeProfileSingleProcessPrivilege`) is skipped unless an elevated helper is installed. Working-set trimming and idle-app cleanup still run normally without it.

To enable full standby-RAM purging without elevating the runner itself, run **`--install-ram-helper` once from an elevated (Administrator) PowerShell**:

```powershell
# Run once in an Administrator PowerShell:
.\agentmesh-runner-win32-x64.exe --install-ram-helper

# Check helper task status (works from a normal PowerShell):
.\agentmesh-runner-win32-x64.exe --ram-helper-status

# Remove the helper task later (from an Administrator PowerShell):
.\agentmesh-runner-win32-x64.exe --uninstall-ram-helper
```

How it works:

- Registers an on-demand Windows Task Scheduler task named **`AgentMeshRamPurgeHelper`** running as `NT AUTHORITY\SYSTEM` (`HighestAvailable`) with no triggers.
- Strictly scoped: the task only executes `"<runner.exe>" --purge-standby-ram`, which accepts no user arguments and only enables `SeProfileSingleProcessPrivilege` to flush the Modified Page List and purge the Standby Page List.
- Grants `Authenticated Users` Read+Execute permission on the task so the non-elevated runner can trigger it on demand during **Clear RAM** with no UAC prompts.
- If the helper is not installed, **Clear RAM** succeeds and surfaces a concise warning pointing to `--install-ram-helper`.

## Remote Self-Update & `.new.exe` Files

- Downloaded updates are staged inside `<runnerDir>\.update\<exe>.new.exe` instead of the runner root directory. Do **not** launch a `*.new.exe` file directly—if invoked without `--apply-update`, it prints a warning and exits with code `2` so it never re-points Windows Task Scheduler.
- Legacy root-level `*.new.exe` / `*.exe.new` / `*.update.tmp` files are cleaned up automatically on runner startup (after a short delay so the apply helper completes its health window).
- The `--apply-update` helper logs every phase (parent wait, backup rotation, copy, launch, Task Scheduler fallback, health check, rollback, and errors) to `runner.log` with the `[apply-update]` prefix.
- If a direct `--background` relaunch fails or exits early without holding `runner.lock`, the helper falls back to `schtasks.exe /Run /TN <taskName>` (default `AgentMeshLocalRunner`).
- Failed or rolled-back update details are persisted to `<runnerDir>\.update\last-update-result.json`, reported to the server on reconnect, and shown in the **Runners** panel with **Retry** and **Dismiss** actions. Clicking **Dismiss** (or reconnecting on the target version) clears the file.

---

## 9. System Tray Icon

On Windows, standalone local runners (`agentmesh-runner-win32-x64.exe` with `RUNNER_ROLE=local`) automatically display a native **AgentMesh notification area (system tray) icon** — no extra binaries or dependencies required.

### Icon Status Colors

The tray icon mirrors the AgentMesh logo with a corner status dot:

| Dot Color | State | Meaning |
|---|---|---|
| **Emerald** | `connected` | Connected to the control plane and idle. |
| **Blue** | `busy` | One or more agent turns are currently running. |
| **Amber** | `reconnecting` | Connecting or reconnecting to the control plane. |
| **Red** | `error` | Draining for update, shutting down, or a Strata instance reported an error (hover for details). |

### Tray Menu Actions

- **Double-click icon / Open AgentMesh Web UI**: Opens the AgentMesh dashboard in your default browser.
- **Strata**: View live instance status, **Start**, **Stop**, **Restart**, **Unload Model**, **Switch Model**, toggle **Auto-start Strata**, or **Refresh Status**. Multi-instance fleets show one submenu per instance. Changes sync immediately back to the web UI.
- **Clear RAM**: Runs safe memory reclaim (protecting AgentMesh, all Strata fleet PIDs, and active terminals) and displays a balloon tip with the reclaimed MB.
- **Open Logs / Open Runner Folder**: Opens `runner.log` or the runner directory in Explorer.
- **Start at Login**: Toggles the `AgentMeshLocalRunner` Task Scheduler logon task.
- **Restart Runner**: Prompts for confirmation if turns are active, spawns a detached `--relaunch` helper that waits for the old process to release `runner.lock`, and starts a fresh runner instance.
- **Quit Runner**: Prompts for confirmation if turns are active, leaves Strata running, removes the tray icon, and exits cleanly (`exit 0`, which does not trigger Task Scheduler `RestartOnFailure`).
- **Quit Runner & Stop Strata**: Shown when at least one Strata instance is active; stops all running Strata instances before exiting cleanly.

### Restarting After Quit

Launch `agentmesh-runner-win32-x64.exe` directly or run:

```powershell
Start-ScheduledTask -TaskName "AgentMeshLocalRunner"
```

### Opting Out / Dev Mode Flags

- Set `RUNNER_TRAY=false` in `.env` (or pass `--no-tray`) to run headless without a tray icon.
- Pass `--tray` on Windows to force-enable the tray icon when running from source (`npm run dev -w @agentmesh/runner`).
