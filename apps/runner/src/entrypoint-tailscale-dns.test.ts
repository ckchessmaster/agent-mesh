import { execFile } from 'node:child_process';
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
 * Extract the `ensure_tailscale_dns` shell function from the real runner
 * entrypoint so tests exercise the shipped script rather than a copy.
 */
async function extractEnsureTailscaleDns(): Promise<string> {
  const source = await fs.readFile(scriptPath, 'utf8');
  const startIdx = source.indexOf('ensure_tailscale_dns() {');
  expect(startIdx, 'ensure_tailscale_dns function must exist in entrypoint').toBeGreaterThan(-1);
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
  expect(endIdx, 'ensure_tailscale_dns function must be closed').toBeGreaterThan(-1);
  return source.slice(startIdx, endIdx);
}

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-tailscale-dns-'));
  tempDirs.push(dir);
  return dir;
}

/**
 * Kill any leftover split-DNS daemons from previous runs/tests. The helper is
 * idempotent and early-returns when a live pid file + 127.0.0.1 resolv.conf
 * already exist, so a stale daemon would otherwise make later tests observe
 * the wrong state.
 */
async function cleanupLeftoverDaemons(): Promise<void> {
  try {
    const { stdout } = await execFileAsync('bash', ['-c', 'pgrep -f "pid-file=.*dnsmasq-tailscale.pid" || true']);
    for (const line of stdout.split('\n')) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  } catch {
    // pgrep unavailable or failed; best-effort cleanup only
  }
}

/**
 * Build a standalone bash runner that sources the extracted function and then
 * calls it, so we can assert the entrypoint is never blocked by the DNS helper.
 */
async function buildRunner(dir: string): Promise<string> {
  const fnSource = await extractEnsureTailscaleDns();
  const runnerPath = path.join(dir, 'runner.sh');
  await fs.writeFile(
    runnerPath,
    `#!/usr/bin/env bash\nset -euo pipefail\n${fnSource}\nensure_tailscale_dns\necho ENTRYPOINT_CONTINUED\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return runnerPath;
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
    return true;
  } catch {
    return false;
  }
}

async function killTracked(): Promise<void> {
  for (const pid of spawnedPids) {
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
  it('starts a backgrounded split-DNS forwarder and does not block the entrypoint', async () => {
    const dir = await makeTempDir();
    const resolvConf = await writeResolvConf(
      dir,
      'search agent-mesh.svc.cluster.local svc.cluster.local cluster.local\nnameserver 10.96.0.10\noptions ndots:5\n',
    );
    // Mock dnsmasq that daemonizes (forks and exits 0) and writes a live pid file,
    // matching real dnsmasq behavior. The --pid-file flag is passed by the real
    // function, so the mock reads it from its own argv instead of hardcoding.
    const mockBody = [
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
  });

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
  });
});