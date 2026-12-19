import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { StrataExportFileEntry } from '@agentmesh/shared';
import { isSubpathStrictlyInside, isValidPolyStrataModelId } from './polystrata-installer.js';

export interface ResolvedExportFile {
  entry: StrataExportFileEntry;
  absolutePath: string;
}

export interface ExportManifest {
  model: string;
  sourceDataDir: string;
  totalBytes: number;
  files: ResolvedExportFile[];
}

export interface ActiveExportSession {
  exportId: string;
  port: number;
  token: string;
  manifest: ExportManifest;
  server: http.Server;
  idleTimer: NodeJS.Timeout;
  close: () => Promise<void>;
}

const DEFAULT_EXPORT_IDLE_TTL_MS = 30 * 60_000;

export function extractCandidatePathsFromConfig(obj: Record<string, unknown>): string[] {
  const candidates: string[] = [];
  const collectValue = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) candidates.push(trimmed);
    } else if (Array.isArray(val)) {
      for (const item of val) collectValue(item);
    } else if (val && typeof val === 'object') {
      for (const nested of Object.values(val as Record<string, unknown>)) {
        collectValue(nested);
      }
    }
  };

  for (const [key, value] of Object.entries(obj)) {
    if (key === 'args' || key === 'args_written' || key === 'args_derived' || key === 'user_args') {
      if (typeof value === 'string') {
        for (const tok of value.trim().split(/\s+/)) {
          if (!tok) continue;
          const eqIdx = tok.indexOf('=');
          if (tok.startsWith('-') && eqIdx > 0) {
            candidates.push(tok.slice(eqIdx + 1));
          } else if (!tok.startsWith('-')) {
            candidates.push(tok);
          }
        }
      } else {
        collectValue(value);
      }
      continue;
    }
    collectValue(value);
  }
  return candidates;
}

const GGUF_SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})(\.gguf)$/i;

/**
 * If `filePath` is a sharded GGUF filename (`*-NNNNN-of-MMMMM.gguf`), returns
 * all expected sibling shard paths `00001..MMMMM` in the same directory.
 * Otherwise returns `[filePath]`.
 */
export function expandGgufShardPaths(
  filePath: string,
  pathImpl: typeof path.posix = path.posix,
): string[] {
  const base = pathImpl.basename(filePath);
  const match = GGUF_SHARD_RE.exec(base);
  if (!match) return [filePath];
  const prefix = match[1]!;
  const totalStr = match[3]!;
  const ext = match[4]!;
  const totalShards = Number.parseInt(totalStr, 10);
  if (!Number.isInteger(totalShards) || totalShards <= 1 || totalShards > 99999) {
    return [filePath];
  }
  const dir = pathImpl.dirname(filePath);
  const shards: string[] = [];
  for (let i = 1; i <= totalShards; i += 1) {
    const idxStr = String(i).padStart(5, '0');
    shards.push(pathImpl.join(dir, `${prefix}-${idxStr}-of-${totalStr}${ext}`));
  }
  return shards;
}

async function walkFilesRecursive(
  dirPath: string,
  pathImpl: typeof path.posix,
): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = pathImpl.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFilesRecursive(full, pathImpl)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Inspects `<terminalDir>/strata-<model>.json` and collects all config + model
 * data files inside `dataDir` that belong to `model`.
 */
export async function collectModelExportFiles(options: {
  terminalDir: string;
  dataDir: string;
  model: string;
  platform?: NodeJS.Platform;
}): Promise<ExportManifest> {
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  if (!isValidPolyStrataModelId(options.model)) {
    throw new Error(`Invalid PolyStrata model name "${options.model}"`);
  }

  const configName = `strata-${options.model}.json`;
  const configPath = pathImpl.join(options.terminalDir, configName);
  let rawConfig: string;
  try {
    rawConfig = await fs.readFile(configPath, 'utf8');
  } catch {
    throw new Error(`Model "${options.model}" is not installed on this runner (missing ${configName})`);
  }

  let parsedConfig: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawConfig);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Config is not a JSON object');
    }
    parsedConfig = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Invalid config JSON for model "${options.model}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const resolvedDataDir = pathImpl.resolve(options.dataDir);
  const files: ResolvedExportFile[] = [];
  const seenRel = new Set<string>();
  let totalBytes = 0;

  const addFile = async (kind: 'config' | 'data', absPath: string, relativePath: string) => {
    const normKey = `${kind}:${platform === 'win32' ? relativePath.toLowerCase() : relativePath}`;
    if (seenRel.has(normKey)) return;
    const st = await fs.stat(absPath);
    if (!st.isFile()) return;
    seenRel.add(normKey);
    const id = `${kind}:${files.length}`;
    files.push({
      entry: {
        id,
        kind,
        relativePath: relativePath.replace(/\\/g, '/'),
        sizeBytes: st.size,
      },
      absolutePath: absPath,
    });
    totalBytes += st.size;
  };

  await addFile('config', configPath, configName);

  const sharedSettingsName = `strata-${options.model}.shared-settings.json`;
  const sharedSettingsPath = pathImpl.join(options.terminalDir, sharedSettingsName);
  try {
    const st = await fs.stat(sharedSettingsPath);
    if (st.isFile()) {
      await addFile('config', sharedSettingsPath, sharedSettingsName);
    }
  } catch {
    // optional
  }

  const candidatePaths = extractCandidatePathsFromConfig(parsedConfig);
  for (const candidate of candidatePaths) {
    if (!pathImpl.isAbsolute(candidate)) continue;
    const resolved = pathImpl.resolve(candidate);
    if (!isSubpathStrictlyInside(resolvedDataDir, resolved, platform)) {
      continue;
    }
    let st: fsSync.Stats;
    try {
      st = await fs.lstat(resolved);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      const shardPaths = expandGgufShardPaths(resolved, pathImpl);
      if (shardPaths.length > 1) {
        const missingShards: string[] = [];
        for (const shardPath of shardPaths) {
          if (!isSubpathStrictlyInside(resolvedDataDir, shardPath, platform)) continue;
          try {
            const shardStat = await fs.lstat(shardPath);
            if (shardStat.isSymbolicLink() || !shardStat.isFile()) {
              missingShards.push(pathImpl.basename(shardPath));
              continue;
            }
            const rel = pathImpl.relative(resolvedDataDir, shardPath);
            await addFile('data', shardPath, rel);
          } catch {
            missingShards.push(pathImpl.basename(shardPath));
          }
        }
        if (missingShards.length > 0) {
          throw new Error(
            `Cannot export model "${options.model}": missing GGUF shard(s): ${missingShards.join(', ')}`,
          );
        }
      } else {
        const rel = pathImpl.relative(resolvedDataDir, resolved);
        await addFile('data', resolved, rel);
      }
    } else if (st.isDirectory()) {
      const nested = await walkFilesRecursive(resolved, pathImpl);
      for (const filePath of nested) {
        if (!isSubpathStrictlyInside(resolvedDataDir, filePath, platform)) continue;
        const rel = pathImpl.relative(resolvedDataDir, filePath);
        await addFile('data', filePath, rel);
      }
    }
  }

  if (files.filter((f) => f.entry.kind === 'data').length === 0) {
    throw new Error(
      `No model weight files inside ${resolvedDataDir} were referenced by ${configName}`,
    );
  }

  return {
    model: options.model,
    sourceDataDir: resolvedDataDir,
    totalBytes,
    files,
  };
}

/**
 * Rewrites occurrences of `sourceDataDir` inside a JSON config string (both
 * native and forward-slash forms) to `targetDataDir`.
 */
export function rewriteConfigDataDir(
  rawJson: string,
  sourceDataDir: string,
  targetDataDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const srcNorm = pathImpl.resolve(sourceDataDir);
  const dstNorm = pathImpl.resolve(targetDataDir);
  if (srcNorm === dstNorm) return rawJson;

  const replacePrefix = (input: string): string => {
    const srcVariants = Array.from(
      new Set([srcNorm, srcNorm.replace(/\\/g, '/'), srcNorm.replace(/\//g, '\\')]),
    );
    for (const variant of srcVariants) {
      if (platform === 'win32') {
        if (input.toLowerCase().startsWith(variant.toLowerCase())) {
          const rest = input.slice(variant.length);
          const sep = variant.includes('/') && !variant.includes('\\') ? '/' : '\\';
          const dstVariant = sep === '/' ? dstNorm.replace(/\\/g, '/') : dstNorm.replace(/\//g, '\\');
          return dstVariant + rest;
        }
      } else if (input.startsWith(variant)) {
        return dstNorm + input.slice(variant.length);
      }
    }
    return input;
  };

  const visit = (val: unknown): unknown => {
    if (typeof val === 'string') {
      if (val.includes(' ') && val.includes('--')) {
        return val
          .split(/\s+/)
          .map((tok) => replacePrefix(tok))
          .join(' ');
      }
      return replacePrefix(val);
    }
    if (Array.isArray(val)) {
      return val.map(visit);
    }
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = visit(v);
      }
      return out;
    }
    return val;
  };

  try {
    const parsed = JSON.parse(rawJson);
    return `${JSON.stringify(visit(parsed), null, 2)}\n`;
  } catch {
    return rawJson;
  }
}

function bearerTokenMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return false;
  const provided = Buffer.from(match[1].trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Manages ephemeral, token-protected HTTP export servers on the source runner
 * so peer runners on the LAN can stream model files directly.
 */
export class PolyStrataExportManager {
  private readonly sessions = new Map<string, ActiveExportSession>();
  private readonly idleTtlMs: number;

  constructor(options: { idleTtlMs?: number } = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_EXPORT_IDLE_TTL_MS;
  }

  async createExportSession(manifest: ExportManifest): Promise<ActiveExportSession> {
    const exportId = randomUUID();
    const token = randomBytes(32).toString('hex');
    const fileMap = new Map<string, ResolvedExportFile>(
      manifest.files.map((f) => [f.entry.id, f]),
    );

    const server = http.createServer((req, res) => {
      refreshTimer();
      if (!bearerTokenMatches(req.headers.authorization, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, model: manifest.model }));
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: manifest.model,
            sourceDataDir: manifest.sourceDataDir,
            totalBytes: manifest.totalBytes,
            files: manifest.files.map((f) => f.entry),
          }),
        );
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/file') {
        const fileId = reqUrl.searchParams.get('id') ?? '';
        const target = fileMap.get(fileId);
        if (!target) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(target.entry.sizeBytes),
        });
        const stream = fsSync.createReadStream(target.absolutePath);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
          }
          res.destroy();
        });
        req.on('close', () => {
          stream.destroy();
        });
        stream.pipe(res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral PolyStrata export port');
    }

    const close = async () => {
      const existing = this.sessions.get(exportId);
      if (!existing) return;
      this.sessions.delete(exportId);
      clearTimeout(existing.idleTimer);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    };

    const refreshTimer = () => {
      const existing = this.sessions.get(exportId);
      if (!existing) return;
      clearTimeout(existing.idleTimer);
      existing.idleTimer = setTimeout(() => {
        void close();
      }, this.idleTtlMs);
      existing.idleTimer.unref?.();
    };

    const idleTimer = setTimeout(() => {
      void close();
    }, this.idleTtlMs);
    idleTimer.unref?.();

    const session: ActiveExportSession = {
      exportId,
      port: address.port,
      token,
      manifest,
      server,
      idleTimer,
      close,
    };
    this.sessions.set(exportId, session);
    return session;
  }

  async closeExportSession(exportId: string): Promise<boolean> {
    const session = this.sessions.get(exportId);
    if (!session) return false;
    await session.close();
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all(Array.from(this.sessions.values()).map((s) => s.close()));
  }
}
