# AgentMesh v3 — Operator Quickstart & Cutover Guide

AgentMesh v3 is a lean, TypeScript-native multi-harness AI coding workspace running as **3 pods** (`server`, `web`, and one always-warm `runner`) — with **zero Temporal**, **zero Redis**, and **zero per-persona pods**.

- **Control Plane (`server`)**: Node 22 + Fastify + Drizzle PostgreSQL + S3 attachments + Authentik OIDC + Smart Model Router (503/429 failover & scheduled work-hours windows) + Ship Loop + Web Push.
- **Chat PWA (`web`)**: React 19 + Vite + Tailwind served by unprivileged, read-only-rootfs `nginx` with SSE streaming (`proxy_buffering off`), WebSocket proxy, and Service Worker push notifications.
- **Warm Pooled Runner (`runner`)**: Always-warm single pod with a shared 30Gi Longhorn PVC, per-session git worktrees, all 4 coding CLIs (`agy`, `copilot`, `claude`, `codex`), optional Tailscale sidecar, DB-managed CLI companions, and strict read-only Homelab K8s diagnostics (`homelab-pods`, `homelab-logs`, `homelab-loki`).
- **Local Workstation Runners**: Connect a personal Windows machine via native executable with label-based routing (`RUNNER_LABELS`) and optional persistent direct checkouts (`useWorktrees=false`) for game engines like Godot — see [Running a Local Runner on Windows](docs/local-runner-windows.md).
- **External Local LLM Endpoints**: Register workstation-hosted OpenAI/Anthropic-compatible endpoints with per-provider HTTP timeouts, fast `GET /v1/models` pre-flight readiness probes, and `fallbackProviderId` failover — see [External Local LLM Integration](docs/local-llm.md).

---

## 1. Local Development

Requires **Node.js 22+**.

```bash
npm install

# Run checks & tests
npm run typecheck
npm run build
npm test

# Start all 3 services in separate terminals (server runs in-memory if DATABASE_URL is unset)
npm run dev:server   # http://127.0.0.1:5000 (or PORT env)
npm run dev:runner   # connects to ws://127.0.0.1:5000/ws/runner
npm run dev:web      # http://127.0.0.1:5173
```

---

## 2. Homelab Prerequisites (Side-by-Side with v2)

### 2.1 Create the `agentmesh` Database in `cnpg-services`

Keep v3 completely isolated from v2's database so both versions run side-by-side safely:

```bash
# Find the primary pod in cnpg-services
PRIMARY_POD=$(kubectl -n databases get pod -l cnpg.io/cluster=cnpg-services,role=primary -o jsonpath='{.items[0].metadata.name}')

# Create role (if needed) and database agentmesh
kubectl -n databases exec -i "$PRIMARY_POD" -- psql -U postgres <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agentmesh') THEN
    CREATE ROLE agentmesh LOGIN PASSWORD 'REPLACE_WITH_STRONG_PASSWORD';
  END IF;
END
$$;
CREATE DATABASE agentmesh OWNER agentmesh;
SQL
```

> Migrations (`v3/apps/server/drizzle/*.sql`) run automatically at server startup under a PostgreSQL advisory lock.

### 2.2 Create SeaweedFS Bucket & Authentik OIDC Application

1. **SeaweedFS**: Create bucket `agent-mesh-artifacts` (e.g. via `aws --endpoint-url http://seaweedfs:8333 s3 mb s3://agent-mesh-artifacts`).
2. **Authentik**: Create an OAuth2/OIDC Provider + Application for AgentMesh v3:
   - Client type: **Public (PKCE)**
   - Client ID: `agentmesh-web`
   - Redirect URIs:
     - `https://agents.local.chriskingdon.com/auth/callback`
     - `https://agents.local.chriskingdon.com/`
     - *(add `https://agents.local.chriskingdon.com/...` before cutover)*
   - Scopes: `openid profile email offline_access`

### 2.3 Create the `agent-mesh-secrets` Secret

```bash
kubectl create namespace agent-mesh --dry-run=client -o yaml | kubectl apply -f -

# Copy template, fill in real values (never commit!), and apply
cp deploy/helm/agent-mesh/secrets.example.yaml secrets.v3.local.yaml
# Generate keys:
#   openssl rand -hex 32                    # MASTER_ENCRYPTION_KEY & RUNNER_SHARED_SECRET
#   npx web-push generate-vapid-keys        # VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY
kubectl apply -n agent-mesh -f secrets.v3.local.yaml
rm -f secrets.v3.local.yaml
```

---

## 3. Deploy Side-by-Side with Helm

Deploy into the dedicated `agent-mesh` namespace on `agents.local.chriskingdon.com`:

```bash
helm upgrade --install agent-mesh deploy/helm/agent-mesh \
  --namespace agent-mesh \
  --create-namespace \
  --set ingress.host="agents.local.chriskingdon.com" \
  --set server.config.oidc.issuer="https://auth.local.chriskingdon.com/application/o/agent-mesh/" \
  --set server.config.oidc.clientId="agentmesh-web" \
  --set server.config.s3.endpoint="http://seaweedfs.storage.svc.cluster.local:8333"
```

### Optional: Enabling Tailscale Sidecar

If you want the runner pod to join your tailnet (for example to reach homelab/Spence GPU endpoints or Tailscale-hosted CLI companions), first ensure `TS_AUTHKEY` is present in the `agent-mesh-secrets` Kubernetes Secret before enabling `runner.tailscale.enabled=true` (otherwise the Tailscale sidecar will fail with `CreateContainerConfigError`). Tailscale runtime state is persisted on the runner PVC under `.state/tailscale` (`TS_KUBE_SECRET=""`), so no extra Kubernetes Secret RBAC is required:

```bash
helm upgrade --install agent-mesh deploy/helm/agent-mesh \
  --namespace agent-mesh \
  --reuse-values \
  --set runner.tailscale.enabled=true
```

#### DB-Managed CLI Companions (e.g. `aip codex` / `aip claude` over Tailscale)

You can configure any number of custom wrapper CLIs directly in the Web UI without Helm upgrades or pod restarts (controlled by `runner.allowDbCompanions: true`, the default):

1. Open **Routing Console → CLI Authentication** and click **Add Companion**.
2. Fill in the companion's **Name**, **Binary** (e.g. `aip`), optional **Install / Update Shell Command**, **Login Command** (e.g. `aip login`), **Auth Check Command** (e.g. `aip status`), optional **Quota Command / Quota Regex** (auto-parses JSON and text like `tokens used today: 0 of 100000000`), and **State Dotdirs** (e.g. `.aip`).
3. Click **Install** (or let the runner auto-install when missing) and **Sign in** to authenticate interactively in the browser. Auth state and `~/.local/bin` persist under `/workspaces/.state/`.
4. Add or edit a Provider Account and select the **CLI Companion** (with optional per-provider **CLI Wrapper Override** or **Quota Command / Regex** overrides). Turns automatically run as `<binary> codex ...` / `<binary> claude ...` and live companion quota appears in the provider's **Remaining Quota** bar.

> **Security**: Set `runner.allowDbCompanions=false` to disable DB-managed companions on a runner, or set `runner.allowedWrapperBinaries` to restrict permitted binaries explicitly.

Or install directly from the published GHCR OCI chart after tagging a `v3.*` release:

```bash
helm upgrade --install agent-mesh oci://ghcr.io/ckchessmaster/charts/agent-mesh \
  --version 3.0.0 \
  --namespace agent-mesh \
  --create-namespace \
  -f my-v3-values.yaml
```

Verify pods, readiness, and runner WebSocket registration:

```bash
kubectl -n agent-mesh get pods
curl -fsS https://agents.local.chriskingdon.com/readyz
curl -fsS -H "Authorization: Bearer $STATIC_API_KEY" https://agents.local.chriskingdon.com/api/runners
```

---

## 4. Authenticate CLI Harnesses in the Warm Runner

Interactive CLI login (`agy`, `copilot`, `claude`, `codex`) and live model discovery are available directly in the web UI under **Providers, Routing & Quotas**.

You can also authenticate manually via `kubectl exec`. Auth state persists on the runner's 30Gi Longhorn PVC under `/workspaces/.state/` (`.gemini`, `.copilot`, `.claude`, `.codex`, `.aip`) and syncs automatically every 60 seconds:

```bash
kubectl -n agent-mesh exec -it deploy/agent-mesh-runner -c runner -- bash

# Inside the runner pod:
copilot login      # Uses isolated device-code OAuth; never reads GH_TOKEN / ghp_* PATs
claude auth login
codex login
agy login          # Or seed ANTIGRAVITY_OAUTH_TOKEN in agent-mesh-secrets
```

---

## 5. Seed Provider Accounts

Set your API base URL and bootstrap `STATIC_API_KEY`:

```bash
export API="https://agents.local.chriskingdon.com"
export AUTH="Authorization: Bearer ${STATIC_API_KEY}"
```

### 5.1 Antigravity (`agy` — Google AI Pro)

```bash
curl -fsS -X POST "$API/api/providers" -H "$AUTH" -H "Content-Type: application/json" -d '{
  "id": "antigravity",
  "name": "Google AI Pro (Antigravity)",
  "harnessType": "agy",
  "modelId": "claude-opus-4-6-thinking",
  "scheduleJson": [],
  "quotaConfigJson": { "cooldownSecondsOn503": 60 },
  "enabled": true
}'
```

### 5.2 GitHub Copilot (`copilot` — Mon–Fri 08:00–17:00 `America/New_York`)

```bash
curl -fsS -X POST "$API/api/providers" -H "$AUTH" -H "Content-Type: application/json" -d '{
  "id": "copilot",
  "name": "GitHub Copilot (Work Hours)",
  "harnessType": "copilot",
  "modelId": "claude-sonnet-4.6",
  "scheduleJson": [
    {
      "daysOfWeek": [1, 2, 3, 4, 5],
      "startHour": 8,
      "startMinute": 0,
      "endHour": 17,
      "endMinute": 0,
      "timezone": "America/New_York"
    }
  ],
  "quotaConfigJson": { "dailyTurnSoftCap": 120 },
  "enabled": true
}'
```

### 5.3 Spence Qwen (Local / Tailscale GPU via `aip` companion)

```bash
curl -fsS -X POST "$API/api/providers" -H "$AUTH" -H "Content-Type: application/json" -d '{
  "id": "spence-qwen",
  "name": "Spence Qwen 3 (Local GPU)",
  "harnessType": "claude",
  "baseUrl": "http://127.0.0.1:11434",
  "modelId": "qwen3-coder:30b",
  "credentials": { "apiKey": "ollama-local" },
  "scheduleJson": [],
  "quotaConfigJson": { "cooldownSecondsOn503": 30 },
  "enabled": true
}'
```

### 5.4 OpenRouter (Budget / Spillover Fallback with Balance Polling)

```bash
curl -fsS -X POST "$API/api/providers" -H "$AUTH" -H "Content-Type: application/json" -d '{
  "id": "openrouter",
  "name": "OpenRouter Fallback",
  "harnessType": "claude",
  "baseUrl": "https://openrouter.ai/api/v1",
  "modelId": "anthropic/claude-sonnet-4",
  "credentials": { "apiKey": "sk-or-v1-REPLACE_ME" },
  "scheduleJson": [],
  "quotaConfigJson": { "openRouterKeyCheck": true, "cooldownSecondsOn429": 300 },
  "enabled": true
}'
```

Verify effective eligibility, schedule windows, and balances:

```bash
curl -fsS -H "$AUTH" "$API/api/providers/status?refreshBalance=true" | jq '.providers[] | {id: .provider.id, eligible, health: .effectiveHealthState, schedule: .schedule.reason}'
```

---

## 6. Validate 503 Failover, Homelab RBAC & Ship Loop

1. **503 Failover Verification**:
   - Inspect `/api/providers/status` and simulate a transient upstream error (e.g., temporarily set a provider's `healthState` to `cooldown` via `PATCH /api/providers/antigravity` or trigger a real 503).
   - Send a chat turn in the PWA and confirm the router automatically advances to the next eligible provider in the tier, records a handoff brief if the harness changes, and logs the failover in `/api/usage/rollup`.
2. **Homelab Read-Only RBAC Verification**:
   ```bash
   kubectl -n agent-mesh exec deploy/agent-mesh-runner -c runner -- homelab-pods agent-mesh
   # Confirm secrets access is DENIED by Kubernetes RBAC:
   kubectl -n agent-mesh exec deploy/agent-mesh-runner -c runner -- kubectl auth can-i get secrets -n agent-mesh
   # Expected output: no
   ```
3. **Ship Loop Verification**:
   - Register a test repo in Settings, open a session, make a small branch change, and type `/ship` (or click **Ship**) in chat.
   - Verify the runner pushes the branch, opens the PR, polls GitHub Actions checks, and merges/releases according to the repository's `shipPolicy`.

---

## 7. Cutover from v2 to v3

Once side-by-side validation on `agents.local.chriskingdon.com` passes:

1. Add `https://agents.local.chriskingdon.com/auth/callback` and `https://agents.local.chriskingdon.com/` to the Authentik OIDC application.
2. Disable v2's Ingress (or scale v2 down):
   ```bash
   helm -n agent-mesh upgrade agent-mesh deploy/helm/agent-mesh --reuse-values --set ingress.enabled=false
   ```
3. Flip v3's Ingress host with one flag:
   ```bash
   helm -n agent-mesh upgrade agent-mesh deploy/helm/agent-mesh \
     --reuse-values \
     --set ingress.host="agents.local.chriskingdon.com" \
     --set ingress.tlsSecretName="agent-mesh-prod-tls"
   ```
4. Verify TLS certificate issuance (`kubectl -n agent-mesh get certificate`) and test login + live streaming + Web Push at `https://agents.local.chriskingdon.com`.
5. Keep v2's database backup for a soak period, then uninstall the legacy `agent-mesh` release and Temporal when comfortable.

---

## 8. Ephemeral Test Postgres DBs (CloudNativePG)

AgentMesh can optionally provision isolated, per-session logical PostgreSQL databases (`agentmesh_test_<id>`) with scoped non-admin roles on a dedicated **non-prod** CloudNativePG (`CNPG`) cluster reachable from both in-cluster runners (`role: pooled`) and home-LAN runners (`role: local`).

> **Prerequisite:** Enabling `ephemeralDb.enabled: true` in `deploy/helm/agent-mesh/values.yaml` requires the **CloudNativePG operator** (`postgresql.cnpg.io/v1` CRDs) to be installed in the cluster. It defaults to `false` so standard installs work without CNPG.

### Safety & Network Setup
- **Zero-copy bundled CNPG setup:** With `ephemeralDb.enabled: true` (and empty `ephemeralDb.secretName`), the Helm chart automatically:
  - Derives `EPHEMERAL_PG_IN_CLUSTER_HOST` (`<clusterName>-rw.<ns>.svc.cluster.local`) and `EPHEMERAL_PG_ALLOWED_HOSTS` (both FQDN and CNPG short `<clusterName>-rw.<ns>` forms).
  - Wires `EPHEMERAL_PG_CNPG_ADMIN_URL` from CNPG's `<clusterName>-app` Secret (`key: uri`, `optional: true`; no Secret RBAC). Explicit `EPHEMERAL_PG_ADMIN_URL` in `agent-mesh-secrets` always takes precedence. On first install, if the server pod boots before CNPG creates `<clusterName>-app`, run `kubectl -n <ns> rollout restart deploy/<server>` once ready.
  - Discovers `<clusterName>-lan`'s assigned LoadBalancer IP/hostname at runtime when `ephemeralDb.lan.enabled: true` (using a `resourceNames`-scoped read-only `services` `Role`), unless you set `server.config.ephemeralDb.lanHost` or an `external-dns.alpha.kubernetes.io/hostname` annotation on `ephemeralDb.lan.annotations`.
- **Never** point `EPHEMERAL_PG_ADMIN_URL` at AgentMesh's own control-plane `DATABASE_URL` or any production database. External Postgres setups (`ephemeralDb.enabled: false`) still require explicit `EPHEMERAL_PG_ALLOWED_HOSTS` (fail-closed), and any host matching `DATABASE_URL` (short or FQDN K8s DNS form) is rejected.
- **Home-LAN exposure (no OPNsense changes needed when LAN already routes to cluster):** Set `ephemeralDb.lan.enabled: true` to expose a MetalLB `LoadBalancer` Service on port `5432` (optionally set `loadBalancerIP` and `loadBalancerSourceRanges`). While a LoadBalancer IP is pending, LAN provisioning fails closed with `503` without affecting in-cluster pooled runners. **Never** expose port `5432` via public Ingress, Cloudflare Tunnel, or WAN port-forwarding.
- **TLS:** Generated connection strings default to `sslmode=require` (configurable via `server.config.ephemeralDb.inClusterSslmode` / `lanSslmode`).
- **Auto-provisioning & Tools:** Enable **Enable Ephemeral Test Postgres DB** in Project Settings to lazily auto-provision a DB on non-plan turns and inject `TEST_DATABASE_URL` (plus `TEST_POSTGRES_CONNECTION_STRING`). External MCP clients with `ephemeral_db:read` / `ephemeral_db:write` scopes can call `ephemeral_db_create`, `ephemeral_db_extend`, `ephemeral_db_drop`, `ephemeral_db_list`, and `ephemeral_db_status`.
- **Lifecycle Cleanup:** Session-bound DBs use a sliding idle TTL (default 24h) and are automatically dropped when a session transitions to `completed` (PR merge in `auto_merge` / release finish in `merge_and_release`), is archived, or is deleted.
