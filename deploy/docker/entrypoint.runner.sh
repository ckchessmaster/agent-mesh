#!/usr/bin/env bash
set -euo pipefail

export PATH="/root/.local/bin:/usr/local/bin:${PATH}"
export REMOTE_CONTAINERS="${REMOTE_CONTAINERS:-true}"

# Allow direct shell execution when invoked with bash or sh (e.g. debugging)
if [[ "${1:-}" = "bash" || "${1:-}" = "sh" || "${1:-}" = "/bin/bash" || "${1:-}" = "/bin/sh" ]]; then
    exec "$@"
fi

WORKSPACES_ROOT="${WORKSPACES_ROOT:-/workspaces}"
STATE_ROOT="${STATE_ROOT:-${WORKSPACES_ROOT}/.state}"
export WORKSPACES_ROOT STATE_ROOT

mkdir -p "$WORKSPACES_ROOT" "$STATE_ROOT"
cd "$WORKSPACES_ROOT"
git config --global --add safe.directory '*' 2>/dev/null || true

STATE_DIRS=(.gemini .copilot .claude .codex .aip .config)

# 1. Prepare persistent state directories under $STATE_ROOT with restricted permissions
chmod 700 "$STATE_ROOT" 2>/dev/null || true
for d in "${STATE_DIRS[@]}"; do
    mkdir -p "${STATE_ROOT}/${d}"
    chmod 700 "${STATE_ROOT}/${d}" 2>/dev/null || true
done
mkdir -p "${STATE_ROOT}/.local/bin"
chmod 700 "${STATE_ROOT}/.local" 2>/dev/null || true

# 2. Ensure /root/<dir> are real directories (never stale symlinks) and restore persistent state
mkdir -p /root/.agentmesh /root/.local/bin
chmod 700 /root/.agentmesh 2>/dev/null || true

for d in "${STATE_DIRS[@]}"; do
    if [[ -L "/root/${d}" ]]; then
        rm -f "/root/${d}"
    fi
    mkdir -p "/root/${d}"
    chmod 700 "/root/${d}" 2>/dev/null || true
    if [[ -d "${STATE_ROOT}/${d}" ]]; then
        cp -a "${STATE_ROOT}/${d}/." "/root/${d}/" 2>/dev/null || true
    fi
done

# 2b. Symlink CLI conversation/session directories directly onto $STATE_ROOT so
# active conversation writes hit the persistent PVC immediately (not every 60s).
link_persistent_subdir() {
    local src_dir="$1"
    local dst_dir="$2"
    mkdir -p "$(dirname "$src_dir")" "$dst_dir"
    chmod 700 "$dst_dir" 2>/dev/null || true
    if [[ -L "$src_dir" ]]; then
        local current_target
        current_target="$(readlink "$src_dir" 2>/dev/null || true)"
        if [[ "$current_target" = "$dst_dir" ]]; then
            return 0
        fi
        rm -f "$src_dir"
    elif [[ -d "$src_dir" ]]; then
        cp -au "${src_dir}/." "${dst_dir}/" 2>/dev/null || true
        rm -rf "$src_dir"
    elif [[ -e "$src_dir" ]]; then
        rm -f "$src_dir"
    fi
    ln -s "$dst_dir" "$src_dir"
}

link_persistent_subdir /root/.gemini/antigravity-cli/conversations "${STATE_ROOT}/.gemini/antigravity-cli/conversations"
link_persistent_subdir /root/.gemini/antigravity-cli/brain "${STATE_ROOT}/.gemini/antigravity-cli/brain"
link_persistent_subdir /root/.gemini/antigravity-cli/implicit "${STATE_ROOT}/.gemini/antigravity-cli/implicit"
link_persistent_subdir /root/.gemini/antigravity-cli/annotations "${STATE_ROOT}/.gemini/antigravity-cli/annotations"
link_persistent_subdir /root/.claude/projects "${STATE_ROOT}/.claude/projects"
link_persistent_subdir /root/.codex/sessions "${STATE_ROOT}/.codex/sessions"
link_persistent_subdir /root/.copilot/session-state "${STATE_ROOT}/.copilot/session-state"

if [[ -d "${STATE_ROOT}/.local/bin" ]]; then
    cp -a "${STATE_ROOT}/.local/bin/." /root/.local/bin/ 2>/dev/null || true
    chmod 755 /root/.local/bin/* 2>/dev/null || true
fi

# 3. Seed Google AI Pro (agy) OAuth token if mounted or provided via environment
if [[ -f /etc/agentmesh-creds/antigravity-oauth-token && ! -s /root/.gemini/antigravity-cli/antigravity-oauth-token ]]; then
    mkdir -p /root/.gemini/antigravity-cli
    cp /etc/agentmesh-creds/antigravity-oauth-token /root/.gemini/antigravity-cli/antigravity-oauth-token
    chmod 600 /root/.gemini/antigravity-cli/antigravity-oauth-token
elif [[ -n "${ANTIGRAVITY_OAUTH_TOKEN:-}" && ! -s /root/.gemini/antigravity-cli/antigravity-oauth-token ]]; then
    mkdir -p /root/.gemini/antigravity-cli
    printf '%s\n' "$ANTIGRAVITY_OAUTH_TOKEN" > /root/.gemini/antigravity-cli/antigravity-oauth-token
    chmod 600 /root/.gemini/antigravity-cli/antigravity-oauth-token
fi

# 4. Configure GitHub PAT for git & gh CLI (strictly separate from Copilot OAuth!)
RUNNER_GH_TOKEN="${AGENTMESH_GITHUB_TOKEN:-${GH_TOKEN:-${GITHUB_TOKEN:-}}}"
if [[ -n "$RUNNER_GH_TOKEN" ]]; then
    export AGENTMESH_GITHUB_TOKEN="$RUNNER_GH_TOKEN"
    mkdir -p /root/.agentmesh /root/.config/gh
    printf '%s\n' "$RUNNER_GH_TOKEN" > /root/.agentmesh/github-pat
    chmod 600 /root/.agentmesh/github-pat
    cat <<EOF > /root/.config/gh/hosts.yml
github.com:
    users:
        git:
            oauth_token: ${RUNNER_GH_TOKEN}
    oauth_token: ${RUNNER_GH_TOKEN}
    user: git
    git_protocol: https
EOF
    chmod 600 /root/.config/gh/hosts.yml
    env -u GITHUB_TOKEN -u GH_TOKEN gh auth setup-git 2>/dev/null || gh auth setup-git 2>/dev/null || true
fi

# 5. Enforce strict GitHub PAT vs Copilot OAuth separation.
# Never allow classic ghp_* PATs or a mirrored GH_TOKEN/GITHUB_TOKEN in COPILOT_GITHUB_TOKEN.
if [[ "${COPILOT_GITHUB_TOKEN:-}" == ghp_* || "${COPILOT_GITHUB_TOKEN:-}" == GHP_* ]]; then
    unset COPILOT_GITHUB_TOKEN
elif [[ -z "${COPILOT_OAUTH_TOKEN:-}" && -n "$RUNNER_GH_TOKEN" && "${COPILOT_GITHUB_TOKEN:-}" = "$RUNNER_GH_TOKEN" ]]; then
    unset COPILOT_GITHUB_TOKEN
fi

# Ensure storeTokenPlaintext: true in ~/.copilot/settings.json (headless container has no OS keyring).
# Deliberately never rewrites ~/.copilot/config.json (owned by Copilot CLI native OAuth login).
for cp_settings in /root/.copilot/settings.json "${STATE_ROOT}/.copilot/settings.json"; do
    mkdir -p "$(dirname "$cp_settings")"
    if [[ -s "$cp_settings" ]] && command -v jq >/dev/null 2>&1; then
        tmp_set="${cp_settings}.tmp.$$"
        if sed '/^[[:space:]]*\/\//d' "$cp_settings" | jq '.storeTokenPlaintext = true' > "$tmp_set" 2>/dev/null; then
            mv "$tmp_set" "$cp_settings"
        else
            rm -f "$tmp_set"
            printf '{"storeTokenPlaintext":true}\n' > "$cp_settings"
        fi
    else
        printf '{"storeTokenPlaintext":true}\n' > "$cp_settings"
    fi
    chmod 600 "$cp_settings" 2>/dev/null || true
done

if [[ -n "${GIT_AUTHOR_NAME:-}" ]]; then
    git config --global user.name "$GIT_AUTHOR_NAME" 2>/dev/null || true
fi
if [[ -n "${GIT_AUTHOR_EMAIL:-}" ]]; then
    git config --global user.email "$GIT_AUTHOR_EMAIL" 2>/dev/null || true
fi

# 6. Helper to sync /root CLI auth state back to persistent $STATE_ROOT
sync_dir_non_symlink() {
    local src_root="$1"
    local dst_root="$2"
    [[ -d "$src_root" ]] || return 0
    mkdir -p "$dst_root"
    (
        shopt -s dotglob nullglob
        for item in "$src_root"/*; do
            [[ -L "$item" ]] && continue
            cp -au "$item" "$dst_root/" 2>/dev/null || true
        done
    )
    chmod 700 "$dst_root" 2>/dev/null || true
}

sync_runner_state() {
    for d in .config .aip .claude .copilot .codex; do
        sync_dir_non_symlink "/root/${d}" "${STATE_ROOT}/${d}"
    done

    if [[ -d /root/.gemini ]]; then
        mkdir -p "${STATE_ROOT}/.gemini"
        (
            shopt -s dotglob nullglob
            for gitem in /root/.gemini/*; do
                [[ -L "$gitem" ]] && continue
                gname="$(basename "$gitem")"
                if [[ "$gname" = "antigravity-cli" && -d "$gitem" ]]; then
                    mkdir -p "${STATE_ROOT}/.gemini/antigravity-cli"
                    for aitem in "$gitem"/*; do
                        [[ -L "$aitem" ]] && continue
                        aname="$(basename "$aitem")"
                        case "$aname" in
                            log|crashes|cache) continue ;;
                        esac
                        cp -au "$aitem" "${STATE_ROOT}/.gemini/antigravity-cli/" 2>/dev/null || true
                    done
                else
                    cp -au "$gitem" "${STATE_ROOT}/.gemini/" 2>/dev/null || true
                fi
            done
        )
        chmod 700 "${STATE_ROOT}/.gemini" 2>/dev/null || true
    fi

    if [[ -d /root/.local/bin ]]; then
        mkdir -p "${STATE_ROOT}/.local/bin"
        cp -au /root/.local/bin/. "${STATE_ROOT}/.local/bin/" 2>/dev/null || true
        chmod 700 "${STATE_ROOT}/.local" 2>/dev/null || true
    fi

    chmod 700 "$STATE_ROOT" 2>/dev/null || true
}

# 7. Tailscale connectivity sidecar readiness & MagicDNS helper
ensure_tailscale_dns() {
    if [[ "${SIDECAR_ENABLED:-false}" = "true" ]] && \
       ( [[ -d /sys/class/net/tailscale0 ]] || grep -q "tailscale0:" /proc/net/dev 2>/dev/null || (command -v ip >/dev/null 2>&1 && ip addr show tailscale0 >/dev/null 2>&1) ); then
        if ! grep -q "100.100.100.100" /etc/resolv.conf 2>/dev/null; then
            local current_resolv
            current_resolv="$(cat /etc/resolv.conf 2>/dev/null || true)"
            {
                echo "nameserver 100.100.100.100"
                echo "$current_resolv"
            } > /etc/resolv.conf 2>/dev/null || true
            echo "[entrypoint] Configured Tailscale MagicDNS (100.100.100.100) in /etc/resolv.conf"
        fi
    fi
}

if [[ "${SIDECAR_ENABLED:-false}" = "true" ]]; then
    echo "[entrypoint] Tailscale sidecar enabled; waiting for network readiness..."
    ts_ready=0
    for _ in $(seq 1 30); do
        if [[ "${SIDECAR_USERSPACE:-false}" = "true" ]] || \
           [[ -d /sys/class/net/tailscale0 ]] || \
           grep -q "tailscale0:" /proc/net/dev 2>/dev/null || \
           (command -v ip >/dev/null 2>&1 && ip addr show tailscale0 >/dev/null 2>&1); then
            echo "[entrypoint] Tailscale network ready."
            ts_ready=1
            break
        fi
        sleep 1
    done
    if [[ "$ts_ready" -ne 1 ]]; then
        echo "[entrypoint] Warning: tailscale0 not detected within 30s; continuing..."
    fi
    ensure_tailscale_dns
fi

# 8. Configure interactive ~/.bashrc for safe `kubectl exec` logins (e.g. `copilot login`)
touch /root/.bashrc
sed -i '/^export COPILOT_GITHUB_TOKEN=/d;/^export AGENTMESH_GITHUB_TOKEN=/d;/^export GH_TOKEN=/d;/^export GITHUB_TOKEN=/d' /root/.bashrc 2>/dev/null || true

if ! grep -q '/root/.local/bin' /root/.bashrc 2>/dev/null; then
    echo 'export PATH="/root/.local/bin:/usr/local/bin:$PATH"' >> /root/.bashrc
fi
if ! grep -q 'REMOTE_CONTAINERS' /root/.bashrc 2>/dev/null; then
    echo 'export REMOTE_CONTAINERS="true"' >> /root/.bashrc
fi
if [[ -n "${COPILOT_GITHUB_TOKEN:-}" ]]; then
    echo "export COPILOT_GITHUB_TOKEN=\"${COPILOT_GITHUB_TOKEN}\"" >> /root/.bashrc
fi
if [[ -n "${AGENTMESH_GITHUB_TOKEN:-}" ]]; then
    echo "export AGENTMESH_GITHUB_TOKEN=\"${AGENTMESH_GITHUB_TOKEN}\"" >> /root/.bashrc
fi
if ! grep -q '# agentmesh-v3-copilot-wrapper' /root/.bashrc 2>/dev/null; then
    cat <<'EOF' >> /root/.bashrc
# agentmesh-v3-copilot-wrapper
copilot() {
    if [ "${1:-}" = "login" ]; then
        local _iso_gh="${STATE_ROOT:-/workspaces/.state}/.copilot-gh-iso-$$"
        mkdir -p "$_iso_gh"
        command env -u GITHUB_TOKEN -u GH_TOKEN -u COPILOT_GITHUB_TOKEN -u COPILOT_OAUTH_TOKEN GH_CONFIG_DIR="$_iso_gh" copilot login --device-code "${@:2}"
        local _rc=$?
        rm -rf "$_iso_gh" 2>/dev/null || true
        return $_rc
    elif [[ "${COPILOT_GITHUB_TOKEN:-}" == ghp_* ]] || [[ "${COPILOT_GITHUB_TOKEN:-}" == GHP_* ]] || { [ -n "${AGENTMESH_GITHUB_TOKEN:-}" ] && [ "${COPILOT_GITHUB_TOKEN:-}" = "${AGENTMESH_GITHUB_TOKEN}" ]; }; then
        command env -u GITHUB_TOKEN -u GH_TOKEN -u COPILOT_GITHUB_TOKEN copilot "$@"
    else
        command env -u GITHUB_TOKEN -u GH_TOKEN copilot "$@"
    fi
}
EOF
fi

# 9. Run optional COMPANION_SETUP (e.g. install `aip` CLI) and supervise COMPANION_COMMAND (e.g. `aip proxy 11434`)
if [[ -n "${COMPANION_SETUP:-}" ]]; then
    echo "[entrypoint] Running COMPANION_SETUP..."
    setup_ok=0
    for attempt in $(seq 1 15); do
        ensure_tailscale_dns
        if ( set -o pipefail; eval "$COMPANION_SETUP" ); then
            setup_ok=1
            hash -r 2>/dev/null || true
            echo "[entrypoint] COMPANION_SETUP succeeded."
            break
        fi
        echo "[entrypoint] COMPANION_SETUP attempt ${attempt}/15 failed; retrying in 2s..."
        sleep 2
    done
    if [[ "$setup_ok" -ne 1 ]]; then
        echo "[entrypoint] Warning: COMPANION_SETUP failed after 15 attempts; continuing..."
    fi
fi

# Persist initial normalized state before launching background workers
sync_runner_state

# Background periodic state sync so interactive logins survive pod restarts
(
    while true; do
        sleep 60
        sync_runner_state 2>/dev/null || true
    done
) &

# Optional companion daemon supervisor (e.g. `aip proxy 11434`)
if [[ -n "${COMPANION_COMMAND:-}" ]]; then
    echo "[entrypoint] Starting companion supervisor: ${COMPANION_COMMAND}"
    (
        companion_bin="$(echo "$COMPANION_COMMAND" | awk '{print $1}')"
        missing_backoff=5
        missing_logged=0
        if [[ -n "${COMPANION_SETUP:-}" ]]; then
            companion_setup_state="COMPANION_SETUP is configured"
        else
            companion_setup_state="COMPANION_SETUP is not configured"
        fi
        while true; do
            if [[ -n "$companion_bin" ]] && ! command -v "$companion_bin" >/dev/null 2>&1; then
                ensure_tailscale_dns
                if [[ -n "${COMPANION_SETUP:-}" ]]; then
                    eval "$COMPANION_SETUP" >/dev/null 2>&1 || true
                    hash -r 2>/dev/null || true
                    sync_runner_state 2>/dev/null || true
                fi
                if ! command -v "$companion_bin" >/dev/null 2>&1; then
                    if [[ "$missing_logged" -eq 0 ]]; then
                        echo "[entrypoint] Companion binary '${companion_bin}' not found on PATH (${companion_setup_state}); retrying in ${missing_backoff}s..."
                        missing_logged=1
                    elif [[ "$missing_backoff" -ge 60 && "$missing_logged" -eq 1 ]]; then
                        echo "[entrypoint] Companion binary '${companion_bin}' still not found on PATH (${companion_setup_state}); continuing to retry every ${missing_backoff}s (suppressing further logs)..."
                        missing_logged=2
                    fi
                    sleep "$missing_backoff"
                    missing_backoff=$(( missing_backoff * 2 ))
                    if [[ "$missing_backoff" -gt 60 ]]; then
                        missing_backoff=60
                    fi
                    continue
                fi
            fi
            missing_backoff=5
            missing_logged=0
            eval "$COMPANION_COMMAND" || true
            sleep 2
        done
    ) &
fi

# Optional companion port readiness check
if [[ -n "${COMPANION_PORT:-}" ]]; then
    echo "[entrypoint] Waiting for companion daemon on port ${COMPANION_PORT}..."
    port_ready=0
    for _ in $(seq 1 15); do
        if timeout 1 bash -c "</dev/tcp/127.0.0.1/${COMPANION_PORT}" >/dev/null 2>&1 || \
           curl -s "http://127.0.0.1:${COMPANION_PORT}/" >/dev/null 2>&1; then
            echo "[entrypoint] Companion daemon ready on port ${COMPANION_PORT}."
            port_ready=1
            break
        fi
        sleep 1
    done
    if [[ "$port_ready" -ne 1 ]]; then
        echo "[entrypoint] Warning: companion port ${COMPANION_PORT} not ready within 15s; continuing..."
    fi
fi

echo "=========================================================="
echo " AgentMesh v3 Pooled Runner"
echo " Runner ID:  ${RUNNER_ID:-$(hostname)}"
echo " Server WS:  ${SERVER_WS_URL:-<default>}"
echo " Workspaces: ${WORKSPACES_ROOT}"
echo " State Root: ${STATE_ROOT}"
echo " Homelab:    ${HOMELAB_CONTEXT_ENABLED:-false} (${HOMELAB_ALLOWED_NAMESPACES:-none})"
echo "=========================================================="

exec node /app/apps/runner/dist/index.js "$@"
