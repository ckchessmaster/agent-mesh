#!/usr/bin/env node
/**
 * Packages `@agentmesh/runner` into a standalone native executable.
 *
 * Primary mode (`bun`): `bun build --compile` directly from `apps/runner/src/index.ts`.
 * Fallback mode (`sea`): bundles to CJS with `esbuild`, builds a Node 22 SEA blob,
 * and injects it into a `node` binary copy with `postject`.
 *
 * Usage:
 *   node scripts/build-runner-binary.mjs [--target win32-x64] [--mode auto|bun|sea] [--outfile path] [--version x.y.z] [--dry-run]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const runnerDir = path.join(repoRoot, 'apps', 'runner');
const runnerPkg = JSON.parse(
  fs.readFileSync(path.join(runnerDir, 'package.json'), 'utf8'),
);
const defaultRunnerVersion =
  process.env.RUNNER_VERSION?.trim() || String(runnerPkg.version ?? '3.0.0');

const BUN_TARGETS = {
  'win32-x64': 'bun-windows-x64',
  'linux-x64': 'bun-linux-x64',
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64',
};

function parseArgs(argv) {
  const opts = {
    target: 'win32-x64',
    mode: 'auto',
    outfile: '',
    version: defaultRunnerVersion,
    nodeBinary: process.execPath,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--target' && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
    } else if (arg === '--outfile' && argv[i + 1]) {
      opts.outfile = argv[++i];
    } else if (arg.startsWith('--outfile=')) {
      opts.outfile = arg.slice('--outfile='.length);
    } else if (arg === '--version' && argv[i + 1]) {
      opts.version = argv[++i];
    } else if (arg.startsWith('--version=')) {
      opts.version = arg.slice('--version='.length);
    } else if (arg === '--node-binary' && argv[i + 1]) {
      opts.nodeBinary = argv[++i];
    } else if (arg.startsWith('--node-binary=')) {
      opts.nodeBinary = arg.slice('--node-binary='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: build-runner-binary.mjs [--target win32-x64|linux-x64|darwin-arm64|darwin-x64] [--mode auto|bun|sea] [--outfile path] [--version x.y.z] [--node-binary path] [--dry-run]',
      );
      process.exit(0);
    }
  }

  if (!opts.version || !opts.version.trim()) {
    throw new Error('Runner --version must be a non-empty string.');
  }
  opts.version = opts.version.trim();

  if (!BUN_TARGETS[opts.target]) {
    throw new Error(
      `Unsupported --target "${opts.target}". Expected one of: ${Object.keys(BUN_TARGETS).join(', ')}`,
    );
  }
  if (!['auto', 'bun', 'sea'].includes(opts.mode)) {
    throw new Error(`Unsupported --mode "${opts.mode}". Expected auto, bun, or sea.`);
  }
  if (!opts.outfile) {
    const ext = opts.target.startsWith('win32') ? '.exe' : '';
    opts.outfile = path.join(
      runnerDir,
      'dist',
      'bin',
      `agentmesh-runner-${opts.target}${ext}`,
    );
  } else {
    opts.outfile = path.resolve(process.cwd(), opts.outfile);
  }
  return opts;
}

const useWinShell = process.platform === 'win32';

function commandExists(cmd) {
  const probe = spawnSync(cmd, ['--version'], {
    stdio: 'ignore',
    shell: useWinShell,
  });
  return probe.status === 0;
}

function runStep(cmd, args, cwd, dryRun) {
  const useShell = useWinShell && (cmd === 'npm' || cmd === 'npx');
  const formatArg = (arg) =>
    useShell && (/"/.test(arg) || /\s/.test(arg))
      ? `"${arg.replace(/"/g, '\\"')}"`
      : arg;
  const rendered = `${cmd} ${args.map(formatArg).join(' ')}`;
  console.log(`[build-runner-binary] ${dryRun ? '(dry-run) ' : ''}${rendered}`);
  if (dryRun) return;
  const res = spawnSync(cmd, useShell ? args.map(formatArg) : args, {
    cwd,
    stdio: 'inherit',
    shell: useShell,
  });
  if (res.status !== 0) {
    throw new Error(`Command failed with exit code ${res.status ?? 1}: ${rendered}`);
  }
}

function ensureSharedBuilt(opts) {
  if (!opts.dryRun && !fs.existsSync(path.join(repoRoot, 'node_modules', '@agentmesh', 'shared'))) {
    throw new Error(
      'Workspace dependencies are not installed (missing node_modules/@agentmesh/shared). Run "npm ci" from the repository root first.',
    );
  }
  runStep('npm', ['run', 'build', '-w', '@agentmesh/shared'], repoRoot, opts.dryRun);
}

function buildWithBun(opts) {
  ensureSharedBuilt(opts);
  const entry = path.join(runnerDir, 'src', 'index.ts');
  const args = [
    'build',
    entry,
    '--compile',
    `--target=${BUN_TARGETS[opts.target]}`,
    `--outfile=${opts.outfile}`,
    `--define=__AGENTMESH_RUNNER_VERSION__=${JSON.stringify(opts.version)}`,
    '--define=__AGENTMESH_STANDALONE_BINARY__=true',
  ];
  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(opts.outfile), { recursive: true });
  }
  runStep('bun', args, repoRoot, opts.dryRun);
}

function buildWithNodeSea(opts) {
  const isWin = opts.target.startsWith('win32');
  if (isWin && process.platform !== 'win32' && opts.nodeBinary === process.execPath && !opts.dryRun) {
    throw new Error(
      'Node SEA cross-targeting win32-x64 from non-Windows requires --node-binary <path/to/win32/node.exe>',
    );
  }

  const stageDir = path.join(runnerDir, 'dist', 'sea-stage');
  const bundlePath = path.join(stageDir, 'runner.cjs');
  const seaConfigPath = path.join(stageDir, 'sea-config.json');
  const blobPath = path.join(stageDir, 'runner-sea.blob');

  if (!opts.dryRun) {
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(path.dirname(opts.outfile), { recursive: true });
  }

  ensureSharedBuilt(opts);
  runStep(
    'npx',
    [
      'esbuild',
      path.join(runnerDir, 'src', 'index.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      '--target=node22',
      `--outfile=${bundlePath}`,
      `--define:__AGENTMESH_RUNNER_VERSION__=${JSON.stringify(opts.version)}`,
      '--define:__AGENTMESH_STANDALONE_BINARY__=true',
    ],
    repoRoot,
    opts.dryRun,
  );

  const seaConfig = {
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  if (opts.dryRun) {
    console.log(`[build-runner-binary] (dry-run) write ${seaConfigPath}: ${JSON.stringify(seaConfig)}`);
  } else {
    fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2));
  }

  runStep(process.execPath, ['--experimental-sea-config', seaConfigPath], repoRoot, opts.dryRun);

  if (opts.dryRun) {
    console.log(`[build-runner-binary] (dry-run) copy ${opts.nodeBinary} -> ${opts.outfile}`);
  } else {
    fs.copyFileSync(opts.nodeBinary, opts.outfile);
  }

  const postjectArgs = [
    'postject',
    opts.outfile,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ];
  if (opts.target.startsWith('darwin')) {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }
  runStep('npx', postjectArgs, repoRoot, opts.dryRun);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let mode = opts.mode;

  if (mode === 'auto') {
    if (commandExists('bun')) {
      mode = 'bun';
    } else if (commandExists('esbuild') && commandExists('postject')) {
      mode = 'sea';
    } else {
      throw new Error(
        'Neither `bun` nor `esbuild` + `postject` were found in PATH. Install Bun (https://bun.sh) for primary compilation, or install esbuild + postject for Node 22 SEA fallback.',
      );
    }
  }

  console.log(
    `[build-runner-binary] Building @agentmesh/runner v${opts.version} target=${opts.target} mode=${mode} -> ${opts.outfile}`,
  );
  if (mode === 'bun') {
    buildWithBun(opts);
  } else {
    buildWithNodeSea(opts);
  }
  console.log(`[build-runner-binary] Done: ${opts.outfile}`);
}

main();
