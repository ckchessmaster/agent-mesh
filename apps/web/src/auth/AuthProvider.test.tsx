import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  AuthSignInScreen,
  buildOidcUserManagerSettings,
  isOidcCallbackLocation,
  oidcUserToAuthenticatedUser,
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
