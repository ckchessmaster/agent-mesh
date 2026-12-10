# External Local LLM Integration

AgentMesh treats workstation-hosted inference servers (such as llama.cpp, vLLM, LM Studio, Ollama, or other OpenAI/Anthropic-compatible local servers) as **external HTTP providers** (`kind: "custom"`). When a connected runner has **Strata Terminal** installed, the runner can optionally detect, verify, start, stop, and restart Strata on demand without mutating Strata's own configuration files.

---

## 1. Environment & Secret Configuration (No Secrets in Git)

Never commit API keys, bearer tokens, or `MASTER_ENCRYPTION_KEY` into `deploy/helm/agent-mesh/values.yaml` or source control.

### Control-Plane & Runner Secrets (`agent-mesh-secrets` / `.env`)

| Key | Component | Purpose |
| --- | --- | --- |
| `MASTER_ENCRYPTION_KEY` | `server` | Required in production (32-byte hex or base64). Encrypts each provider's `apiKey` and `env` at rest in PostgreSQL (`provider_accounts.encrypted_creds`) using AES-256-GCM. |
| `STATIC_API_KEY` | `server` | Optional admin Bearer token for headless provider registration scripts (`POST /api/providers`). |
| `TS_AUTHKEY` | `runner` | Required only when `runner.tailscale.enabled=true` in Helm so the pooled runner can reach your workstation over Tailscale MagicDNS (e.g. `my-workstation.tailnet.ts.net`). |

### Provider Credential Storage (Shell-Only Registration)

Pass your endpoint bearer token via an interactive shell variable (`$LOCAL_LLM_API_KEY`) when registering the provider via API, or paste it into the **Routing Console -> Add Provider -> API Key** field in the web UI. The server encrypts it into PostgreSQL and never echoes it back in `GET /api/providers` responses.

```bash
# Export in your local shell only (do NOT commit to git or Helm values):
read -rsp "Local LLM API key: " LOCAL_LLM_API_KEY; echo
read -rsp "AgentMesh STATIC_API_KEY: " AGENTMESH_API_KEY; echo
```

---

## 2. Registering a Local Workstation Endpoint

### Option A: Codex CLI Harness (`/v1/responses`, OpenAI-compatible)

If your inference server supports stateless `/v1/responses` (`wire_api = "responses"`), set `baseUrl` with `/v1`, configure `httpTimeoutMs` (`120000`–`180000` ms or up to `600000` ms) to tolerate slower prompt prefill under partial RAM offload, and link `fallbackProviderId` to an enabled cloud provider (e.g. OpenRouter or Copilot):

```bash
curl -fsS -X POST "https://agentmesh.example.com/api/providers" \
  -H "Authorization: Bearer ${AGENTMESH_API_KEY}" \
  -H "Content-Type: application/json" \
  -d @- <<JSON
{
  "id": "workstation-local-codex",
  "name": "Local Workstation LLM (Codex)",
  "kind": "custom",
  "harnessType": "codex",
  "baseUrl": "http://my-workstation:8080/v1",
  "modelId": "local-model",
  "httpTimeoutMs": 180000,
  "fallbackProviderId": "openrouter-sonnet",
  "maxConcurrentTurns": 1,
  "credentials": {
    "apiKey": "${LOCAL_LLM_API_KEY}"
  }
}
JSON
```

### Option B: Claude Code CLI Harness (Anthropic `/v1/messages`)

When using `harnessType: "claude"`, Anthropic-compatible endpoints expect `ANTHROPIC_BASE_URL` at the server root **without** `/v1`. AgentMesh automatically normalizes the pre-flight probe to `GET <root>/v1/models` and passes `API_TIMEOUT_MS=<httpTimeoutMs>` to Claude CLI:

```bash
curl -fsS -X POST "https://agentmesh.example.com/api/providers" \
  -H "Authorization: Bearer ${AGENTMESH_API_KEY}" \
  -H "Content-Type: application/json" \
  -d @- <<JSON
{
  "id": "workstation-local-claude",
  "name": "Local Workstation LLM (Claude)",
  "kind": "custom",
  "harnessType": "claude",
  "baseUrl": "http://my-workstation:8080",
  "modelId": "local-model",
  "httpTimeoutMs": 180000,
  "fallbackProviderId": "openrouter-sonnet",
  "maxConcurrentTurns": 1,
  "credentials": {
    "apiKey": "${LOCAL_LLM_API_KEY}"
  }
}
JSON
```

### Equivalent Routing Console UI Fields

In **Routing Console -> Providers -> Add Provider**:
- **Provider Type**: `Custom Endpoint`
- **CLI Harness**: `Codex` (use `/v1` in Base URL) or `Claude` (root URL without `/v1`)
- **Base URL**: `http://my-workstation:8080/v1` (or `http://my-workstation:8080` for Claude)
- **Model ID**: Your served model ID (e.g. `local-model`)
- **HTTP Request Timeout (ms)**: `180000` (valid range: `5000`–`600000`)
- **Fallback Provider**: Select your cloud fallback account (cycles are rejected with HTTP 400)
- **Max Concurrent Turns**: `1` (recommended for single-workstation GPU inference)
- **API Key**: Your endpoint bearer token (if required)

---

## 3. Pre-Flight Readiness & Failover Behavior

1. **Fast Pre-Flight Probe (`GET /v1/models`, ~3s timeout)**: Before spawning the CLI on any `custom` endpoint or provider with `fallbackProviderId` set, the runner issues `GET <normalizedBaseUrl>/v1/models` with `Authorization: Bearer <apiKey>` (when configured).
2. **Strict `2xx` Readiness**: Only HTTP `2xx` passes. Connection refused, timeouts (e.g. workstation asleep or GPU busy), `401`/`403`/`404`/`429`/`5xx` fail immediately (`errorCode: "preflight_unreachable"`) without waiting for the 180s `httpTimeoutMs`.
3. **Automatic Fallback Routing**:
   - Both **pinned** sessions (`routingOverride = "workstation-local-codex"`) and **tier-routed** sessions follow the provider's `fallbackProviderId` chain first (with cycle protection and `maxFailoverHops`), emitting a `turn_failover` log and `failover_notice` SSE event.
   - Tier-routed sessions then continue to remaining tier/cross-tier targets if needed.
   - If a local provider fails pre-flight with no `fallbackProviderId` configured, AgentMesh surfaces a clear structured `preflight_unreachable` error immediately.

---

## 4. Runner-Managed Strata Lifecycle & Binding Verification

When a connected runner (for example, a Windows workstation runner) has **Strata Terminal** installed, it automatically discovers `strata.cmd` / `strata` and available presets under `<strataRoot>/launch/` and reports live status in `runner_hello`, `runner_heartbeat`, and `strata_status` events.

### Capabilities & Behavior
- **Manual & On-Demand Control**: Start, stop, restart, and configure Strata from the unified **Fleet** view (Strata instances appear above Runners whenever at least one connected runner has Strata Terminal installed; runners without Strata are excluded from the Strata section), or start/stop directly from a matching Custom Provider card (`Routing Console -> Providers`).
- **One-Click Auto-Start Toggle & Idle Auto-Stop**:
  - **Auto-start on demand** defaults to `OFF` so you stay in control while actively using your workstation. When toggled `ON`, turns targeting a matching custom provider automatically start Strata (emitting a live `Starting Strata…` session notice), clear provider cooldown, and dispatch the turn. If Strata fails to start or is misconfigured, the turn seamlessly fails over to `fallbackProviderId`.
  - **Idle auto-stop** (`Off`, `5m`, `10m`, `15m`, `30m`, `60m`, `120m`) stops Strata centrally from the control plane once active turns across all runners reach `0` and the idle timeout elapses.
  - **Per-instance settings**: Each Strata card (via the **Settings** button) and the **Strata Monitor** detail view let you override the `preset`, default `model` (discovered from `<strataHome>/install/*.json` or custom), and default `contextTokens` (e.g. `64k`, `128k`, `256k`, `512k`). Overrides are applied via `strata launch --model ... --max-context ...` without mutating Strata's own preset files.
  - Preferences (`autoStartEnabled`, `idleStopMinutes`, `preset`, `model`, `contextTokens`) are persisted on the runner in `<stateRoot>/strata-control.json` (or `strata-control-<instanceId>.json` for extra fleet instances).
- **Read-Only Binding & Sanity Verification**:
  - Inspects `launch/<preset>.choices.json`, `launch/<preset>.json`, and `install/*.json` **read-only** (never mutating Strata's files).
  - Verifies OS listening sockets (`netstat` on Windows, `ss` on Linux) plus dual loopback and LAN `/health` and `/v1/models` probes.
  - Refuses to report healthy (`state: "misconfigured"`, `bindOk: false`) if Strata is bound to `127.0.0.1` only when LAN access is expected.
  - Surfaces warnings for context-window auto-tuner downgrades, low free RAM, and missing Windows Firewall inbound allow rules for the Strata port.
- **Detached Lifecycle**: Stopping, restarting, or self-updating the runner does **not** stop Strata; an already-loaded model and KV cache stay warm and are re-detected on reconnect.
- **Immediate Health Refresh**: Starting or stopping Strata resets matching provider cooldowns and broadcasts `forceProbe: true` to all connected runners (including pooled cluster runners) so routing recovers immediately.

### Optional Runner `.env` Overrides

All settings are optional; zero configuration is needed when Strata is installed in the standard location (`%LOCALAPPDATA%\Strata\terminal\current\bin\strata.cmd` on Windows or on `PATH`).

| Env Var | Default | Purpose |
| --- | --- | --- |
| `RUNNER_STRATA_BINARY` | Auto-detected | Explicit path to `strata.cmd` / `strata`. |
| `RUNNER_STRATA_HOME` | Auto-detected | Override Strata state directory containing `launch/` and `install/`. |
| `RUNNER_STRATA_PRESET` | Auto-selected (`qwen4-lan` / `*-lan`) | Default Strata preset name. |
| `RUNNER_STRATA_ACCESS` | `lan` | Expected access mode (`lan` or `local`). |
| `RUNNER_STRATA_PORT` | From preset (`8080`) | Expected listening TCP port (`1`–`65535`). |
| `RUNNER_STRATA_AUTO_START` | `false` | Initial `autoStartEnabled` seed when `strata-control.json` does not exist yet. |
| `RUNNER_STRATA_IDLE_STOP_MINUTES` | `0` (Off) | Initial idle auto-stop timeout (`0`–`1440` minutes). |
| `RUNNER_STRATA_START_TIMEOUT_MS` | `120000` | Timeout for `strata launch --no-tui --yes` (`15000`–`300000`). |
| `RUNNER_STRATA_MIN_FREE_RAM_MB` | `12288` | Free RAM warning threshold in MiB. |
| `RUNNER_STRATA_EXPECTED_CONTEXT` | From `.choices.json` | Expected context tokens for detecting auto-tuner downgrades. |
| `RUNNER_STRATA_PUBLIC_HOSTS` | Empty | Comma-separated extra hostnames/IPs (e.g. Tailscale MagicDNS) matched against provider `baseUrl`s. |
