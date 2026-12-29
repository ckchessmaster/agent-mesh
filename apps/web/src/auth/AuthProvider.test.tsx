import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  AuthSignInScreen,
  buildOidcUserManagerSettings,
  isOidcCallbackLocation,
  oidcUserToAuthenticatedUser,
  pendingRetryFromRefreshFailure,
  preservedOidcTokenAfterRefreshFailure,
  shouldClearSessionAfterRefreshFailure,
  shouldPreserveOidcLogin,
} from './AuthProvider';

const oidcConfig = {
  authEnabled: true,
  oidcEnabled: true,
  oidcAuthority: 'https://auth.example.com/application/o/agent-mesh/',
  oidcClientId: 'agentmesh-web',
  staticApiKeyEnabled: false,
  devBypass: false,
};

describe('AuthProvider helpers', () => {
  it('maps OIDC user profile claims into AuthenticatedUser', () => {
    expect(
      oidcUserToAuthenticatedUser({
        profile: {
          sub: 'user-123',
          name: 'Chris Kingdon',
          preferred_username: 'ckingdon',
          email: 'chris@example.com',
        },
      }),
    ).toEqual({
      subject: 'user-123',
      authMethod: 'oidc_jwt',
      name: 'Chris Kingdon',
      email: 'chris@example.com',
    });

    expect(
      oidcUserToAuthenticatedUser({
        profile: {
          sub: 'user-456',
          preferred_username: 'fallback-user',
        },
      }),
    ).toEqual({
      subject: 'user-456',
      authMethod: 'oidc_jwt',
      name: 'fallback-user',
      email: undefined,
    });
  });

  it('renders AuthSignInScreen with OIDC button, API key form, and auth error message', () => {
    const html = renderToStaticMarkup(
      <AuthSignInScreen
        config={{
          authEnabled: true,
          oidcEnabled: true,
          oidcAuthority: 'https://auth.example.com/application/o/agent-mesh/',
          oidcClientId: 'agentmesh-web',
          staticApiKeyEnabled: true,
          devBypass: false,
        }}
        authError="Your session has expired. Please sign in again."
        onOidcSignIn={vi.fn(async () => {})}
        onApiKeySignIn={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Continue with Authentik SSO');
    expect(html).toContain('Sign in with API Key');
    expect(html).toContain('Your session has expired. Please sign in again.');
  });

  it('requests offline_access and configures silent_redirect_uri for OIDC renewal', () => {
    const settings = buildOidcUserManagerSettings(
      {
        oidcAuthority: 'https://auth.example.com/application/o/agent-mesh/',
        oidcClientId: 'agentmesh-web',
      },
      'https://agents.example.com',
    );

    expect(settings.scope).toBe('openid profile email offline_access');
    expect(settings.redirect_uri).toBe('https://agents.example.com/auth/callback');
    expect(settings.silent_redirect_uri).toBe('https://agents.example.com/auth/callback');
    expect(settings.automaticSilentRenew).toBe(true);

    expect(isOidcCallbackLocation('/auth/callback', '?code=abc&state=xyz')).toBe(true);
    expect(isOidcCallbackLocation('/auth/callback', '?error=login_required&state=xyz')).toBe(true);
    expect(isOidcCallbackLocation('/', '?session=123')).toBe(false);
  });

  it('preserves the OIDC login only on 429 with an access token in hand', () => {
    const rateLimited = new ApiError(429, 'Too many failed authentication attempts.', 'too_many_requests', 30);

    // 429 + fresh token -> preserve (offer retry instead of wiping the login).
    expect(shouldPreserveOidcLogin(rateLimited, true)).toBe(true);
    // 429 without a token -> nothing to preserve.
    expect(shouldPreserveOidcLogin(rateLimited, false)).toBe(false);
    // 401 (server rejected the token) and other failures -> wipe as before.
    expect(shouldPreserveOidcLogin(new ApiError(401, 'Unauthorized'), true)).toBe(false);
    expect(shouldPreserveOidcLogin(new Error('network down'), true)).toBe(false);
    expect(shouldPreserveOidcLogin(undefined, true)).toBe(false);
  });

  it('renders the Retry connection button with countdown when a 429 left a pending OIDC retry', () => {
    const html = renderToStaticMarkup(
      <AuthSignInScreen
        config={oidcConfig}
        authError="Signed in with Authentik, but the server is temporarily rate-limiting requests."
        pendingOidcRetry={{ retryAfterSec: 30, startedAtMs: Date.now() - 5_000 }}
        onOidcSignIn={vi.fn(async () => {})}
        onApiKeySignIn={vi.fn(async () => {})}
        onRetryOidc={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Retry connection');
    // 30s window minus the 5s already elapsed -> ~25s remaining.
    expect(html).toMatch(/Retry connection \(\d+s\)/);
    expect(html).toContain('Continue with Authentik SSO');
  });

  it('renders Retry connection without a countdown when Retry-After is unknown', () => {
    const html = renderToStaticMarkup(
      <AuthSignInScreen
        config={oidcConfig}
        authError="Signed in with Authentik, but the server is temporarily rate-limiting requests."
        pendingOidcRetry={{ startedAtMs: Date.now() }}
        onOidcSignIn={vi.fn(async () => {})}
        onApiKeySignIn={vi.fn(async () => {})}
        onRetryOidc={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Retry connection');
    expect(html).not.toMatch(/Retry connection \(\d+s\)/);
  });

  it('raises a pending-retry notice only for 429 refresh failures and clears stale ones otherwise', () => {
    // 429 keeps/raises the manual-retry notice (with Retry-After when present).
    const rateLimited = new ApiError(
      429,
      'Too many failed authentication attempts.',
      'too_many_requests',
      30,
    );
    const notice = pendingRetryFromRefreshFailure(rateLimited);
    expect(notice).not.toBeNull();
    expect(notice?.retryAfterSec).toBe(30);
    expect(typeof notice?.startedAtMs).toBe('number');

    // Any other failure must CLEAR a stale notice: otherwise a transient 429
    // from minutes ago would permanently suppress genuine session wipes
    // (setUnauthorizedHandler / onAccessTokenExpired consult this state).
    expect(pendingRetryFromRefreshFailure(new ApiError(401, 'Unauthorized'))).toBeNull();
    expect(pendingRetryFromRefreshFailure(new ApiError(500, 'boom'))).toBeNull();
    expect(pendingRetryFromRefreshFailure(new ApiError(429, 'no retry-after'))).toMatchObject({
      retryAfterSec: undefined,
    });
    expect(pendingRetryFromRefreshFailure(new Error('network down'))).toBeNull();
    expect(pendingRetryFromRefreshFailure(undefined)).toBeNull();
  });

  it('wipes the session only after a genuine (non-rate-limited) refresh failure', () => {
    const pending = { startedAtMs: Date.now() };

    // A successful refresh never wipes, notice or no notice.
    expect(shouldClearSessionAfterRefreshFailure(true, null)).toBe(false);
    expect(shouldClearSessionAfterRefreshFailure(true, pending)).toBe(false);

    // Failed refresh with a live 429 notice preserves the login so the Retry
    // button stays meaningful (no dead button, no wiped token).
    expect(shouldClearSessionAfterRefreshFailure(false, pending)).toBe(false);

    // Failed refresh with no notice (real expiry / rejection) wipes.
    expect(shouldClearSessionAfterRefreshFailure(false, null)).toBe(true);
  });

  it('preserves the refreshed token over the stored snapshot on 429 refresh failures', () => {
    // refreshOidcSession stores a freshly renewed token via signinSilent()
    // BEFORE its verification getMe call can hit the 429, so the current
    // (renewed) token must win over the pre-refresh snapshot.
    expect(
      preservedOidcTokenAfterRefreshFailure('renewed-token', 'expired-snapshot'),
    ).toBe('renewed-token');
    expect(
      preservedOidcTokenAfterRefreshFailure('fresh-token', 'rejected-token'),
    ).toBe('fresh-token');
    // Nothing renewed yet: fall back to the stored snapshot.
    expect(preservedOidcTokenAfterRefreshFailure(null, 'expired-snapshot')).toBe(
      'expired-snapshot',
    );
    // Empty-string current token is treated as "nothing renewed".
    expect(preservedOidcTokenAfterRefreshFailure('', 'stored')).toBe('stored');
    expect(preservedOidcTokenAfterRefreshFailure(null, null)).toBeNull();
  });

  it('expired-user bootstrap 429: preserves login and retries with the renewed token', () => {
    // Refresh failed while rate-limiting after signinSilent() renewed the
    // token: must NOT wipe, and Retry must verify the renewed token.
    const pending = pendingRetryFromRefreshFailure(
      new ApiError(429, 'Too many failed authentication attempts.', 'too_many_requests', 20),
    );
    expect(pending).not.toBeNull();
    expect(shouldClearSessionAfterRefreshFailure(false, pending)).toBe(false);
    expect(
      preservedOidcTokenAfterRefreshFailure('renewed-token', 'expired-snapshot'),
    ).toBe('renewed-token');

    // A genuine (non-429) refresh failure still wipes, as before.
    expect(pendingRetryFromRefreshFailure(new ApiError(401, 'rejected'))).toBeNull();
    expect(shouldClearSessionAfterRefreshFailure(false, null)).toBe(true);
  });

  it('non-expired bootstrap 401->429: keeps the preserved session instead of wiping', () => {
    // /api/auth/me returned 401, the silent renewal stored a fresh token, and
    // the renewal's verification getMe then hit the 429 lockout: the session
    // must be preserved (no clearAuthSession) with the fresh token retained.
    const pending = pendingRetryFromRefreshFailure(new ApiError(429, 'rate limited'));
    expect(pending).not.toBeNull();
    expect(shouldClearSessionAfterRefreshFailure(false, pending)).toBe(false);
    expect(
      preservedOidcTokenAfterRefreshFailure('fresh-token', 'rejected-snapshot'),
    ).toBe('fresh-token');
  });

  it('omits the Retry connection button when no pending OIDC retry is active', () => {
    const html = renderToStaticMarkup(
      <AuthSignInScreen
        config={oidcConfig}
        authError={null}
        pendingOidcRetry={null}
        onOidcSignIn={vi.fn(async () => {})}
        onApiKeySignIn={vi.fn(async () => {})}
        onRetryOidc={vi.fn(async () => {})}
      />,
    );

    expect(html).not.toContain('Retry connection');
    expect(html).toContain('Continue with Authentik SSO');
  });
});
