import path from 'node:path';
import type { StrataAccessMode } from '../config.js';

export interface BuildOverlayOptions {
  baseConfigPath: string;
  overlayPath: string;
  model: string;
  expectedAccess: StrataAccessMode;
  port: number;
  configuredContextTokens: number | null;
  switchOnRequest: boolean;
  platform?: NodeJS.Platform;
  readFileImpl: (filePath: string) => Promise<string>;
  writeFileImpl: (filePath: string, content: string) => Promise<void>;
}

const MAX_NON_YARN_QWEN_CONTEXT = 262_144;

function updateFlagInArgsArray(args: string[], flagNames: readonly string[], newFlag: string, newValue: string): string[] {
  const out: string[] = [];
  let replaced = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    const matchedExact = flagNames.includes(token);
    const matchedEq = flagNames.some((flag) => token.startsWith(`${flag}=`));
    if (matchedExact) {
      if (!replaced) {
        out.push(newFlag, newValue);
        replaced = true;
      }
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (matchedEq) {
      if (!replaced) {
        out.push(newFlag, newValue);
        replaced = true;
      }
      continue;
    }
    out.push(token);
  }
  if (!replaced) {
    out.push(newFlag, newValue);
  }
  return out;
}

function hasAnyFlag(args: readonly string[], flagNames: readonly string[]): boolean {
  return args.some((token) =>
    flagNames.some((flag) => token === flag || token.startsWith(`${flag}=`)),
  );
}

function shouldInjectYarnScaling(
  obj: Record<string, unknown>,
  model: string,
  contextTokens: number,
  args: readonly string[],
): boolean {
  if (contextTokens <= MAX_NON_YARN_QWEN_CONTEXT) return false;
  if (hasAnyFlag(args, ['--rope-scaling', '--rope-scale'])) return false;
  const family = typeof obj.family === 'string' ? obj.family.toLowerCase() : '';
  const modelLower = model.toLowerCase();
  const modelIdLower = typeof obj.model === 'string' ? obj.model.toLowerCase() : '';
  return (
    family.includes('qwen4') ||
    family.includes('qwen3') ||
    modelLower.includes('qwen4') ||
    modelLower.includes('qwen3') ||
    modelIdLower.includes('qwen4') ||
    modelIdLower.includes('qwen3')
  );
}

/**
 * Generates a runner-owned PolyStrata overlay config JSON in `<stateRoot>`
 * without mutating PolyStrata's own `terminal/strata-<model>.json` files.
 */
export async function buildAndWriteOverlayConfig(
  options: BuildOverlayOptions,
): Promise<{ overlayPath: string; overlay: Record<string, unknown> }> {
  const pathImpl = (options.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
  let baseObj: Record<string, unknown> = {};
  try {
    const raw = await options.readFileImpl(options.baseConfigPath);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      baseObj = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    throw new Error(`Missing or invalid PolyStrata config file at ${options.baseConfigPath}`);
  }

  const host = options.expectedAccess === 'lan' ? '0.0.0.0' : '127.0.0.1';
  const overlay: Record<string, unknown> = {
    ...baseObj,
    host,
    port: options.port,
    switch_on_request: options.switchOnRequest,
    open_browser: false,
  };

  if (options.configuredContextTokens !== null) {
    const rawArgs = baseObj.args;
    const isStringArgs = typeof rawArgs === 'string';
    const tokens = Array.isArray(rawArgs)
      ? rawArgs.filter((v): v is string => typeof v === 'string')
      : isStringArgs
        ? rawArgs.trim().split(/\s+/).filter(Boolean)
        : [];

    const usesCtxSize = hasAnyFlag(tokens, ['--ctx-size']) && !hasAnyFlag(tokens, ['--max-context']);
    const targetFlag = usesCtxSize ? '--ctx-size' : '--max-context';
    const updatedTokens = updateFlagInArgsArray(
      tokens,
      ['--max-context', '--ctx-size'],
      targetFlag,
      String(options.configuredContextTokens),
    );

    if (shouldInjectYarnScaling(baseObj, options.model, options.configuredContextTokens, updatedTokens)) {
      const factor = Number((options.configuredContextTokens / MAX_NON_YARN_QWEN_CONTEXT).toFixed(2));
      updatedTokens.push('--rope-scaling', 'yarn', '--rope-scale', String(factor));
    }

    overlay.args = isStringArgs ? updatedTokens.join(' ') : updatedTokens;
    if ('max_context' in baseObj || 'context_tokens' in baseObj) {
      overlay.max_context = options.configuredContextTokens;
    }
  }

  const resolvedOverlayPath = pathImpl.resolve(options.overlayPath);
  await options.writeFileImpl(resolvedOverlayPath, `${JSON.stringify(overlay, null, 2)}\n`);
  return { overlayPath: resolvedOverlayPath, overlay };
}
