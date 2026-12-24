import { createHmac, timingSafeEqual } from 'node:crypto';
import { THINKING_LEVELS } from '@agentmesh/shared';
import type { ThinkingLevel } from '@agentmesh/shared';

export interface StrataProxyTokenPayload {
  typ?: 'strata_proxy';
  runnerId: string;
  instanceId: string;
  sessionId: string | null;
  turnId: string | null;
  /**
   * Provider-configured thinking / reasoning effort for this turn. The proxy
   * injects or normalizes it on tunneled inference requests; absent means
   * "leave the harness's own setting untouched".
   */
  thinkingLevel: ThinkingLevel | null;
  /** Expiration as epoch milliseconds. */
  exp: number;
}

const TOKEN_VERSION = 'v1';

function toSecretBuffer(secret: string | Buffer): Buffer {
  return typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
}

function sign(secret: string | Buffer, payloadB64: string): string {
  return createHmac('sha256', toSecretBuffer(secret)).update(payloadB64).digest('base64url');
}

/**
 * Issues a short-lived HMAC-SHA256 token scoped to one Strata inference
 * proxy target `{ runnerId, instanceId, sessionId, turnId, exp }`. The
 * executing runner's agent CLI presents this token (never a real model API
 * key) as the bearer credential against `/api/strata/proxy/*`.
 */
export function createStrataProxyToken(
  secret: string | Buffer,
  payload: Omit<StrataProxyTokenPayload, 'exp' | 'thinkingLevel'> & {
    exp?: number;
    thinkingLevel?: ThinkingLevel | null;
  },
  options: { nowMs?: number; ttlMs?: number } = {},
): string {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? 4 * 60 * 60 * 1000;
  const full: StrataProxyTokenPayload = {
    typ: 'strata_proxy',
    runnerId: payload.runnerId,
    instanceId: payload.instanceId,
    sessionId: payload.sessionId,
    turnId: payload.turnId,
    thinkingLevel: payload.thinkingLevel ?? null,
    exp: payload.exp ?? nowMs + ttlMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  return `${TOKEN_VERSION}.${payloadB64}.${sign(secret, payloadB64)}`;
}

/**
 * Verifies a Strata proxy token signature + expiration. Returns the decoded
 * payload or `null` when malformed, tampered with, or expired.
 */
export function verifyStrataProxyToken(
  secret: string | Buffer,
  token: string,
  options: { nowMs?: number } = {},
): StrataProxyTokenPayload | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [version, payloadB64, signature] = parts as [string, string, string];
  if (version !== TOKEN_VERSION || !payloadB64 || !signature) return null;

  const expected = sign(secret, payloadB64);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signature, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return null;
  if (!timingSafeEqual(expectedBuf, providedBuf)) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object') return null;

  const payload = decoded as Partial<StrataProxyTokenPayload>;
  if (payload.typ !== undefined && payload.typ !== 'strata_proxy') {
    return null;
  }
  if (
    typeof payload.runnerId !== 'string' ||
    typeof payload.instanceId !== 'string' ||
    typeof payload.exp !== 'number' ||
    (payload.sessionId !== null && payload.sessionId !== undefined && typeof payload.sessionId !== 'string') ||
    (payload.turnId !== null && payload.turnId !== undefined && typeof payload.turnId !== 'string') ||
    (payload.thinkingLevel !== null &&
      payload.thinkingLevel !== undefined &&
      typeof payload.thinkingLevel !== 'string')
  ) {
    return null;
  }

  const nowMs = options.nowMs ?? Date.now();
  if (payload.exp <= nowMs) return null;

  return {
    runnerId: payload.runnerId,
    instanceId: payload.instanceId,
    sessionId: payload.sessionId ?? null,
    turnId: payload.turnId ?? null,
    // Legacy tokens issued before thinking-level support omit the claim.
    thinkingLevel:
      typeof payload.thinkingLevel === 'string' &&
      (THINKING_LEVELS as readonly string[]).includes(payload.thinkingLevel)
        ? (payload.thinkingLevel as ThinkingLevel)
        : null,
    exp: payload.exp,
  };
}
