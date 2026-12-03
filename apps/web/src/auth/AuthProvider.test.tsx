import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthSignInScreen,
  buildOidcUserManagerSettings,
  isOidcCallbackLocation,
  oidcUserToAuthenticatedUser,
} from './AuthProvider';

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
});
