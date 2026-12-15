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

## 4. AgentMesh-Managed PolyStrata Lifecycle & Runner Workloads

AgentMesh manages **`simplexai-labs/PolyStrata`** directly on GPU-capable workstation runners — no manual Strata Terminal pre-installation or `strata.cmd` / `launch/*.json` setup is required.

### Runner Workloads (`GPU` / `Projects` / `Both` / `Auto`)
- Runners auto-detect discrete NVIDIA (`nvidia-smi`) and AMD ROCm GPUs and report `gpus` + `gpuInference` in `runner_hello` / `runner_heartbeat`.
- In **Fleet -> Runners -> Local Runner Tokens**, you can select the runner's **Workload** when creating or editing a token:
  - **Auto**: Auto-detect GPUs for PolyStrata while accepting project agent turns.
  - **Projects only**: Executes coding agent turns only (`gpuInference: false`).
  - **GPU inference only**: Hosts PolyStrata local inference without accepting project agent turns (`agentExecution: false, gpuInference: true`).
  - **Both (GPU + Projects)**: Hosts PolyStrata local inference and executes project agent turns (`agentExecution: true, gpuInference: true`).

### Capabilities & Behavior
- **Zero-Preinstall Bootstrap & Updates**: GPU-eligible runners appear in **Fleet -> PolyStrata Local LLM** as **Not Installed** with a one-click **Install PolyStrata** action that clones `simplexai-labs/PolyStrata` into `<stateRoot>/polystrata` and creates a private `terminal/.venv` (auto-installing Python 3.12 on Windows if absent). Use **Update PolyStrata** to pull upstream updates and refresh engine binaries.
- **Remote Model Catalog, Install & Removal**: Browse PolyStrata's live model catalog (`GET /api/strata/:runnerId/:instanceId/catalog`), choose model family, quantization, context window, vision mode, and **Model Data Directory** (e.g. `E:\AI\LLM\PolyStrata-data` on Windows with live free-disk indicators), and monitor real-time `setup.py --output jsonl` download progress over SSE.
- **Multi-Model Hot-Switching & Native Unload**:
  - Switch loaded models live from the Fleet card, **PolyStrata Monitor**, or automatically when an AgentMesh session routes a turn to a `kind: "strata"` provider targeting another installed model on the same runner (`POST /api/models/load`).
  - **Unload** (`POST /unload`) frees GPU VRAM and pinned RAM immediately while keeping `server.py` warm for fast reload on the next turn. **Idle auto-unload** triggers `unload` automatically after inactivity.
- **Runner-Managed Overlay Configs**: Context window overrides (including automatic YaRN `--rope-scaling` above `262144` on Qwen families), bind host (`127.0.0.1` for `local`, `0.0.0.0` for `lan`), port, and `switch_on_request` are written into `<stateRoot>/polystrata-overlay-<instanceId>.json` and passed via `server.py --config`, never mutating PolyStrata's own `terminal/strata-<model>.json` files.
- **Detached Lifecycle**: `terminal/serve/server.py` runs detached with PID tracking in `<stateRoot>/polystrata-server-<instanceId>.json`, surviving runner restarts and self-updates.

### Optional Runner `.env` Overrides

| Env Var | Default | Purpose |
| --- | --- | --- |
| `RUNNER_WORKLOAD_MODE` | `auto` | Workload assignment (`auto`, `gpu`, `projects`, `both`). |
| `RUNNER_AGENT_EXECUTION` | From workload mode (`true` unless `gpu`) | Explicit override for whether the runner accepts project agent turns. |
| `RUNNER_GPU_INFERENCE` | Auto-detected from host GPUs | Explicit override for whether the runner hosts PolyStrata inference. |
| `RUNNER_POLYSTRATA_DIR` | `<stateRoot>/polystrata` | Checkout directory for managed PolyStrata. |
| `RUNNER_POLYSTRATA_REPO` | `https://github.com/simplexai-labs/PolyStrata.git` | Git repository URL for PolyStrata bootstrap/update. |
| `RUNNER_POLYSTRATA_REF` | `main` | Git branch, tag, or commit ref to track. |
| `RUNNER_STRATA_DATA_DIR` | `<stateRoot>/polystrata-data` | Default directory for downloaded model weights (`models/`, `packs/`). |
| `RUNNER_STRATA_ACCESS` | `local` | Expected access mode (`local` for WS proxy tunnel, or `lan`). |
| `RUNNER_STRATA_PORT` | `8080` | Listening TCP port (`1`–`65535`). |
| `RUNNER_STRATA_AUTO_START` | `false` | Initial `autoStartEnabled` seed when `strata-control.json` does not exist yet. |
| `RUNNER_STRATA_IDLE_STOP_MINUTES` | `0` (Off) | Initial idle auto-unload timeout (`0`–`1440` minutes). |
| `RUNNER_STRATA_START_TIMEOUT_MS` | `180000` | Timeout for `server.py` startup and model loading (`15000`–`600000`). |
| `RUNNER_STRATA_MIN_FREE_RAM_MB` | `12288` | Free RAM warning threshold in MiB. |
| `RUNNER_STRATA_EXPECTED_CONTEXT` | Model default | Expected context tokens for detecting context mismatches. |
| `RUNNER_STRATA_PUBLIC_HOSTS` | Empty | Comma-separated extra hostnames/IPs (e.g. Tailscale MagicDNS) matched against provider `baseUrl`s. |
