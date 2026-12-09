# External Local LLM Integration

AgentMesh treats workstation-hosted inference servers (such as llama.cpp, vLLM, LM Studio, Ollama, or other OpenAI/Anthropic-compatible local servers) strictly as **external HTTP providers** (`kind: "custom"`). AgentMesh does **not** install, launch, or manage the local inference server or GPU/VRAM state.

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
