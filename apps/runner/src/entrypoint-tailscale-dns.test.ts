import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../deploy/docker/entrypoint.runner.sh',
);

/**
 * Extract a top-level shell function (`name() { ... }`) from the real runner
 * entrypoint so tests exercise the shipped script rather than a copy.
 */
function extractShellFunction(source: string, name: string): string {
  const startIdx = source.indexOf(`${name}() {`);
  expect(startIdx, `${name} function must exist in entrypoint`).toBeGreaterThan(-1);
  const bodyStart = source.indexOf('{', startIdx);
  let depth = 0;
  let endIdx = -1;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }
  expect(endIdx, `${name} function must be closed`).toBeGreaterThan(-1);
  return source.slice(startIdx, endIdx);
}

/**
 * Build a standalone bash runner that sources the extracted DNS functions and
 * then calls ensure_tailscale_dns, so we can assert the entrypoint is never
 * blocked by the DNS helper.
 */
async function buildRunner(dir: string): Promise<string> {
  const source = await fs.readFile(scriptPath, 'utf8');
  const functions = ['proc_is_alive', 'ensure_tailscale_dns']
    .map((name) => extractShellFunction(source, name))
    .join('\n');
  const runnerPath = path.join(dir, 'runner.sh');
  await fs.writeFile(
    runnerPath,
    `#!/usr/bin/env bash\nset -euo pipefail\n${functions}\nensure_tailscale_dns\necho ENTRYPOINT_CONTINUED\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return runnerPath;
}

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-tailscale-dns-'));
  tempDirs.push(dir);
  return dir;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Kill leftover processes from THIS test run only.
 *
 * Safety invariant: never match the live container's forwarder
 * (`dnsmasq --pid-file=/tmp/dnsmasq-tailscale.pid ...`). An earlier version of
 * this cleanup did `pgrep -f "pid-file=.*dnsmasq-tailscale.pid"`, which killed
 * the production split-DNS daemon whenever `npm test` ran on a runner pod —
 * breaking every `*.ts.net` lookup (`aip: credential identity request
 * unavailable`). Cleanup must be strictly scoped to this test's own temp
 * directories (`agentmesh-tailscale-dns-*`) and explicitly tracked pids.
 */
async function cleanupLeftoverDaemons(): Promise<void> {
  const killPid = (pid: number): void => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };

  // 1. Pids explicitly tracked by this test process.
  for (const pid of spawnedPids) killPid(pid);
  spawnedPids.length = 0;

  // 2. Pids recorded in this run's own dnsmasq pid files (test temp dirs only).
  for (const dir of tempDirs) {
    const pid = await readPidFile(dir);
    if (pid !== null) killPid(pid);
  }

  // 3. Stragglers whose command line references this run's temp dirs (e.g. a
  //    leftover runner.sh or mock dnsmasq that never wrote a pid file). The
  //    production pid file lives outside these dirs, so it can never match.
  if (tempDirs.length > 0) {
    const pattern = tempDirs.map(escapeRegExp).join('|');
    try {
      const { stdout } = await execFileAsync('pgrep', ['-f', pattern]);
      for (const line of stdout.split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          killPid(pid);
        }
      }
    } catch {
      // pgrep unavailable or no matches (exit 1); best-effort cleanup only
    }
  }
}

async function writeResolvConf(dir: string, contents: string): Promise<string> {
  const resolvPath = path.join(dir, 'resolv.conf');
  await fs.writeFile(resolvPath, contents, 'utf8');
  return resolvPath;
}

async function writeMockDnsmasq(dir: string, body: string): Promise<string> {
  const binDir = path.join(dir, 'mockbin');
  await fs.mkdir(binDir, { recursive: true });
  const mockPath = path.join(binDir, 'dnsmasq');
  await fs.writeFile(mockPath, `#!/usr/bin/env bash\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
  // Return the *directory* so callers can prepend it to PATH; `command -v dnsmasq`
  // must resolve the mock, not a real dnsmasq later on PATH.
  return binDir;
}

async function readPidFile(dir: string): Promise<number | null> {
  const pidPath = path.join(dir, 'dnsmasq-tailscale.pid');
  try {
    const raw = (await fs.readFile(pidPath, 'utf8')).trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
  } catch {
    return null;
  }
}

async function pidAlive(pid: number | null): Promise<boolean> {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // Zombie-awareness: on runner pods PID 1 is node and does not reap orphans,
  // so a killed process can linger as a zombie forever and `kill -0` keeps
  // succeeding. Treat zombie state (Z) as dead, mirroring proc_is_alive in
  // the entrypoint.
  try {
    await fs.access(`/proc/${pid}`);
  } catch {
    return false;
  }
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const afterComm = stat.slice(stat.lastIndexOf(')') + 1).trim();
    const state = afterComm.split(/\s+/)[0];
    return state !== 'Z';
  } catch {
    // /proc unreadable (non-Linux): trust the successful signal-0 probe.
    return true;
  }
}

async function killTracked(): Promise<void> {
  for (const pid of spawnedPids) {
    // Guard against signal targets <= 0 (process.kill(-1) would signal every
    // process the user can reach).
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  spawnedPids.length = 0;
}

afterEach(async () => {
  await killTracked();
  await cleanupLeftoverDaemons();
});

afterAll(async () => {
  await killTracked();
  await cleanupLeftoverDaemons();
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('entrypoint ensure_tailscale_dns (split-DNS helper)', () => {
  // Mock dnsmasq that daemonizes (forks and exits 0) and writes a live pid
  // file, matching real dnsmasq behavior. The --pid-file flag is passed by the
  // real function, so the mock reads it from its own argv instead of hardcoding.
  const DAEMONIZING_MOCK_BODY = [
    'PID_FILE=""',
    'for arg in "$@"; do',
    '  case "$arg" in --pid-file=*) PID_FILE="${arg#--pid-file=}" ;; esac',
    'done',
    'echo "mock dnsmasq starting" >&2',
    // Detach stdio so the backgrounded child does not hold the parent's
    // stdout/stderr pipes open (execFile waits for pipe EOF).
    '( sleep 30 ) >&- 2>&- &',
    'echo $! > "$PID_FILE"',
    'exit 0',
  ].join('\n');

  async function pidDies(pid: number, timeoutMs = 3_000): Promise<boolean> {
    for (let i = 0; i < timeoutMs / 50; i += 1) {
      if (!(await pidAlive(pid))) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  it('starts a backgrounded split-DNS forwarder and does not block the entrypoint', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(
      dir,
      'search agent-mesh.svc.cluster.local svc.cluster.local cluster.local\nnameserver 10.96.0.10\noptions ndots:5\n',
    );
    const mockDir = await writeMockDnsmasq(dir, DAEMONIZING_MOCK_BODY);
    const runner = await buildRunner(dir);

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    const { stdout } = await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    expect(stdout).toContain('ENTRYPOINT_CONTINUED');
    expect(stdout).toContain('Started Tailscale split-DNS forwarder');

    const pid = await readPidFile(dir);
    expect(pid).not.toBeNull();
    if (pid !== null) {
      spawnedPids.push(pid);
      expect(await pidAlive(pid)).toBe(true);
    }

    const resolv = await fs.readFile(resolvConf, 'utf8');
    expect(resolv).toContain('nameserver 127.0.0.1');
    expect(resolv).toContain('nameserver 10.96.0.10');
    // Non-nameserver directives must be preserved.
    expect(resolv).toContain('search agent-mesh.svc.cluster.local');
    expect(resolv).toContain('options ndots:5');
  });

  it('falls back (never hangs) when dnsmasq stays in the foreground without a pid file', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    // Mock dnsmasq that blocks forever and never writes a pid file — the exact
    // shape that used to hang the entrypoint when launched synchronously.
    const mockBody = [
      'echo "mock dnsmasq blocking in foreground" >&2',
      // Detach stdio and block forever; the helper must fall back rather than wait.
      'exec sleep 30 >&- 2>&-',
    ].join('\n');
    const mockDir = await writeMockDnsmasq(dir, mockBody);
    const runner = await buildRunner(dir);

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    // The entrypoint must complete well under the 20s timeout even though the
    // mock never exits. The helper polls for liveness and falls back instead.
    const start = Date.now();
    const { stdout } = await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    const elapsed = Date.now() - start;
    expect(stdout).toContain('ENTRYPOINT_CONTINUED');
    expect(elapsed).toBeLessThan(10_000);

    const resolv = await fs.readFile(resolvConf, 'utf8');
    expect(resolv).toContain('nameserver 100.100.100.100');
    expect(resolv).toContain('nameserver 10.96.0.10');
  }, 20_000);

  it('is idempotent across repeated invocations', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    const mockBody = [
      'PID_FILE=""',
      'for arg in "$@"; do',
      '  case "$arg" in --pid-file=*) PID_FILE="${arg#--pid-file=}" ;; esac',
      'done',
      '( sleep 30 ) >&- 2>&- &',
      'echo $! > "$PID_FILE"',
      'exit 0',
    ].join('\n');
    const mockDir = await writeMockDnsmasq(dir, mockBody);
    const runner = await buildRunner(dir);

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    const firstPid = await readPidFile(dir);
    expect(firstPid).not.toBeNull();
    if (firstPid !== null) spawnedPids.push(firstPid);

    // Second invocation must early-return without spawning a new forwarder.
    const { stdout } = await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    expect(stdout).not.toContain('Started Tailscale split-DNS forwarder');
    const secondPid = await readPidFile(dir);
    expect(secondPid).toBe(firstPid);
    expect(await pidAlive(firstPid)).toBe(true);
  });

  it('falls back to MagicDNS when dnsmasq is not installed', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    const runner = await buildRunner(dir);

    // PATH deliberately excludes dnsmasq (use an empty mock bin dir that lacks it).
    const emptyBin = path.join(dir, 'emptybin');
    await fs.mkdir(emptyBin, { recursive: true });
    const env = {
      ...process.env,
      PATH: `${emptyBin}:/usr/bin:/bin`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    const { stdout } = await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    expect(stdout).toContain('ENTRYPOINT_CONTINUED');
    const resolv = await fs.readFile(resolvConf, 'utf8');
    expect(resolv).toContain('nameserver 100.100.100.100');
    expect(resolv).toContain('nameserver 10.96.0.10');
  }, 20_000);

  it('restarts the forwarder when the recorded dnsmasq pid dies', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    const mockDir = await writeMockDnsmasq(dir, DAEMONIZING_MOCK_BODY);
    const runner = await buildRunner(dir);

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    const firstPid = await readPidFile(dir);
    expect(firstPid).not.toBeNull();
    if (firstPid !== null) {
      expect(await pidAlive(firstPid)).toBe(true);
      try {
        process.kill(firstPid, 'SIGKILL');
      } catch {
        // already gone
      }
      expect(await pidDies(firstPid)).toBe(true);
    }

    // A subsequent invocation (what the watchdog does) must notice the dead
    // pid, restart the forwarder, and restore a live pid file.
    const { stdout } = await execFileAsync('bash', [runner], { env, timeout: 20_000 });
    expect(stdout).toContain('Started Tailscale split-DNS forwarder');
    const secondPid = await readPidFile(dir);
    expect(secondPid).not.toBeNull();
    expect(secondPid).not.toBe(firstPid);
    expect(await pidAlive(secondPid)).toBe(true);
    if (secondPid !== null) spawnedPids.push(secondPid);
  });

  it('background watchdog restarts a killed forwarder without a pod restart', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    const mockDir = await writeMockDnsmasq(dir, DAEMONIZING_MOCK_BODY);
    const source = await fs.readFile(scriptPath, 'utf8');

    // The shipped entrypoint must wire the watchdog into the sidecar startup path.
    expect(source).toContain('tailscale_dns_watchdog &');

    const procFn = extractShellFunction(source, 'proc_is_alive');
    const dnsFn = extractShellFunction(source, 'ensure_tailscale_dns');
    const watchdogFn = extractShellFunction(source, 'tailscale_dns_watchdog');
    const pidFilePath = path.join(dir, 'dnsmasq-tailscale.pid');
    const runnerPath = path.join(dir, 'watchdog-runner.sh');
    await fs.writeFile(
      runnerPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        procFn,
        dnsFn,
        watchdogFn,
        'export TAILSCALE_DNS_WATCHDOG_INTERVAL=1',
        'ensure_tailscale_dns',
        `FIRST_PID="$(tr -d '[:space:]' < '${pidFilePath}')"`,
        'kill -9 "$FIRST_PID"',
        'tailscale_dns_watchdog &',
        'WD_PID=$!',
        'sleep 5',
        `SECOND_PID="$(tr -d '[:space:]' < '${pidFilePath}' 2>/dev/null || echo none)"`,
        'if [[ "$SECOND_PID" != "none" && "$FIRST_PID" != "$SECOND_PID" ]] && kill -0 "$SECOND_PID" 2>/dev/null; then',
        '  echo WATCHDOG_RESTARTED',
        'else',
        '  echo "WATCHDOG_FAILED first=$FIRST_PID second=$SECOND_PID"',
        'fi',
        'kill "$WD_PID" 2>/dev/null || true',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    const { stdout } = await execFileAsync('bash', [runnerPath], { env, timeout: 30_000 });
    expect(stdout).toContain('WATCHDOG_RESTARTED');
    const secondPid = await readPidFile(dir);
    expect(secondPid).not.toBeNull();
    if (secondPid !== null) {
      spawnedPids.push(secondPid);
      expect(await pidAlive(secondPid)).toBe(true);
    }
  }, 30_000);

  it('cleanup only targets this run\'s temp dirs, never the production pid file', async () => {
    const dir = await makeTempDir();

    // NB: the `-c` script must not be a single simple command, or bash
    // exec-optimizes into `sleep` and the temp dir disappears from the cmdline.
    // Straggler whose command line references this test's temp dir (like a
    // leftover runner.sh or mock dnsmasq). Cleanup must kill it.
    const straggler: ChildProcessWithoutNullStreams = execFile(
      'bash',
      ['-c', 'd="$1"; sleep 30; exit 0', 'straggler', dir],
      () => {},
    );
    // Decoy mimicking the live container's forwarder command line. The original
    // bug was `pgrep -f "pid-file=.*dnsmasq-tailscale.pid"`, which matched (and
    // SIGKILLed) exactly this process on a runner pod. Cleanup must NOT touch it.
    const decoy: ChildProcessWithoutNullStreams = execFile(
      'bash',
      ['-c', 'd="$1"; sleep 30; exit 0', 'decoy', '--pid-file=/tmp/dnsmasq-tailscale.pid'],
      () => {},
    );

    for (let i = 0; i < 50 && (!(await pidAlive(straggler.pid)) || !(await pidAlive(decoy.pid))); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await pidAlive(straggler.pid)).toBe(true);
    expect(await pidAlive(decoy.pid)).toBe(true);

    await cleanupLeftoverDaemons();

    expect(await pidDies(straggler.pid ?? -1)).toBe(true);
    // Give the decoy every chance to be (incorrectly) killed, then assert it survived.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await pidAlive(decoy.pid)).toBe(true);
    // Only track the decoy for afterEach reaping now — tracking it earlier
    // would make cleanupLeftoverDaemons kill it via its own spawnedPids pass.
    if (decoy.pid !== undefined) spawnedPids.push(decoy.pid);
  });

  it('passes --user=root and --group=root to dnsmasq so CAP_SETUID is not needed (CAP_SETGID is still required for setgroups)', async () => {
    const source = await fs.readFile(scriptPath, 'utf8');
    const dnsFn = extractShellFunction(source, 'ensure_tailscale_dns');
    expect(dnsFn).toContain('--user=root');
    expect(dnsFn).toContain('--group=root');
  });

  it('grants SETGID (and not SETUID) in tailscale runnerSecurityContext while keeping default runner dropped', async () => {
    const valuesPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../deploy/helm/agent-mesh/values.yaml',
    );
    const values = await fs.readFile(valuesPath, 'utf8');

    const defaultRunnerMatch = values.match(
      /^  securityContext:\n([\s\S]*?)^  # Optional Tailscale/m,
    );
    expect(defaultRunnerMatch, 'default runner.securityContext block must exist').not.toBeNull();
    expect(defaultRunnerMatch![1]).toContain('- ALL');
    expect(defaultRunnerMatch![1]).not.toMatch(/^\s+add:/m);

    const tsSecurityMatch = values.match(
      /^    runnerSecurityContext:\n([\s\S]*?)^    resources:/m,
    );
    expect(tsSecurityMatch, 'runner.tailscale.runnerSecurityContext block must exist').not.toBeNull();
    const caps = tsSecurityMatch![1];
    expect(caps).toContain('- NET_BIND_SERVICE');
    expect(caps).toContain('- DAC_OVERRIDE');
    expect(caps).toContain('- SETGID');
    expect(caps).not.toContain('- SETUID');
  });

  it('watchdog backs off immediately on Operation not permitted instead of retrying every interval', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(dir, 'nameserver 10.96.0.10\n');
    const attemptsLog = path.join(dir, 'attempts.log');
    const mockDir = await writeMockDnsmasq(
      dir,
      [
        `echo attempt >> '${attemptsLog}'`,
        'echo "dnsmasq: failed to change group-id to root: Operation not permitted" >&2',
        'exit 5',
      ].join('\n'),
    );
    const source = await fs.readFile(scriptPath, 'utf8');
    const procFn = extractShellFunction(source, 'proc_is_alive');
    const dnsFn = extractShellFunction(source, 'ensure_tailscale_dns');
    const watchdogFn = extractShellFunction(source, 'tailscale_dns_watchdog');
    const runnerPath = path.join(dir, 'watchdog-backoff.sh');
    await fs.writeFile(
      runnerPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        procFn,
        dnsFn,
        watchdogFn,
        'export TAILSCALE_DNS_WATCHDOG_INTERVAL=1',
        'export TAILSCALE_DNS_WATCHDOG_MAX_INTERVAL=60',
        'tailscale_dns_watchdog &',
        'WD_PID=$!',
        'sleep 3.5',
        'kill "$WD_PID" 2>/dev/null || true',
        'wait "$WD_PID" 2>/dev/null || true',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    const env = {
      ...process.env,
      PATH: `${mockDir}:${process.env.PATH ?? ''}`,
      SIDECAR_ENABLED: 'true',
      TAILSCALE_DNS_ASSUME_INTERFACE: 'true',
      TAILSCALE_RESOLV_CONF: resolvConf,
      TAILSCALE_DNS_STATE_DIR: dir,
    };

    const { stdout } = await execFileAsync('bash', [runnerPath], { env, timeout: 15_000 });
    expect(stdout).toContain('Backing off dnsmasq split-DNS retries to 60s due to missing capability');
    const attempts = (await fs.readFile(attemptsLog, 'utf8')).trim().split('\n').filter(Boolean);
    expect(attempts).toHaveLength(1);
  }, 20_000);

  it('tightens restored non-executable state files to 0o600 so aip rejects no group-writable credentials', async () => {
    const source = await fs.readFile(scriptPath, 'utf8');
    expect(source).toContain('os.chmod(tmp_file, 0o755 if chmod_exec else 0o600)');
    expect(source).toContain('os.replace(tmp_file, dst_file)');
    expect(source).toContain('find "$aip_dir" -maxdepth 1 -type f -exec chmod 600 {} +');
  });
});