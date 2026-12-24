import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createMemoryTurnToken,
  extractBearerTokenFromHeader,
  verifyMemoryTurnToken,
} from './memory-token.js';
import { createStrataProxyToken, verifyStrataProxyToken } from '../strata/strata-proxy-token.js';

const SECRET = 'test-memory-token-secret';

describe('memory turn tokens', () => {
  it('round-trips a signed token payload', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const token = createMemoryTurnToken(
      SECRET,
      { sessionId: 'sess-1', projectId: 'proj-1', turnId: 'turn-1' },
      { nowMs, ttlMs: 60_000 },
    );

    const payload = verifyMemoryTurnToken(SECRET, token, { nowMs: nowMs + 30_000 });
    expect(payload).toEqual({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      turnId: 'turn-1',
      exp: nowMs + 60_000,
    });
  });

  it('supports null projectId for unscoped sessions', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const token = createMemoryTurnToken(
      SECRET,
      { sessionId: 'sess-2', projectId: null, turnId: 'turn-2' },
      { nowMs },
    );
    const payload = verifyMemoryTurnToken(SECRET, token, { nowMs });
    expect(payload?.projectId).toBeNull();
  });

  it('rejects expired tokens', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const token = createMemoryTurnToken(
      SECRET,
      { sessionId: 'sess-1', projectId: null, turnId: 'turn-1' },
      { nowMs, ttlMs: 1_000 },
    );
    expect(verifyMemoryTurnToken(SECRET, token, { nowMs: nowMs + 1_001 })).toBeNull();
    expect(verifyMemoryTurnToken(SECRET, token, { nowMs: nowMs + 999 })).not.toBeNull();
  });

  it('rejects tampered signatures and wrong secrets', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const token = createMemoryTurnToken(
      SECRET,
      { sessionId: 'sess-1', projectId: 'proj-1', turnId: 'turn-1' },
      { nowMs },
    );

    expect(verifyMemoryTurnToken('other-secret', token, { nowMs })).toBeNull();

    const parts = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ sessionId: 'sess-evil', projectId: null, turnId: 'turn-x', exp: nowMs + 60_000 }),
    ).toString('base64url');
    const forgedSignature = createHmac('sha256', SECRET).update(forgedPayload).digest('base64url');
    // Signature is valid for the forged payload but the token was signed for a different payload:
    expect(
      verifyMemoryTurnToken(SECRET, `${parts[0]}.${forgedPayload}.${parts[2]}`, { nowMs }),
    ).toBeNull();
    expect(
      verifyMemoryTurnToken(SECRET, `${parts[0]}.${forgedPayload}.${forgedSignature}`, { nowMs }),
    ).not.toBeNull();
  });

  it('rejects malformed tokens', () => {
    expect(verifyMemoryTurnToken(SECRET, '')).toBeNull();
    expect(verifyMemoryTurnToken(SECRET, 'not-a-token')).toBeNull();
    expect(verifyMemoryTurnToken(SECRET, 'v1.%%%.$bad')).toBeNull();
    expect(verifyMemoryTurnToken(SECRET, 'v2.cGF5bG9hZA.c2ln')).toBeNull();
  });

  it('extracts bearer tokens from Authorization headers', () => {
    expect(extractBearerTokenFromHeader('Bearer abc123')).toBe('abc123');
    expect(extractBearerTokenFromHeader('bearer   abc123  ')).toBe('abc123');
    expect(extractBearerTokenFromHeader('Basic abc123')).toBeNull();
    expect(extractBearerTokenFromHeader(undefined)).toBeNull();
  });

  it('rejects cross-domain replay between memory turn tokens and strata proxy tokens', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    const memToken = createMemoryTurnToken(
      SECRET,
      { sessionId: 'sess-1', projectId: 'proj-1', turnId: 'turn-1' },
      { nowMs },
    );
    const strataToken = createStrataProxyToken(
      SECRET,
      { runnerId: 'r1', instanceId: 'default', sessionId: 'sess-1', turnId: 'turn-1' },
      { nowMs },
    );
    expect(verifyStrataProxyToken(SECRET, memToken, { nowMs })).toBeNull();
    expect(verifyMemoryTurnToken(SECRET, strataToken, { nowMs })).toBeNull();
  });
});