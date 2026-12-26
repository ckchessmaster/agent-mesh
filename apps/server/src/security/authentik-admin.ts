import { randomBytes } from 'node:crypto';
import type { AuthentikGroup } from '@agentmesh/shared';

export interface AuthentikAdminConfig {
  baseUrl?: string;
  apiToken?: string;
  authorizationFlowSlug?: string;
  invalidationFlowSlug?: string;
  signingKeyName?: string;
  propertyMappingNames?: string[];
  fetchFn?: typeof fetch;
}

export interface ProvisionedAuthentikOAuthClient {
  providerId: number;
  appPk: string;
  clientId: string;
  clientSecret: string;
  issuer: string;
}

export interface CreateAuthentikOAuthClientInput {
  name: string;
  slug: string;
  redirectUris: string[];
  allowedGroups?: string[] | null;
}

export interface UpdateAuthentikOAuthClientInput {
  providerId: number | null;
  appPk: string | null;
  name?: string;
  redirectUris?: string[];
  allowedGroups?: string[] | null;
}

export class AuthentikAdminError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthentikAdminError';
  }
}

interface PaginatedResponse<T> {
  results?: T[];
}

function formatRedirectUris(uris: string[]): Array<{ matching_mode: 'strict'; url: string }> {
  return uris.map((url) => ({ matching_mode: 'strict', url: url.trim() }));
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

const DEFAULT_SCOPE_MAPPING_NAMES = [
  'authentik default OAuth Mapping: OpenID \'openid\'',
  'authentik default OAuth Mapping: OpenID \'email\'',
  'authentik default OAuth Mapping: OpenID \'profile\'',
  'authentik default OAuth Mapping: OpenID \'offline_access\'',
];

// Authentik 2026.5+ defaults OAuth2Provider.grant_types to [] on REST API creation,
// which causes /application/o/authorize/ to reject code flows with "Invalid grant_type for provider".
const DEFAULT_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;

export class AuthentikAdminClient {
  private readonly baseUrl: string | null;
  private readonly apiToken: string | null;
  private authorizationFlowSlug: string;
  private invalidationFlowSlug: string;
  private signingKeyName?: string;
  private propertyMappingNames: string[];
  private readonly fetchFn: typeof fetch;

  constructor(config: AuthentikAdminConfig) {
    this.baseUrl = config.baseUrl ? normalizeBaseUrl(config.baseUrl) : null;
    this.apiToken = config.apiToken?.trim() || null;
    this.authorizationFlowSlug =
      config.authorizationFlowSlug?.trim() || 'default-provider-authorization-implicit-consent';
    this.invalidationFlowSlug =
      config.invalidationFlowSlug?.trim() || 'default-provider-invalidation-flow';
    this.signingKeyName = config.signingKeyName?.trim() || undefined;
    this.propertyMappingNames = config.propertyMappingNames ?? [];
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /**
   * Applies live flow/OAuth tuning from the system settings store. Only
   * defined fields are updated; blank strings are ignored so a misconfigured
   * override never wipes a working flow slug.
   */
  updateFlowDefaults(config: {
    authorizationFlowSlug?: string;
    invalidationFlowSlug?: string;
    signingKeyName?: string | null;
    propertyMappingNames?: string[];
  }): void {
    if (config.authorizationFlowSlug?.trim()) {
      this.authorizationFlowSlug = config.authorizationFlowSlug.trim();
    }
    if (config.invalidationFlowSlug?.trim()) {
      this.invalidationFlowSlug = config.invalidationFlowSlug.trim();
    }
    if (config.signingKeyName !== undefined) {
      this.signingKeyName = config.signingKeyName?.trim() || undefined;
    }
    if (Array.isArray(config.propertyMappingNames)) {
      this.propertyMappingNames = config.propertyMappingNames
        .map((name) => name.trim())
        .filter(Boolean);
    }
  }

  /** Snapshot of the current flow/OAuth defaults (diagnostics + tests). */
  getFlowDefaults(): {
    authorizationFlowSlug: string;
    invalidationFlowSlug: string;
    signingKeyName?: string;
    propertyMappingNames: string[];
  } {
    return {
      authorizationFlowSlug: this.authorizationFlowSlug,
      invalidationFlowSlug: this.invalidationFlowSlug,
      signingKeyName: this.signingKeyName,
      propertyMappingNames: [...this.propertyMappingNames],
    };
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.apiToken);
  }

  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  private assertConfigured(): { baseUrl: string; apiToken: string } {
    if (!this.baseUrl || !this.apiToken) {
      throw new AuthentikAdminError(
        503,
        'Authentik Admin API is not configured (set AUTHENTIK_BASE_URL and AUTHENTIK_API_TOKEN).',
      );
    }
    return { baseUrl: this.baseUrl, apiToken: this.apiToken };
  }

  private async request<T>(
    path: string,
    init: RequestInit & { allowNotFound?: boolean } = {},
  ): Promise<T | null> {
    const { baseUrl, apiToken } = this.assertConfigured();
    const { allowNotFound, headers, ...rest } = init;
    const response = await this.fetchFn(`${baseUrl}${path}`, {
      ...rest,
      headers: {
        authorization: `Bearer ${apiToken}`,
        accept: 'application/json',
        ...(rest.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
    });
    if (allowNotFound && response.status === 404) {
      return null;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new AuthentikAdminError(
        response.status >= 500 ? 502 : response.status,
        `Authentik API ${init.method ?? 'GET'} ${path} failed (${response.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      );
    }
    if (response.status === 204) {
      return null;
    }
    return (await response.json()) as T;
  }

  async listGroups(): Promise<AuthentikGroup[]> {
    const data = await this.request<PaginatedResponse<{ pk?: string; name?: string }>>(
      '/api/v3/core/groups/?page_size=200',
    );
    return (data?.results ?? [])
      .filter((g): g is { pk: string; name: string } => typeof g.pk === 'string' && typeof g.name === 'string')
      .map((g) => ({ pk: g.pk, name: g.name }));
  }

  private async resolveFlowPk(slug: string, designation: string): Promise<string> {
    const bySlug = await this.request<PaginatedResponse<{ pk?: string; slug?: string }>>(
      `/api/v3/flows/instances/?slug=${encodeURIComponent(slug)}`,
    );
    const match = bySlug?.results?.find((f) => f.slug === slug && typeof f.pk === 'string');
    if (match?.pk) return match.pk;

    const byDesignation = await this.request<PaginatedResponse<{ pk?: string }>>(
      `/api/v3/flows/instances/?designation=${encodeURIComponent(designation)}&page_size=1`,
    );
    const fallback = byDesignation?.results?.[0]?.pk;
    if (fallback) return fallback;

    throw new AuthentikAdminError(
      502,
      `Could not find Authentik flow "${slug}" (designation: ${designation}).`,
    );
  }

  private async resolveSigningKeyPk(): Promise<string | undefined> {
    const data = await this.request<PaginatedResponse<{ pk?: string; name?: string }>>(
      '/api/v3/crypto/certificatekeypairs/?has_key=true&page_size=100',
    );
    const results = data?.results ?? [];
    if (this.signingKeyName) {
      const named = results.find((k) => k.name === this.signingKeyName);
      if (!named?.pk) {
        throw new AuthentikAdminError(
          502,
          `Could not find Authentik signing key "${this.signingKeyName}".`,
        );
      }
      return named.pk;
    }
    return results.find((k) => typeof k.pk === 'string')?.pk;
  }

  private async resolvePropertyMappingPks(): Promise<string[]> {
    const data = await this.request<
      PaginatedResponse<{ pk?: string; name?: string; managed?: string }>
    >('/api/v3/propertymappings/provider/scope/?page_size=200');
    const results = data?.results ?? [];
    if (this.propertyMappingNames.length > 0) {
      const wanted = new Set(this.propertyMappingNames);
      return results
        .filter((m) => typeof m.pk === 'string' && typeof m.name === 'string' && wanted.has(m.name))
        .map((m) => m.pk!);
    }
    const defaults = results
      .filter(
        (m) =>
          typeof m.pk === 'string' &&
          ((typeof m.name === 'string' && DEFAULT_SCOPE_MAPPING_NAMES.includes(m.name)) ||
            (typeof m.managed === 'string' && m.managed.startsWith('goauthentik.io/providers/oauth2/scope-'))),
      )
      .map((m) => m.pk!);
    return Array.from(new Set(defaults));
  }

  private async reconcileGroupBindings(
    appPk: string,
    allowedGroups: string[] | null | undefined,
  ): Promise<void> {
    const existingData = await this.request<
      PaginatedResponse<{ pk?: string; group?: string | null }>
    >(`/api/v3/policies/bindings/?target=${encodeURIComponent(appPk)}&page_size=200`);
    const existingGroupBindings = (existingData?.results ?? []).filter(
      (b): b is { pk: string; group: string } => typeof b.pk === 'string' && typeof b.group === 'string',
    );

    const desiredNames = new Set((allowedGroups ?? []).map((g) => g.trim()).filter(Boolean));
    const desiredGroupPks = new Set<string>();
    if (desiredNames.size > 0) {
      const groups = await this.listGroups();
      for (const name of desiredNames) {
        const found = groups.find((g) => g.name === name);
        if (!found) {
          throw new AuthentikAdminError(400, `Authentik group "${name}" was not found.`);
        }
        desiredGroupPks.add(found.pk);
      }
    }

    for (const binding of existingGroupBindings) {
      if (!desiredGroupPks.has(binding.group)) {
        await this.request(`/api/v3/policies/bindings/${encodeURIComponent(binding.pk)}/`, {
          method: 'DELETE',
          allowNotFound: true,
        });
      }
    }

    const existingPks = new Set(existingGroupBindings.map((b) => b.group));
    let order = 0;
    for (const groupPk of desiredGroupPks) {
      if (existingPks.has(groupPk)) {
        order += 1;
        continue;
      }
      await this.request('/api/v3/policies/bindings/', {
        method: 'POST',
        body: JSON.stringify({
          target: appPk,
          group: groupPk,
          order,
          enabled: true,
          negate: false,
          timeout: 30,
        }),
      });
      order += 1;
    }
  }

  async createOAuthClient(
    input: CreateAuthentikOAuthClientInput,
  ): Promise<ProvisionedAuthentikOAuthClient> {
    const { baseUrl } = this.assertConfigured();
    const [authorizationFlow, invalidationFlow, signingKey, propertyMappings] = await Promise.all([
      this.resolveFlowPk(this.authorizationFlowSlug, 'authorization'),
      this.resolveFlowPk(this.invalidationFlowSlug, 'invalidation'),
      this.resolveSigningKeyPk(),
      this.resolvePropertyMappingPks(),
    ]);

    let createdProviderId: number | null = null;
    let createdAppPk: string | null = null;
    let createdAppSlug: string | null = null;

    try {
      const provider = await this.request<{
        pk: number;
        client_id: string;
        client_secret: string;
      }>('/api/v3/providers/oauth2/', {
        method: 'POST',
        body: JSON.stringify({
          name: `${input.name} (AgentMesh MCP)`,
          authorization_flow: authorizationFlow,
          invalidation_flow: invalidationFlow,
          client_type: 'confidential',
          grant_types: [...DEFAULT_GRANT_TYPES],
          sub_mode: 'hashed_user_id',
          include_claims_in_id_token: true,
          redirect_uris: formatRedirectUris(input.redirectUris),
          ...(signingKey ? { signing_key: signingKey } : {}),
          ...(propertyMappings.length > 0 ? { property_mappings: propertyMappings } : {}),
        }),
      });
      if (!provider || typeof provider.pk !== 'number' || !provider.client_id || !provider.client_secret) {
        throw new AuthentikAdminError(502, 'Authentik returned an invalid OAuth2 provider response.');
      }
      createdProviderId = provider.pk;

      const app = await this.request<{ pk: string; slug: string }>('/api/v3/core/applications/', {
        method: 'POST',
        body: JSON.stringify({
          name: input.name,
          slug: input.slug,
          provider: provider.pk,
          policy_engine_mode: 'any',
        }),
      });
      if (!app || typeof app.pk !== 'string') {
        throw new AuthentikAdminError(502, 'Authentik returned an invalid application response.');
      }
      createdAppPk = app.pk;
      createdAppSlug = app.slug || input.slug;

      if (input.allowedGroups && input.allowedGroups.length > 0) {
        await this.reconcileGroupBindings(createdAppPk, input.allowedGroups);
      }

      return {
        providerId: provider.pk,
        appPk: createdAppPk,
        clientId: provider.client_id,
        clientSecret: provider.client_secret,
        issuer: `${baseUrl}/application/o/${createdAppSlug}/`,
      };
    } catch (err) {
      // Best-effort rollback so Authentik isn't left with orphaned objects.
      if (createdAppSlug) {
        await this.request(`/api/v3/core/applications/${encodeURIComponent(createdAppSlug)}/`, {
          method: 'DELETE',
          allowNotFound: true,
        }).catch(() => {});
      }
      if (createdProviderId !== null) {
        await this.request(`/api/v3/providers/oauth2/${createdProviderId}/`, {
          method: 'DELETE',
          allowNotFound: true,
        }).catch(() => {});
      }
      throw err;
    }
  }

  async updateOAuthClient(input: UpdateAuthentikOAuthClientInput): Promise<void> {
    if (input.providerId !== null && (input.name !== undefined || input.redirectUris !== undefined)) {
      const patch: Record<string, unknown> = {
        grant_types: [...DEFAULT_GRANT_TYPES],
      };
      if (input.name !== undefined) patch['name'] = `${input.name} (AgentMesh MCP)`;
      if (input.redirectUris !== undefined) patch['redirect_uris'] = formatRedirectUris(input.redirectUris);
      await this.request(`/api/v3/providers/oauth2/${input.providerId}/`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
    }
    if (input.appPk && input.name !== undefined) {
      const appsData = await this.request<PaginatedResponse<{ pk?: string; slug?: string }>>(
        `/api/v3/core/applications/?page_size=200`,
      );
      const found = appsData?.results?.find((a) => a.pk === input.appPk && typeof a.slug === 'string');
      if (found?.slug) {
        await this.request(`/api/v3/core/applications/${encodeURIComponent(found.slug)}/`, {
          method: 'PATCH',
          body: JSON.stringify({ name: input.name }),
        });
      }
    }
    if (input.appPk && input.allowedGroups !== undefined) {
      await this.reconcileGroupBindings(input.appPk, input.allowedGroups);
    }
  }

  async deleteOAuthClient(input: {
    providerId: number | null;
    slug: string;
  }): Promise<void> {
    await this.request(`/api/v3/core/applications/${encodeURIComponent(input.slug)}/`, {
      method: 'DELETE',
      allowNotFound: true,
    });
    if (input.providerId !== null) {
      await this.request(`/api/v3/providers/oauth2/${input.providerId}/`, {
        method: 'DELETE',
        allowNotFound: true,
      });
    }
  }

  /** Fetches the current client_secret live from Authentik without persisting it in AgentMesh. */
  async getOAuthClientSecret(providerId: number): Promise<string> {
    const provider = await this.request<{ client_secret?: string }>(
      `/api/v3/providers/oauth2/${providerId}/`,
    );
    if (!provider || typeof provider.client_secret !== 'string' || !provider.client_secret) {
      throw new AuthentikAdminError(
        502,
        'Authentik did not return a client_secret for this OAuth2 provider.',
      );
    }
    return provider.client_secret;
  }

  /** Rotates the OAuth2 provider client_secret in Authentik and returns the new secret. */
  async regenerateOAuthClientSecret(providerId: number): Promise<string> {
    const newSecret = randomBytes(48).toString('base64url');
    const provider = await this.request<{ client_secret?: string }>(
      `/api/v3/providers/oauth2/${providerId}/`,
      {
        method: 'PATCH',
        body: JSON.stringify({ client_secret: newSecret }),
      },
    );
    if (!provider || typeof provider.client_secret !== 'string' || !provider.client_secret) {
      throw new AuthentikAdminError(
        502,
        'Authentik did not return the regenerated client_secret.',
      );
    }
    return provider.client_secret;
  }
}
