import { z } from 'zod';

/**
 * Prefix for external OpenAI-compatible API keys (`am_...`). Distinct from
 * runner tokens (`amr_...`): API keys authenticate external apps against the
 * `/v1/*` OpenAI-compatible endpoints and are scoped/revoked independently.
 */
export const API_KEY_PREFIX = 'am_';

export const ApiKeySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Display-safe prefix of the raw key (full key is shown exactly once at creation). */
  keyPrefix: z.string().min(1),
  enabled: z.boolean(),
  /** `null` = unrestricted; otherwise only these provider account ids may be used via `/v1/*`. */
  allowedProviderIds: z.array(z.string().min(1)).max(64).nullable(),
  /** `null` = unrestricted; otherwise only these raw model ids may be requested via `/v1/*`. */
  allowedModels: z.array(z.string().min(1)).max(256).nullable(),
  lastUsedAt: z.string().datetime().nullable(),
  /** Non-null once the key has been revoked; revoked keys never authenticate. */
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const CreateApiKeyInputSchema = z.object({
  name: z.string().trim().min(1, 'Key name is required').max(80),
  /** Defaults to true when omitted. */
  enabled: z.boolean().optional(),
  allowedProviderIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  allowedModels: z
    .array(z.string().trim().min(1).max(256))
    .max(256)
    .nullable()
    .optional(),
});
export type CreateApiKeyInput = z.infer<typeof CreateApiKeyInputSchema>;

/**
 * Partial update for an API key. Passing `null` for a scope field clears it
 * back to unrestricted. `revoked: true` sets `revokedAt` (revoking is
 * one-way; a revoked key cannot be re-enabled).
 */
export const UpdateApiKeyInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  allowedProviderIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  allowedModels: z
    .array(z.string().trim().min(1).max(256))
    .max(256)
    .nullable()
    .optional(),
  revoked: z.boolean().optional(),
});
export type UpdateApiKeyInput = z.infer<typeof UpdateApiKeyInputSchema>;

export const CreateApiKeyResponseSchema = z.object({
  apiKey: ApiKeySchema,
  /** Raw key — returned ONCE at creation, never again. */
  key: z.string().min(1),
});
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>;

export const UpdateApiKeyResponseSchema = z.object({
  apiKey: ApiKeySchema,
});
export type UpdateApiKeyResponse = z.infer<typeof UpdateApiKeyResponseSchema>;

export const ApiKeyListResponseSchema = z.object({
  apiKeys: z.array(ApiKeySchema),
});
export type ApiKeyListResponse = z.infer<typeof ApiKeyListResponseSchema>;