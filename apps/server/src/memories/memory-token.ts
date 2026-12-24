import { createHmac, timingSafeEqual } from 'node:crypto';

export interface MemoryTurnTokenPayload {
  typ?: 'memory_turn';
  sessionId: string;
  projectId: string | null;
  turnId: string;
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
 * Issues a short-lived HMAC-SHA256 token scoped to a single turn
 * `{ sessionId, projectId, turnId, exp }`. The runner's `agentmesh-memory`
 * MCP subprocess presents this token (never the user API key or runner
 * master secret) when calling `/api/runner/memories/*`.
 */
export function createMemoryTurnToken(
  secret: string | Buffer,
  payload: Omit<MemoryTurnTokenPayload, 'exp'> & { exp?: number },
  options: { nowMs?: number; ttlMs?: number } = {},
): string {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? 2 * 60 * 60 * 1000;
  const full: MemoryTurnTokenPayload = {
    typ: 'memory_turn',
    sessionId: payload.sessionId,
    projectId: payload.projectId,
    turnId: payload.turnId,
    exp: payload.exp ?? nowMs + ttlMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  return `${TOKEN_VERSION}.${payloadB64}.${sign(secret, payloadB64)}`;
}

/**
 * Verifies a memory turn token signature + expiration. Returns the decoded
 * payload or `null` when the token is malformed, tampered with, or expired.
 */
export function verifyMemoryTurnToken(
  secret: string | Buffer,
  token: string,
  options: { nowMs?: number } = {},
): MemoryTurnTokenPayload | null {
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

  const payload = decoded as Partial<MemoryTurnTokenPayload>;
  if (payload.typ !== undefined && payload.typ !== 'memory_turn') {
    return null;
  }
  if (
    typeof payload.sessionId !== 'string' ||
    typeof payload.turnId !== 'string' ||
    typeof payload.exp !== 'number' ||
    (payload.projectId !== null && typeof payload.projectId !== 'string')
  ) {
    return null;
  }

  const nowMs = options.nowMs ?? Date.now();
  if (payload.exp <= nowMs) return null;

  return {
    sessionId: payload.sessionId,
    projectId: payload.projectId ?? null,
    turnId: payload.turnId,
    exp: payload.exp,
  };
}

/** Extracts a bearer token from an `Authorization` header value. */
export function extractBearerTokenFromHeader(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}