import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Regression guard for PR #254 review feedback: npm does not always hoist
 * workspace dependencies into the root node_modules (drizzle-orm@0.45.4 is
 * nested under apps/server/node_modules in package-lock.json). The runtime
 * Docker images must therefore copy every workspace's node_modules dir that
 * ships in the image, or the container crashes at startup with
 * ERR_MODULE_NOT_FOUND.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const lock = JSON.parse(readFileSync(resolve(repoRoot, 'package-lock.json'), 'utf8')) as {
  packages: Record<string, unknown>;
};

const serverDockerfile = readFileSync(resolve(repoRoot, 'deploy/docker/Dockerfile.server'), 'utf8');
const runnerDockerfile = readFileSync(resolve(repoRoot, 'deploy/docker/Dockerfile.runner'), 'utf8');

const WORKSPACES = ['packages/shared', 'apps/server', 'apps/runner', 'apps/web'] as const;

/** Workspaces whose packages are nested (non-hoisted) in package-lock.json. */
function workspacesWithNestedNodeModules(): Set<string> {
  const out = new Set<string>();
  for (const key of Object.keys(lock.packages)) {
    if (key.startsWith('node_modules/')) continue;
    const idx = key.indexOf('/node_modules');
    if (idx > 0) out.add(key.slice(0, idx));
  }
  return out;
}

/** All `/app/...` source tokens across COPY instructions in a Dockerfile. */
function appCopySources(dockerfile: string): string[] {
  const tokens: string[] = [];
  for (const line of dockerfile.split('\n')) {
    if (!line.startsWith('COPY')) continue;
    for (const token of line.split(/\s+/)) {
      if (token.startsWith('/app/')) tokens.push(token);
    }
  }
  return tokens;
}

/** Workspaces whose package.json is copied into the runtime image. */
function includedWorkspaces(dockerfile: string): string[] {
  return WORKSPACES.filter((ws) => dockerfile.includes(`/app/${ws}/package.json`));
}

describe('package-lock.json nested node_modules layout', () => {
  it('has at least one workspace with nested (non-hoisted) dependencies', () => {
    // drizzle-orm@0.45.4 lives under apps/server/node_modules, not root.
    expect(workspacesWithNestedNodeModules().has('apps/server')).toBe(true);
  });

  it('hoists a single shared copy of zod to root node_modules so instanceof ZodError works across workspaces', () => {
    const zodEntries = Object.keys(lock.packages).filter(
      (key) => key === 'node_modules/zod' || key.endsWith('/node_modules/zod'),
    );
    expect(zodEntries).toEqual(['node_modules/zod']);
  });
});

describe.each([
  ['Dockerfile.server', serverDockerfile],
  ['Dockerfile.runner', runnerDockerfile],
])('%s copies every shipped workspace node_modules', (_name, dockerfile) => {
  const copySources = appCopySources(dockerfile);

  it('copies the root node_modules into the runtime image', () => {
    expect(copySources).toContain('/app/node_modules');
  });

  it.each(WORKSPACES)('covers workspace %s', (ws) => {
    if (!includedWorkspaces(dockerfile).includes(ws)) return; // workspace not shipped in this image
    // 1. The workspace's own node_modules dir must be copied (nested deps).
    expect(copySources).toContain(`/app/${ws}/node_modules`);
    // 2. The builder must guarantee the dir exists (mkdir -p) so the COPY
    //    still succeeds when npm hoists everything to the root node_modules.
    expect(dockerfile).toMatch(new RegExp(`mkdir -p[^\\n]*${ws.split('/').join('\\/')}\\/node_modules`));
  });
});