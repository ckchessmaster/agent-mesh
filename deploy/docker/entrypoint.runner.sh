#!/usr/bin/env bash
set -euo pipefail

# The runner image runs as the unprivileged `node` user (10001:10001) with
# HOME=/home/node backed by a writable emptyDir in Kubernetes. Never hardcode
# /root here: the same script also runs as UID 0 in the Tailscale split-DNS
# mode, where HOME stays /home/node but every path must resolve via $HOME.
HOME_DIR="${HOME:-/home/node}"
export HOME="$HOME_DIR"

WORKSPACES_ROOT="${WORKSPACES_ROOT:-/workspaces}"
STATE_ROOT="${STATE_ROOT:-${WORKSPACES_ROOT}/.state}"
export WORKSPACES_ROOT STATE_ROOT

# Persistent npm global prefix on the PVC so `npm install -g` harness updates
# survive pod restarts and never need a writable /usr/local (read-only rootfs).
npm_config_prefix="${npm_config_prefix:-${STATE_ROOT}/.npm-global}"
export npm_config_prefix

export PATH="${npm_config_prefix}/bin:${HOME_DIR}/.local/bin:${HOME_DIR}/.dotnet/tools:/usr/local/dotnet-tools:/usr/local/go/bin:/usr/local/bin:${PATH}"
export REMOTE_CONTAINERS="${REMOTE_CONTAINERS:-true}"

# Allow direct shell execution when invoked with bash or sh (e.g. debugging)
if [[ "${1:-}" = "bash" || "${1:-}" = "sh" || "${1:-}" = "/bin/bash" || "${1:-}" = "/bin/sh" ]]; then
    exec "$@"
fi

# Kubernetes mounts empty emptyDirs at /home/node (and the rootfs is read-only),
# so recreate the home scaffolding and npm global prefix at every startup.
mkdir -p \
    "$WORKSPACES_ROOT" \
    "$STATE_ROOT" \
    "${npm_config_prefix}/bin" \
    "${npm_config_prefix}/lib/node_modules" \
    "${HOME_DIR}/.cache" \
    "${HOME_DIR}/.config" \
    "${HOME_DIR}/.local/bin" \
    "${HOME_DIR}/.local/share" \
    "${HOME_DIR}/.agentmesh"
cd "$WORKSPACES_ROOT"
git config --global --add safe.directory '*' 2>/dev/null || true

STATE_DIRS=(.gemini .copilot .claude .codex .agents .aip .config)

BOOT_START_EPOCH="$(date +%s)"
BOOT_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

log_step() {
    local now_epoch elapsed
    now_epoch="$(date +%s)"
    elapsed=$((now_epoch - BOOT_START_EPOCH))
    echo "[entrypoint +${elapsed}s] $*"
}

resolve_startup_status_url() {
    local ws_url="${SERVER_WS_URL:-}"
    [[ -n "$ws_url" ]] || return 1
    local http_url="$ws_url"
    http_url="${http_url%%\?*}"
    http_url="${http_url%%\#*}"
    if [[ "$http_url" == wss://* ]]; then
        http_url="https://${http_url#wss://}"
    elif [[ "$http_url" == ws://* ]]; then
        http_url="http://${http_url#ws://}"
    elif [[ "$http_url" != http://* && "$http_url" != https://* ]]; then
        return 1
    fi
    http_url="${http_url%/}"
    http_url="${http_url%/ws/runner}"
    printf '%s/api/runners/startup-status' "$http_url"
}

report_startup_stage() {
    local stage="$1"
    local detail="$2"
    local progress_pct="$3"
    local status_url
    status_url="$(resolve_startup_status_url)" || return 0
    command -v curl >/dev/null 2>&1 || return 0

    local rid="${RUNNER_ID:-$(hostname 2>/dev/null || echo runner)}"
    local host_name="${HOSTNAME:-$(hostname 2>/dev/null || echo localhost)}"
    local ver="${RUNNER_VERSION:-3.0.0}"
    local token="${RUNNER_TOKEN:-${RUNNER_SHARED_SECRET:-}}"
    local payload
    if command -v python3 >/dev/null 2>&1; then
        payload="$(python3 -c 'import json,sys; print(json.dumps({"runnerId":sys.argv[1],"stage":sys.argv[2],"detail":sys.argv[3],"progressPct":int(sys.argv[4]),"hostname":sys.argv[5],"version":sys.argv[6],"startedAt":sys.argv[7]}))' \
            "$rid" "$stage" "$detail" "$progress_pct" "$host_name" "$ver" "$BOOT_STARTED_AT" 2>/dev/null)" || return 0
    else
        local safe_detail="${detail//\"/\'}"
        payload="{\"runnerId\":\"${rid}\",\"stage\":\"${stage}\",\"detail\":\"${safe_detail}\",\"progressPct\":${progress_pct},\"hostname\":\"${host_name}\",\"version\":\"${ver}\",\"startedAt\":\"${BOOT_STARTED_AT}\"}"
    fi

    (
        if [[ -n "$token" ]]; then
            curl -fsS --max-time 2 -X POST "$status_url" \
                -H "Content-Type: application/json" \
                -H "Authorization: Bearer ${token}" \
                -d "$payload" >/dev/null 2>&1 || true
        else
            curl -fsS --max-time 2 -X POST "$status_url" \
                -H "Content-Type: application/json" \
                -d "$payload" >/dev/null 2>&1 || true
        fi
    ) &
}

log_step "Booting runner ${RUNNER_ID:-$(hostname 2>/dev/null || echo runner)} (${RUNNER_VERSION:-unknown})"
report_startup_stage "initializing" "Preparing persistent state directories" 10

# 1. Prepare persistent state directories under $STATE_ROOT with restricted permissions
chmod 700 "$STATE_ROOT" 2>/dev/null || true
for d in "${STATE_DIRS[@]}"; do
    mkdir -p "${STATE_ROOT}/${d}"
    chmod 700 "${STATE_ROOT}/${d}" 2>/dev/null || true
done
mkdir -p "${STATE_ROOT}/.local/bin"
chmod 700 "${STATE_ROOT}/.local" 2>/dev/null || true

# 1a. Harden credential-storage ancestor directories for the `aip` CLI.
# Kubernetes mounts the emptyDir HOME (2777) and the PVC workspaces root (2775)
# with permissive modes, and fsGroup + setgid inheritance leaves auth-vault
# subdirectories at 2770. `aip` refuses to read or write credentials when ANY
# ancestor of $XDG_CONFIG_HOME/aip is group- or world-writable without the
# sticky bit ("aip: credential unsafe or unavailable storage"). HOME gets 0755
# (emptyDir); $WORKSPACES_ROOT gets 3775 (u=rwx,g=rwx,o=rx,u-s,g+s,+t) so it
# satisfies both `aip`'s sticky-bit ancestor check and Kubernetes
# fsGroupChangePolicy: OnRootMismatch (requiresPermissionChange checks GID ==
# fsGroup, 0770 subset of .Perm(), and ModeSetgid). Use `g-s` explicitly where
# clearing setgid: plain `chmod 0755` in GNU coreutils can preserve an existing
# setgid bit on directories. Only shallow credential ancestor chains inside
# auth-vault are visited (never descending into runtime caches/sessions under
# harness/agy/default/home, projects/, or session-state/). Best-effort only, so
# a mount we do not own (local or CI test mounts) never breaks startup.
# ${STATE_ROOT}/tailscale is deliberately left untouched (it belongs to the
# tailscale sidecar).
harden_credential_ancestors() {
    chmod u=rwx,go=rx,g-s "$HOME_DIR" 2>/dev/null || true
    chmod u=rwx,g=rwx,o=rx,u-s,g+s,+t "$WORKSPACES_ROOT" 2>/dev/null || true
    local vault_dir="${STATE_ROOT}/auth-vault"
    if [[ -d "$vault_dir" ]]; then
        (
            shopt -s nullglob
            for d in \
                "$vault_dir" \
                "$vault_dir"/companion \
                "$vault_dir"/companion/* \
                "$vault_dir"/companion/*/* \
                "$vault_dir"/companion/*/*/.[!.]* \
                "$vault_dir"/companion/*/*/.config/aip \
                "$vault_dir"/harness \
                "$vault_dir"/harness/* \
                "$vault_dir"/harness/*/* \
                "$vault_dir"/harness/*/*/config \
                "$vault_dir"/harness/*/*/config/aip \
                "$vault_dir"/harness/*/*/home \
                "$vault_dir"/harness/*/*/home/.aip; do
                if [[ -d "$d" && ! -L "$d" ]]; then
                    cur_mode="$(stat -c '%a' "$d" 2>/dev/null || true)"
                    if [[ "$cur_mode" != "700" ]]; then
                        chmod u=rwx,go=,g-s "$d" 2>/dev/null || true
                    fi
                fi
            done
            for aip_dir in \
                "$vault_dir"/companion/*/*/.config/aip \
                "$vault_dir"/companion/*/*/.aip \
                "$vault_dir"/harness/*/*/config/aip \
                "$vault_dir"/harness/*/*/home/.aip; do
                if [[ -d "$aip_dir" && ! -L "$aip_dir" ]]; then
                    find "$aip_dir" -maxdepth 1 -type f ! -perm 0600 -exec chmod 600 {} + 2>/dev/null || true
                fi
            done
        )
    fi
}
harden_credential_ancestors

# 1b. Safe SQLite backup & startup corruption quarantine helpers.
# Raw `cp -au` on live SQLite files + -wal/-shm sidecars produces torn snapshots on the PVC.
backup_sqlite_file() {
    local src_db="$1"
    local dst_db="$2"
    [[ -f "$src_db" ]] || return 0
    mkdir -p "$(dirname "$dst_db")"

    if ! command -v python3 >/dev/null 2>&1; then
        return 0
    fi

    python3 - "$src_db" "$dst_db" <<'PY'
import os
import sqlite3
import sys

src, dst = sys.argv[1], sys.argv[2]
tmp = f"{dst}.tmp.{os.getpid()}"

try:
    src_conn = sqlite3.connect(src, timeout=5.0)
except sqlite3.Error as exc:
    sys.stderr.write(f"[entrypoint] Warning: unable to open SQLite DB {src} for backup: {exc}\n")
    sys.exit(1)

try:
    dst_conn = sqlite3.connect(tmp)
    try:
        src_conn.backup(dst_conn, pages=100, sleep=0.05)
        row = dst_conn.execute("PRAGMA quick_check").fetchone()
        if not row or row[0] != "ok":
            raise sqlite3.DatabaseError(f"PRAGMA quick_check failed: {row}")
    finally:
        dst_conn.close()
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, dst)
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = dst + suffix
        if os.path.exists(sidecar):
            try:
                os.remove(sidecar)
            except OSError:
                pass
except Exception as exc:
    sys.stderr.write(f"[entrypoint] Warning: skipping corrupt/busy SQLite backup for {src}: {exc}\n")
    if os.path.exists(tmp):
        try:
            os.remove(tmp)
        except OSError:
            pass
    sys.exit(1)
finally:
    src_conn.close()
PY
}

quarantine_corrupt_sqlite_dbs() {
    local target_dir="$1"
    local mirror_dir="${2:-}"
    [[ -d "$target_dir" ]] || return 0
    command -v python3 >/dev/null 2>&1 || return 0

    local has_db=0
    local f
    while IFS= read -r -d '' f; do
        has_db=1
        break
    done < <(find "$target_dir" -maxdepth 2 -type f \( -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db' \) ! -path '*/corrupt-backups/*' -print0 2>/dev/null)
    [[ "$has_db" -eq 1 ]] || return 0

    python3 - "$target_dir" "$mirror_dir" <<'PY'
import datetime
import json
import os
import shutil
import sqlite3
import sys

target_dir = sys.argv[1]
mirror_dir = sys.argv[2] if len(sys.argv) > 2 else ""
exts = (".sqlite", ".sqlite3", ".db")
stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")

def is_sqlite_ok(db_path: str) -> bool:
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5.0)
        row = conn.execute("PRAGMA quick_check").fetchone()
        return bool(row and row[0] == "ok")
    except sqlite3.Error:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass

def quarantine_path(db_path: str) -> None:
    parent = os.path.dirname(db_path)
    base = os.path.basename(db_path)
    qdir = os.path.join(parent, "corrupt-backups")
    os.makedirs(qdir, exist_ok=True)
    for suffix in ("", "-wal", "-shm", "-journal"):
        src = db_path + suffix
        if os.path.exists(src):
            dst = os.path.join(qdir, f"{base}{suffix}.corrupt.{stamp}")
            try:
                shutil.move(src, dst)
            except OSError:
                try:
                    os.remove(src)
                except OSError:
                    pass

for root, dirs, files in os.walk(target_dir):
    dirs[:] = [d for d in dirs if d != "corrupt-backups" and not os.path.islink(os.path.join(root, d))]
    rel_root = os.path.relpath(root, target_dir)
    if rel_root != "." and rel_root.count(os.sep) >= 1:
        dirs[:] = []
    for fname in files:
        if not fname.endswith(exts):
            continue
        db_path = os.path.join(root, fname)
        if os.path.islink(db_path):
            continue
        if not is_sqlite_ok(db_path):
            sys.stderr.write(f"[entrypoint] Quarantining corrupt SQLite DB: {db_path}\n")
            quarantine_path(db_path)
            if mirror_dir:
                mirror_db = os.path.normpath(os.path.join(mirror_dir, rel_root, fname))
                if os.path.exists(mirror_db) or any(os.path.exists(mirror_db + s) for s in ("-wal", "-shm", "-journal")):
                    sys.stderr.write(f"[entrypoint] Quarantining corrupt PVC SQLite DB mirror: {mirror_db}\n")
                    quarantine_path(mirror_db)
PY
}

# 2. Link heavy persistent conversation/session subdirs directly onto $STATE_ROOT FIRST
# so startup state restore skips them and never copies hundreds of MB of session history.
log_step "Linking persistent session directories onto ${STATE_ROOT}..."
report_startup_stage "linking_state" "Linking persistent session directories" 20
mkdir -p "${HOME_DIR}/.agentmesh" "${HOME_DIR}/.local/bin"
chmod 700 "${HOME_DIR}/.agentmesh" 2>/dev/null || true

for d in "${STATE_DIRS[@]}"; do
    if [[ -L "${HOME_DIR}/${d}" ]]; then
        rm -f "${HOME_DIR}/${d}"
    fi
    mkdir -p "${HOME_DIR}/${d}"
    chmod 700 "${HOME_DIR}/${d}" 2>/dev/null || true
done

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

link_persistent_subdir "${HOME_DIR}/.gemini/antigravity-cli/conversations" "${STATE_ROOT}/.gemini/antigravity-cli/conversations"
link_persistent_subdir "${HOME_DIR}/.gemini/antigravity-cli/brain" "${STATE_ROOT}/.gemini/antigravity-cli/brain"
link_persistent_subdir "${HOME_DIR}/.gemini/antigravity-cli/implicit" "${STATE_ROOT}/.gemini/antigravity-cli/implicit"
link_persistent_subdir "${HOME_DIR}/.gemini/antigravity-cli/annotations" "${STATE_ROOT}/.gemini/antigravity-cli/annotations"
link_persistent_subdir "${HOME_DIR}/.claude/projects" "${STATE_ROOT}/.claude/projects"
link_persistent_subdir "${HOME_DIR}/.codex/sessions" "${STATE_ROOT}/.codex/sessions"
link_persistent_subdir "${HOME_DIR}/.copilot/session-state" "${STATE_ROOT}/.copilot/session-state"

# 2b. Fast single-pass restore of small CLI auth/config files (skipping symlinked session
# subdirs and ephemeral bloat directories such as tmp/.tmp/logs/crashes/cache/corrupt-backups).
log_step "Restoring CLI auth and config files..."
report_startup_stage "restoring_state" "Restoring CLI auth and config files" 45

restore_runner_state() {
    if command -v python3 >/dev/null 2>&1; then
        python3 - "$STATE_ROOT" "$HOME_DIR" "${STATE_DIRS[@]}" <<'PY' || true
import os
import shutil
import stat
import sys

state_root = sys.argv[1]
home_root = sys.argv[2]
state_dirs = sys.argv[3:]
skip_dirs = {
    "tmp",
    ".tmp",
    "logs",
    "log",
    "crashes",
    "cache",
    "corrupt-backups",
    "shell-snapshots",
    "shell_snapshots",
    "backups",
}

def is_transient_bin_artifact(fname):
    return (
        fname.endswith((".old", ".new", ".tmp"))
        or ".tmp." in fname
    )

def restore_tree(src_root, dst_root, chmod_exec=False):
    if not os.path.isdir(src_root) or os.path.islink(dst_root):
        return
    dir_mode = 0o755 if chmod_exec else 0o700
    target_mode = 0o755 if chmod_exec else 0o600
    os.makedirs(dst_root, mode=dir_mode, exist_ok=True)
    if not chmod_exec:
        try:
            os.chmod(dst_root, 0o700)
        except OSError:
            pass
    for current_root, dirs, files in os.walk(src_root, followlinks=False):
        rel_root = os.path.relpath(current_root, src_root)
        dst_dir = dst_root if rel_root == "." else os.path.join(dst_root, rel_root)
        if os.path.islink(dst_dir):
            dirs[:] = []
            continue
        os.makedirs(dst_dir, mode=dir_mode, exist_ok=True)
        if not chmod_exec:
            try:
                os.chmod(dst_dir, 0o700)
            except OSError:
                pass

        kept_dirs = []
        for d in dirs:
            if d in skip_dirs:
                continue
            src_sub = os.path.join(current_root, d)
            dst_sub = os.path.join(dst_dir, d)
            if os.path.islink(src_sub) or os.path.islink(dst_sub):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in files:
            src_file = os.path.join(current_root, fname)
            dst_file = os.path.join(dst_dir, fname)
            if chmod_exec and is_transient_bin_artifact(fname):
                if not os.path.islink(src_file):
                    try:
                        os.remove(src_file)
                    except OSError:
                        pass
                continue
            if ".tmp." in fname:
                continue
            if os.path.islink(src_file) or os.path.islink(dst_file):
                continue
            try:
                src_st = os.stat(src_file)
            except OSError:
                continue
            try:
                dst_st = os.stat(dst_file)
                if dst_st.st_size == src_st.st_size and int(dst_st.st_mtime) == int(src_st.st_mtime):
                    if stat.S_IMODE(dst_st.st_mode) != target_mode:
                        try:
                            os.chmod(dst_file, target_mode)
                        except OSError:
                            pass
                    continue
            except OSError:
                pass
            tmp_file = f"{dst_file}.tmp.{os.getpid()}"
            try:
                shutil.copy2(src_file, tmp_file)
                os.chmod(tmp_file, 0o755 if chmod_exec else 0o600)
                os.replace(tmp_file, dst_file)
            except OSError:
                try:
                    os.remove(tmp_file)
                except OSError:
                    pass

for d in state_dirs:
    restore_tree(os.path.join(state_root, d), os.path.join(home_root, d))

restore_tree(os.path.join(state_root, ".local", "bin"), os.path.join(home_root, ".local", "bin"), chmod_exec=True)
PY
    else
        for d in "${STATE_DIRS[@]}"; do
            if [[ -d "${STATE_ROOT}/${d}" ]]; then
                cp -a "${STATE_ROOT}/${d}/." "${HOME_DIR}/${d}/" 2>/dev/null || true
                find "${HOME_DIR}/${d}" -type f -exec chmod 600 {} + 2>/dev/null || true
            fi
        done
        if [[ -d "${STATE_ROOT}/.local/bin" ]]; then
            find "${STATE_ROOT}/.local/bin" -maxdepth 1 -type f \( -name '*.old' -o -name '*.new' -o -name '*.tmp' -o -name '*.tmp.*' \) -delete 2>/dev/null || true
            cp -a "${STATE_ROOT}/.local/bin/." "${HOME_DIR}/.local/bin/" 2>/dev/null || true
            chmod 755 "${HOME_DIR}/.local/bin/"* 2>/dev/null || true
        fi
    fi
}

restore_runner_state

# Tighten existing group-writable aip credential files on the PVC (fsGroup: 10001
# sets 0660, which aip rejects as unsafe credential storage).
for aip_dir in "${STATE_ROOT}/.config/aip" "${STATE_ROOT}/.aip"; do
    if [[ -d "$aip_dir" ]]; then
        find "$aip_dir" -maxdepth 1 -type f -exec chmod 600 {} + 2>/dev/null || true
    fi
done

for d in "${STATE_DIRS[@]}"; do
    quarantine_corrupt_sqlite_dbs "${HOME_DIR}/${d}" "${STATE_ROOT}/${d}" || true
done

# 3. Seed Google AI Pro (agy) OAuth token if mounted or provided via environment
if [[ -f /etc/agentmesh-creds/antigravity-oauth-token && ! -s "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token" ]]; then
    mkdir -p "${HOME_DIR}/.gemini/antigravity-cli"
    cp /etc/agentmesh-creds/antigravity-oauth-token "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token"
    chmod 600 "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token"
elif [[ -n "${ANTIGRAVITY_OAUTH_TOKEN:-}" && ! -s "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token" ]]; then
    mkdir -p "${HOME_DIR}/.gemini/antigravity-cli"
    printf '%s\n' "$ANTIGRAVITY_OAUTH_TOKEN" > "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token"
    chmod 600 "${HOME_DIR}/.gemini/antigravity-cli/antigravity-oauth-token"
fi

# 4. Configure GitHub PAT for git & gh CLI (strictly separate from Copilot OAuth!)
RUNNER_GH_TOKEN="${AGENTMESH_GITHUB_TOKEN:-${GH_TOKEN:-${GITHUB_TOKEN:-}}}"
if [[ -n "$RUNNER_GH_TOKEN" ]]; then
    export AGENTMESH_GITHUB_TOKEN="$RUNNER_GH_TOKEN"
    mkdir -p "${HOME_DIR}/.agentmesh" "${HOME_DIR}/.config/gh"
    printf '%s\n' "$RUNNER_GH_TOKEN" > "${HOME_DIR}/.agentmesh/github-pat"
    chmod 600 "${HOME_DIR}/.agentmesh/github-pat"
    cat <<EOF > "${HOME_DIR}/.config/gh/hosts.yml"
github.com:
    users:
        git:
            oauth_token: ${RUNNER_GH_TOKEN}
    oauth_token: ${RUNNER_GH_TOKEN}
    user: git
    git_protocol: https
EOF
    chmod 600 "${HOME_DIR}/.config/gh/hosts.yml"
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
for cp_settings in "${HOME_DIR}/.copilot/settings.json" "${STATE_ROOT}/.copilot/settings.json"; do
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

# 6. Helper to incrementally sync $HOME_DIR CLI auth state back to persistent $STATE_ROOT
sync_runner_state() {
    if command -v python3 >/dev/null 2>&1; then
        python3 - "$HOME_DIR" "$STATE_ROOT" "${STATE_DIRS[@]}" <<'PY' || true
import json
import os
import shutil
import sqlite3
import sys

home_root = sys.argv[1]
state_root = sys.argv[2]
state_dirs = sys.argv[3:]
skip_dirs = {
    "tmp",
    ".tmp",
    "logs",
    "log",
    "crashes",
    "cache",
    "corrupt-backups",
    "shell-snapshots",
    "shell_snapshots",
    "backups",
}
sqlite_exts = (".sqlite", ".sqlite3", ".db")
sqlite_sidecars = (
    ".sqlite-wal", ".sqlite-shm", ".sqlite-journal",
    ".sqlite3-wal", ".sqlite3-shm", ".sqlite3-journal",
    ".db-wal", ".db-shm", ".db-journal",
)

def backup_sqlite(src_db, dst_db):
    tmp = f"{dst_db}.tmp.{os.getpid()}"
    src_conn = None
    try:
        src_conn = sqlite3.connect(src_db, timeout=5.0)
        dst_conn = sqlite3.connect(tmp)
        try:
            src_conn.backup(dst_conn, pages=100, sleep=0.05)
            row = dst_conn.execute("PRAGMA quick_check").fetchone()
            if not row or row[0] != "ok":
                raise sqlite3.DatabaseError(f"PRAGMA quick_check failed: {row}")
        finally:
            dst_conn.close()
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, dst_db)
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = dst_db + suffix
            if os.path.exists(sidecar):
                try:
                    os.remove(sidecar)
                except OSError:
                    pass
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    finally:
        if src_conn is not None:
            try:
                src_conn.close()
            except sqlite3.Error:
                pass

def is_aip_session_path(rel_root, fname):
    if fname.lower() != "session.json":
        return False
    norm = os.path.normpath(rel_root).replace("\\", "/").lower()
    return norm == ".config/aip" or norm == ".aip" or norm.endswith("/.config/aip") or norm.endswith("/.aip")

def is_valid_aip_session_file(file_path):
    try:
        if os.path.getsize(file_path) == 0:
            return False
        with open(file_path, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
        return (
            isinstance(parsed, dict)
            and isinstance(parsed.get("access_token"), str)
            and len(parsed["access_token"].strip()) > 0
        )
    except Exception:
        return False

def is_transient_bin_artifact(fname):
    return (
        fname.endswith((".old", ".new", ".tmp"))
        or ".tmp." in fname
    )

def sync_tree(src_root, dst_root, is_exec=False):
    if not os.path.isdir(src_root) or os.path.islink(src_root):
        return
    os.makedirs(dst_root, exist_ok=True)
    try:
        os.chmod(dst_root, 0o700)
    except OSError:
        pass
    for current_root, dirs, files in os.walk(src_root, followlinks=False):
        rel_root = os.path.relpath(current_root, src_root)
        dst_dir = dst_root if rel_root == "." else os.path.join(dst_root, rel_root)
        os.makedirs(dst_dir, exist_ok=True)
        try:
            os.chmod(dst_dir, 0o700)
        except OSError:
            pass

        kept_dirs = []
        for d in dirs:
            if d in skip_dirs:
                continue
            src_sub = os.path.join(current_root, d)
            if os.path.islink(src_sub):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in files:
            if (is_exec and is_transient_bin_artifact(fname)) or ".tmp." in fname or fname.endswith(sqlite_sidecars):
                continue
            src_file = os.path.join(current_root, fname)
            if os.path.islink(src_file):
                continue
            dst_file = os.path.join(dst_dir, fname)
            try:
                src_st = os.stat(src_file)
            except OSError:
                continue
            try:
                dst_st = os.stat(dst_file)
                if dst_st.st_size == src_st.st_size and int(dst_st.st_mtime) == int(src_st.st_mtime):
                    continue
            except OSError:
                pass

            if fname.endswith(sqlite_exts):
                backup_sqlite(src_file, dst_file)
            else:
                full_rel_dir = os.path.relpath(current_root, home_root)
                if is_aip_session_path(full_rel_dir, fname) and not is_valid_aip_session_file(src_file):
                    continue
                tmp_file = f"{dst_file}.tmp.{os.getpid()}"
                try:
                    shutil.copy2(src_file, tmp_file)
                    os.chmod(tmp_file, 0o755 if is_exec else 0o600)
                    os.replace(tmp_file, dst_file)
                except OSError:
                    try:
                        os.remove(tmp_file)
                    except OSError:
                        pass

    if is_exec:
        try:
            for entry in os.scandir(dst_root):
                if entry.name.endswith(".old") and entry.is_file(follow_symlinks=False):
                    try:
                        os.remove(entry.path)
                    except OSError:
                        pass
        except OSError:
            pass

for d in state_dirs:
    sync_tree(os.path.join(home_root, d), os.path.join(state_root, d))

sync_tree(os.path.join(home_root, ".local", "bin"), os.path.join(state_root, ".local", "bin"), is_exec=True)
try:
    os.chmod(state_root, 0o700)
except OSError:
    pass
PY
        return 0
    fi

    for d in .config .aip .claude .copilot .codex; do
        mkdir -p "${STATE_ROOT}/${d}"
        cp -au "${HOME_DIR}/${d}/." "${STATE_ROOT}/${d}/" 2>/dev/null || true
    done
    chmod 700 "$STATE_ROOT" 2>/dev/null || true
}

# 7. Tailscale connectivity sidecar readiness & split-DNS helper
# Zombie-aware liveness probe: in the runner container PID 1 is node, which
# does not reap orphaned children, so a killed dnsmasq can linger as a zombie
# forever. Zombies still pass `kill -0`, which would make the watchdog believe
# a dead forwarder is alive; treat zombie state (Z) as dead.
proc_is_alive() {
    local pid="$1"
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    local stat state
    stat="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
    state="${stat##*) }"
    state="${state%% *}"
    [[ "$state" != "Z" ]]
}

ensure_tailscale_dns() {
    if [[ "${SIDECAR_ENABLED:-false}" != "true" ]]; then
        return 0
    fi
    if ! ( [[ -d /sys/class/net/tailscale0 ]] || grep -q "tailscale0:" /proc/net/dev 2>/dev/null || (command -v ip >/dev/null 2>&1 && ip addr show tailscale0 >/dev/null 2>&1) || [[ "${TAILSCALE_DNS_ASSUME_INTERFACE:-false}" = "true" ]] ); then
        return 0
    fi

    local resolv_conf="${TAILSCALE_RESOLV_CONF:-/etc/resolv.conf}"
    local state_dir="${TAILSCALE_DNS_STATE_DIR:-/tmp}"
    local pid_file="${state_dir}/dnsmasq-tailscale.pid"
    local err_file="${state_dir}/dnsmasq-tailscale.err"
    local orig_resolv="${state_dir}/resolv.conf.orig"
    local upstreams_file="${state_dir}/resolv.conf.upstreams"

    # Idempotent early-return if dnsmasq is already alive and resolv.conf points to 127.0.0.1
    if [[ -s "$pid_file" ]]; then
        local existing_pid
        existing_pid="$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)"
        if proc_is_alive "$existing_pid" \
            && grep -qE '^[[:space:]]*nameserver[[:space:]]+127\.0\.0\.1([[:space:]]|$)' "$resolv_conf" 2>/dev/null; then
            return 0
        fi
    fi

    # Snapshot original /etc/resolv.conf once so repeated invocations never lose cluster CoreDNS IPs
    if [[ ! -f "$orig_resolv" ]] && [[ -f "$resolv_conf" ]]; then
        cp "$resolv_conf" "$orig_resolv" 2>/dev/null || true
    fi

    local source_resolv="$orig_resolv"
    if [[ ! -f "$source_resolv" ]]; then
        source_resolv="$resolv_conf"
    fi

    local -a upstreams=()
    if [[ -s "$upstreams_file" ]]; then
        while IFS= read -r ns; do
            [[ -n "$ns" ]] && upstreams+=("$ns")
        done < "$upstreams_file"
    elif [[ -f "$source_resolv" ]]; then
        while IFS= read -r line; do
            if [[ "$line" =~ ^[[:space:]]*nameserver[[:space:]]+([^[:space:]#]+) ]]; then
                local ns="${BASH_REMATCH[1]}"
                if [[ "$ns" != "127."* ]] && [[ "$ns" != "::1" ]] && [[ "$ns" != "100.100.100.100" ]]; then
                    upstreams+=("$ns")
                fi
            fi
        done < "$source_resolv"
        if (( ${#upstreams[@]} > 0 )); then
            printf '%s\n' "${upstreams[@]}" > "$upstreams_file" 2>/dev/null || true
        fi
    fi

    local non_ns=""
    if [[ -f "$source_resolv" ]]; then
        non_ns="$(grep -vE '^[[:space:]]*(nameserver([[:space:]]|$)|#|$)' "$source_resolv" 2>/dev/null || true)"
    fi

    local dnsmasq_err=""
    if command -v dnsmasq >/dev/null 2>&1 && (( ${#upstreams[@]} > 0 )); then
        # Terminate any stale dnsmasq process from a previous run
        if [[ -s "$pid_file" ]]; then
            local stale_pid
            stale_pid="$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)"
            if proc_is_alive "$stale_pid"; then
                kill "$stale_pid" 2>/dev/null || true
                sleep 0.1
                if proc_is_alive "$stale_pid"; then
                    kill -9 "$stale_pid" 2>/dev/null || true
                fi
            fi
            rm -f "$pid_file" 2>/dev/null || true
        fi

        local -a dnsmasq_args=(
            --user=root
            --group=root
            "--pid-file=${pid_file}"
            --port=53
            --listen-address=127.0.0.1
            --bind-interfaces
            --no-resolv
            --no-poll
            --cache-size=256
            --neg-ttl=5
            --dns-forward-max=150
            --server=/ts.net/100.100.100.100
            --server=/beta.tailscale.net/100.100.100.100
        )

        if [[ -n "${TAILSCALE_DNS_DOMAINS:-}" ]]; then
            local -a extra_domains=()
            IFS=',' read -ra extra_domains <<< "${TAILSCALE_DNS_DOMAINS}"
            local dom
            for dom in "${extra_domains[@]}"; do
                dom="${dom#"${dom%%[![:space:]]*}"}"
                dom="${dom%"${dom##*[![:space:]]}"}"
                if [[ "$dom" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$ ]]; then
                    dnsmasq_args+=("--server=/${dom}/100.100.100.100")
                elif [[ -n "$dom" ]]; then
                    echo "[entrypoint] Warning: ignoring invalid TAILSCALE_DNS_DOMAINS entry: ${dom}"
                fi
            done
        fi

        local ns
        for ns in "${upstreams[@]}"; do
            dnsmasq_args+=("--server=${ns}")
        done

        rm -f "$err_file" 2>/dev/null || true
        # Launch dnsmasq in the background so the entrypoint can never be blocked
        # by a foreground dnsmasq (some builds block without --daemon, and --daemon
        # is not a valid option on all builds). Poll the pid file / process liveness
        # to confirm the forwarder actually came up, instead of trusting the exit
        # code of the launch command.
        ( dnsmasq "${dnsmasq_args[@]}" 2>>"$err_file" ) &
        local dnsmasq_launched=1
        local _i
        for _i in 1 2 3 4 5 6 7 8 9 10; do
            if [[ -s "$pid_file" ]]; then
                local _pid
                _pid="$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)"
                if proc_is_alive "$_pid"; then
                    dnsmasq_launched=0
                    break
                fi
            fi
            sleep 0.2
        done
        if (( dnsmasq_launched == 0 )); then
            {
                if [[ -n "$non_ns" ]]; then
                    printf '%s\n' "$non_ns"
                fi
                echo "nameserver 127.0.0.1"
                for ns in "${upstreams[@]}"; do
                    echo "nameserver ${ns}"
                done
            } > "$resolv_conf" 2>/dev/null || true
            local upstream_summary
            upstream_summary="$(IFS=','; echo "${upstreams[*]}")"
            echo "[entrypoint] Started Tailscale split-DNS forwarder (127.0.0.1:53; *.ts.net -> 100.100.100.100, default -> ${upstream_summary})"
            return 0
        fi
        dnsmasq_err="$(tr '\n' ' ' < "$err_file" 2>/dev/null || true)"
    fi

    # Fallback: place MagicDNS ahead of upstreams if dnsmasq is missing or failed to bind
    if [[ -n "$dnsmasq_err" ]]; then
        echo "[entrypoint] Warning: dnsmasq split-DNS failed (${dnsmasq_err}); falling back to 100.100.100.100 ahead of cluster DNS"
    elif ! command -v dnsmasq >/dev/null 2>&1; then
        echo "[entrypoint] Warning: dnsmasq not installed; falling back to 100.100.100.100 ahead of cluster DNS"
    fi
    if ! grep -qE '^[[:space:]]*nameserver[[:space:]]+100\.100\.100\.100([[:space:]]|$)' "$resolv_conf" 2>/dev/null; then
        {
            if [[ -n "$non_ns" ]]; then
                printf '%s\n' "$non_ns"
            fi
            echo "nameserver 100.100.100.100"
            local ns
            for ns in "${upstreams[@]}"; do
                echo "nameserver ${ns}"
            done
        } > "$resolv_conf" 2>/dev/null || true
    fi
}

# Self-healing split-DNS watchdog. ensure_tailscale_dns is idempotent: it
# early-returns when the recorded pid is alive and resolv.conf still points at
# 127.0.0.1, so periodic re-invocation is cheap in steady state. If dnsmasq
# ever exits or is killed (OOM, accidental cleanup by a test suite, etc.) the
# next tick restarts the forwarder — or falls back to 100.100.100.100 if
# dnsmasq cannot bind — without requiring a pod restart.
tailscale_dns_watchdog() {
    local base_interval="${TAILSCALE_DNS_WATCHDOG_INTERVAL:-30}"
    local max_interval="${TAILSCALE_DNS_WATCHDOG_MAX_INTERVAL:-1800}"
    local state_dir="${TAILSCALE_DNS_STATE_DIR:-/tmp}"
    local pid_file="${state_dir}/dnsmasq-tailscale.pid"
    local err_file="${state_dir}/dnsmasq-tailscale.err"
    local sleep_interval="$base_interval"
    local perm_warned=0
    while true; do
        sleep "$sleep_interval"
        ensure_tailscale_dns || true
        local current_pid=""
        if [[ -s "$pid_file" ]]; then
            current_pid="$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)"
        fi
        if proc_is_alive "$current_pid"; then
            sleep_interval="$base_interval"
            perm_warned=0
        elif [[ -f "$err_file" ]] && grep -q "Operation not permitted" "$err_file" 2>/dev/null; then
            sleep_interval="$max_interval"
            if (( perm_warned == 0 )); then
                echo "[entrypoint] Backing off dnsmasq split-DNS retries to ${max_interval}s due to missing capability"
                perm_warned=1
            fi
        else
            sleep_interval=$(( sleep_interval * 2 ))
            if (( sleep_interval > max_interval )); then
                sleep_interval="$max_interval"
            fi
        fi
    done
}

if [[ "${SIDECAR_ENABLED:-false}" = "true" ]]; then
    log_step "Tailscale sidecar enabled; waiting for network readiness..."
    report_startup_stage "waiting_tailscale" "Waiting for Tailscale sidecar network" 70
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

    # Background watchdog subshell. It survives the `exec node` below and keeps
    # the split-DNS forwarder alive for the container lifetime.
    tailscale_dns_watchdog &
fi

# 8. Configure interactive ~/.bashrc for safe `kubectl exec` logins (e.g. `copilot login`)
touch "${HOME_DIR}/.bashrc"
sed -i '/^export COPILOT_GITHUB_TOKEN=/d;/^export AGENTMESH_GITHUB_TOKEN=/d;/^export GH_TOKEN=/d;/^export GITHUB_TOKEN=/d' "${HOME_DIR}/.bashrc" 2>/dev/null || true

if ! grep -qF "${npm_config_prefix}/bin" "${HOME_DIR}/.bashrc" 2>/dev/null; then
    echo "export PATH=\"${npm_config_prefix}/bin:${HOME_DIR}/.local/bin:${HOME_DIR}/.dotnet/tools:/usr/local/dotnet-tools:/usr/local/go/bin:/usr/local/bin:\$PATH\"" >> "${HOME_DIR}/.bashrc"
fi
if ! grep -q 'REMOTE_CONTAINERS' "${HOME_DIR}/.bashrc" 2>/dev/null; then
    echo 'export REMOTE_CONTAINERS="true"' >> "${HOME_DIR}/.bashrc"
fi
if [[ -n "${COPILOT_GITHUB_TOKEN:-}" ]]; then
    echo "export COPILOT_GITHUB_TOKEN=\"${COPILOT_GITHUB_TOKEN}\"" >> "${HOME_DIR}/.bashrc"
fi
if [[ -n "${AGENTMESH_GITHUB_TOKEN:-}" ]]; then
    echo "export AGENTMESH_GITHUB_TOKEN=\"${AGENTMESH_GITHUB_TOKEN}\"" >> "${HOME_DIR}/.bashrc"
fi
if ! grep -q '# agentmesh-v3-copilot-wrapper' "${HOME_DIR}/.bashrc" 2>/dev/null; then
    cat <<'EOF' >> "${HOME_DIR}/.bashrc"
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

# 9. Background periodic state sync so interactive logins survive pod restarts
# without blocking container startup.
(
    sleep 15
    while true; do
        sync_runner_state 2>/dev/null || true
        sleep 60
    done
) &

log_step "Starting runner daemon..."
report_startup_stage "starting_daemon" "Starting Node runner daemon" 90

echo "=========================================================="
echo " AgentMesh v3 Pooled Runner"
echo " Runner ID:  ${RUNNER_ID:-$(hostname)}"
echo " Server WS:  ${SERVER_WS_URL:-<default>}"
echo " Workspaces: ${WORKSPACES_ROOT}"
echo " State Root: ${STATE_ROOT}"
echo " Homelab:    ${HOMELAB_CONTEXT_ENABLED:-false} (${HOMELAB_ALLOWED_NAMESPACES:-none})"
echo "=========================================================="

exec node /app/apps/runner/dist/index.js "$@"
