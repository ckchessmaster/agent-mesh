import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Global Vitest host-environment isolation sandbox for `@agentmesh/runner`.
 *
 * Prevents unit tests from ever reading or writing real host credential dirs
 * (such as `%APPDATA%\aip\session.json`, `~/.config/aip/session.json`, or
 * `/workspaces/.state`) even if a test omits explicit directory overrides.
 */
const sandboxRoot = path.join(
  os.tmpdir(),
  `agentmesh-vitest-env-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
);

const sandboxDirs = {
  home: path.join(sandboxRoot, 'home'),
  config: path.join(sandboxRoot, 'config'),
  appdata: path.join(sandboxRoot, 'appdata'),
  localappdata: path.join(sandboxRoot, 'localappdata'),
  state: path.join(sandboxRoot, 'state'),
};

for (const dir of Object.values(sandboxDirs)) {
  fsSync.mkdirSync(dir, { recursive: true });
}

process.env.HOME = sandboxDirs.home;
process.env.USERPROFILE = sandboxDirs.home;
process.env.XDG_CONFIG_HOME = sandboxDirs.config;
process.env.APPDATA = sandboxDirs.appdata;
process.env.LOCALAPPDATA = sandboxDirs.localappdata;
process.env.STATE_ROOT = sandboxDirs.state;

process.once('exit', () => {
  try {
    fsSync.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    // Best-effort temp sandbox cleanup
  }
});
