import type { FastifyInstance } from 'fastify';
import type { AuthVerifier } from '../security/auth.js';

export function registerAuthRoutes(app: FastifyInstance, authVerifier: AuthVerifier): void {
  // Public endpoint for SPA bootstrap (OIDC authority & clientId)
  app.get('/api/auth/config', async () => {
    return authVerifier.getPublicAuthConfig();
  });

  // Protected endpoint returning current authenticated identity
  app.get('/api/auth/me', async (request) => {
    return {
      user: request.user ?? null,
    };
  });
}
