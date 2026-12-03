import type { ProviderHealthState, RoutingTier } from '@agentmesh/shared';
import type { ProviderStatusItem } from '../api/types';

export interface RoutingOption {
  value: string | null;
  label: string;
  group: 'preset' | 'provider';
  subtitle?: string;
  healthState?: ProviderHealthState;
  scheduleEligible?: boolean;
  eligible?: boolean;
}

export const TIER_PRESETS: Array<{ value: RoutingTier | null; label: string; subtitle: string }> = [
  { value: null, label: 'Auto (Phase)', subtitle: 'Route by current phase policy' },
  { value: 'heavy', label: 'Heavy', subtitle: 'Frontier planning & complex work' },
  { value: 'workhorse', label: 'Workhorse', subtitle: 'Balanced implementation tier' },
  { value: 'local-fast', label: 'Local Qwen', subtitle: 'Fast local GPU / low-latency tier' },
  { value: 'budget', label: 'DeepSeek', subtitle: 'Budget / OpenRouter fallback tier' },
];

export function buildRoutingOptions(providerStatuses: ProviderStatusItem[]): RoutingOption[] {
  const presets: RoutingOption[] = TIER_PRESETS.map((preset) => ({
    value: preset.value,
    label: preset.label,
    group: 'preset',
    subtitle: preset.subtitle,
  }));

  const providers: RoutingOption[] = providerStatuses.map((status) => ({
    value: status.provider.id,
    label: status.provider.name,
    group: 'provider',
    subtitle: `${status.provider.harnessType} · ${status.provider.modelId}`,
    healthState: status.effectiveHealthState,
    scheduleEligible: status.schedule.eligible,
    eligible: status.eligible,
  }));

  return [...presets, ...providers];
}

export function resolveRoutingLabel(
  routingOverride: string | null | undefined,
  providerStatuses: ProviderStatusItem[],
): string {
  if (!routingOverride) return 'Auto (Phase)';
  const preset = TIER_PRESETS.find((p) => p.value === routingOverride);
  if (preset) return preset.label;
  const provider = providerStatuses.find((p) => p.provider.id === routingOverride);
  if (provider) return provider.provider.name;
  return routingOverride;
}

export const ATTACHMENT_FILE_ACCEPT = 'image/*,.txt,.md,.json,.yaml,.yml,.log,.pdf,.csv,.xml';

export interface PendingAttachment {
  localId: string;
  filename: string;
  previewUrl: string | null;
  uploading: boolean;
  attachment?: import('@agentmesh/shared').Attachment;
  error?: string;
}

export function extractClipboardFiles(
  items:
    | DataTransferItemList
    | ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>
    | null
    | undefined,
): File[] {
  if (!items) return [];
  const files: File[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.kind !== 'file') {
      continue;
    }
    const file = item.getAsFile();
    if (file) {
      files.push(file);
    }
  }
  return files;
}

export function extractClipboardImageFiles(
  items: DataTransferItemList | ArrayLike<{ kind: string; type: string; getAsFile(): File | null }> | null | undefined,
): File[] {
  return extractClipboardFiles(items).filter((file) => file.type.startsWith('image/'));
}
