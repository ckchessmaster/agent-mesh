import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const deployDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../deploy/docker',
);

const dockerfilePromise = fs.readFile(
  path.join(deployDir, 'Dockerfile.runner'),
  'utf8',
);
const entrypointPromise = fs.readFile(
  path.join(deployDir, 'entrypoint.runner.sh'),
  'utf8',
);

/**
 * Static regression guards for the runner image toolchain setup. These cover
 * the toolchain gaps observed in past runner sessions (broken Go stdlib,
 * missing .NET 10 LTS, missing dotnet-ef / postgres client / small CLI
 * utilities) so they cannot silently regress in Dockerfile.runner or the
 * runtime PATH in entrypoint.runner.sh.
 */
describe('runner Dockerfile toolchain guards', () => {
  it('never deletes the Go standard library source tree', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).not.toMatch(/rm\s+-rf\s+[^\\\n]*\/usr\/local\/go\/src\b/);
    expect(dockerfile).not.toMatch(/rm\s+-rf\s+\/usr\/local\/go(\s|$)/);
  });

  it('keeps the Go standard library test directories trimmed but source intact', async () => {
    const dockerfile = await dockerfilePromise;
    // The unused test/docs/api dirs may still be trimmed...
    expect(dockerfile).toMatch(/rm\s+-rf\s+\/usr\/local\/go\/test/);
    // ...but the extraction must keep src (guarded above) and link go/gofmt.
    expect(dockerfile).toMatch(/tar\s+-C\s+\/usr\/local\s+-xzf\s+\/tmp\/go\.tgz/);
    expect(dockerfile).toMatch(/ln\s+-sf\s+\/usr\/local\/go\/bin\/go\s+\/usr\/local\/bin\/go/);
  });

  it('runs a GOTOOLCHAIN=local Go stdlib smoke test at build time', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/GOTOOLCHAIN=local\b/);
    expect(dockerfile).toMatch(/test\s+-d\s+\/usr\/local\/go\/src\/context/);
    expect(dockerfile).toMatch(/\/tmp\/go-smoke/);
  });

  it('installs .NET LTS 10.0 alongside the STS channel', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/ARG\s+DOTNET_CHANNEL="STS"/);
    expect(dockerfile).toMatch(/ARG\s+DOTNET_LTS_CHANNEL="10\.0"/);
    expect(dockerfile).toMatch(/--channel\s+"\$\{DOTNET_LTS_CHANNEL\}"/);
    expect(dockerfile).toMatch(/--channel\s+"\$\{DOTNET_CHANNEL\}"/);
  });

  it('preinstalls dotnet-ef into a shared read-only tool directory', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/ARG\s+DOTNET_EF_VERSION=/);
    expect(dockerfile).toMatch(/dotnet\s+tool\s+install\s+--tool-path\s+\/usr\/local\/dotnet-tools\s+dotnet-ef/);
    // No root-owned NuGet state may leak into /home/node during the build.
    expect(dockerfile).toMatch(/DOTNET_CLI_HOME="\/tmp\/dotnet-build-home"/);
    expect(dockerfile).toMatch(/NUGET_PACKAGES="\/tmp\/nuget-packages"/);
    expect(dockerfile).toMatch(/rm\s+-rf\s+\/tmp\/dotnet-build-home\s+\/tmp\/nuget-packages/);
    expect(dockerfile).toMatch(/chmod\s+-R\s+a\+rX\s+\/usr\/local\/dotnet-tools/);
  });

  it('verifies .NET 10 SDK and dotnet-ef via smoke tests', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/dotnet\s+--list-sdks\s+\|\s+grep\s+-qE\s+'\^10\\\.'/);
    expect(dockerfile).toMatch(/dotnet-ef\s+--version/);
  });

  it('installs the small CLI utilities and postgresql-client', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/apt-get\s+install[^\n]*--no-install-recommends[\s\S]*?\bfile\b/);
    for (const pkg of ['gettext-base', 'postgresql-client', 'xxd']) {
      expect(dockerfile).toMatch(new RegExp(`\\b${pkg}\\b`));
    }
  });

  it('remaps the node user to UID/GID 10001 before copying runtime artifacts', async () => {
    const dockerfile = await dockerfilePromise;
    expect(dockerfile).toMatch(/groupmod\s+-g\s+10001\s+node\s+&&\s+usermod\s+-u\s+10001\s+-g\s+10001\s+node/);
    // Every runtime COPY must use the numeric owner (KSV-0020/KSV-0021 need
    // UIDs > 10000; `node:node` would resolve to the remapped ID but hides it).
    expect(dockerfile).not.toMatch(/--chown=node:node/);
    expect(dockerfile).toMatch(/--chown=10001:10001/);
    expect(dockerfile).toMatch(/chown\s+-R\s+10001:10001\s+\/home\/node\s+\/workspaces/);
    // The runtime user stays the named `node` account (now 10001:10001).
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it('defines an exec-form anchored pgrep HEALTHCHECK for the runner daemon (DS-0026)', async () => {
    const dockerfile = await dockerfilePromise;
    const healthcheck = dockerfile.match(/HEALTHCHECK[^\n]*\n\s+CMD\s+(.+)\n/);
    expect(healthcheck).not.toBeNull();
    const cmd = healthcheck![1]!;
    // Exec form (JSON array) is required: shell form runs `/bin/sh -c
    // '<pattern>'` and pgrep -f matches that wrapper's own command line,
    // making the check always pass.
    expect(cmd.startsWith('["pgrep", "-f",')).toBe(true);
    // The ^...$-anchored pattern matches only the main daemon
    // (`exec node /app/apps/runner/dist/index.js`) and excludes the
    // --desktop/--memory/--skills-mcp-server helper re-entries.
    expect(cmd).toContain('^(/usr/local/bin/)?node /app/apps/runner/dist/index\\\\.js$');
    // Guard against regressing to a shell-form pgrep check.
    expect(dockerfile).not.toMatch(/^\s*CMD\s+pgrep\b/m);
    const healthcheckIdx = dockerfile.indexOf('HEALTHCHECK');
    const entrypointIdx = dockerfile.indexOf('ENTRYPOINT');
    expect(healthcheckIdx).toBeGreaterThan(-1);
    expect(healthcheckIdx).toBeLessThan(entrypointIdx);
  });

  it('checks the CLI utilities and dotnet-ef work as non-root before ENTRYPOINT', async () => {
    const dockerfile = await dockerfilePromise;
    const userNodeIdx = dockerfile.indexOf('USER node');
    expect(userNodeIdx).toBeGreaterThan(-1);
    const tail = dockerfile.slice(userNodeIdx);
    expect(tail).toMatch(/go version/);
    expect(tail).toMatch(/dotnet\s+--list-sdks/);
    expect(tail).toMatch(/dotnet-ef\s+--version/);
    for (const bin of ['file', 'envsubst', 'psql', 'pg_isready', 'xxd']) {
      expect(tail).toMatch(new RegExp(`\\b${bin}\\b`));
    }
  });
});

describe('runner entrypoint PATH guards', () => {
  it('Dockerfile PATH includes dotnet tools and Go bin directories', async () => {
    const dockerfile = await dockerfilePromise;
    const pathLine = dockerfile
      .split('\n')
      .find((line) => line.includes('PATH="/workspaces/.state/.npm-global/bin'));
    expect(pathLine).toBeDefined();
    expect(pathLine).toContain('/home/node/.dotnet/tools');
    expect(pathLine).toContain('/usr/local/dotnet-tools');
    expect(pathLine).toContain('/usr/local/go/bin');
  });

  it('entrypoint runtime PATH preserves dotnet tools, dotnet-ef, and Go bin', async () => {
    const entrypoint = await entrypointPromise;
    const pathLine = entrypoint
      .split('\n')
      .find((line) => line.startsWith('export PATH="${npm_config_prefix}/bin:'));
    expect(pathLine).toBeDefined();
    expect(pathLine).toContain('${HOME_DIR}/.dotnet/tools');
    expect(pathLine).toContain('/usr/local/dotnet-tools');
    expect(pathLine).toContain('/usr/local/go/bin');
  });

  it('entrypoint .bashrc PATH preserves dotnet tools, dotnet-ef, and Go bin', async () => {
    const entrypoint = await entrypointPromise;
    const bashrcLine = entrypoint
      .split('\n')
      .find((line) => line.includes('.bashrc') && line.includes('export PATH='));
    expect(bashrcLine).toBeDefined();
    expect(bashrcLine).toContain('.dotnet/tools');
    expect(bashrcLine).toContain('/usr/local/dotnet-tools');
    expect(bashrcLine).toContain('/usr/local/go/bin');
  });
});