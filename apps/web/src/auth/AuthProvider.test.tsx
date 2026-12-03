import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AuthSignInScreen, oidcUserToAuthenticatedUser } from './AuthProvider';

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
});
