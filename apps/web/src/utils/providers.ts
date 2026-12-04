export const UNKNOWN_PROVIDER_LABEL = 'Unknown provider';

export interface ProviderDirectoryEntry {
  name: string;
  harnessType?: string;
}

export type ProviderDirectory = ReadonlyMap<string, ProviderDirectoryEntry>;

export interface ResolvedProvider {
  label: string;
  harness: string | null;
}

/**
 * Resolve a provider account id to a friendly display entry.
 * Unknown or missing ids resolve to UNKNOWN_PROVIDER_LABEL so raw GUIDs
 * never need to be rendered as the primary label.
 */
export function resolveProvider(
  directory: ProviderDirectory | undefined,
  providerId: string | null | undefined,
): ResolvedProvider {
  const entry = providerId ? directory?.get(providerId) : undefined;
  return {
    label: entry?.name ?? UNKNOWN_PROVIDER_LABEL,
    harness: entry?.harnessType ?? null,
  };
}
