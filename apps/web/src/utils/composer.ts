import {
  formatProviderModelOverride,
  normalizeRoutingTier,
  parseRoutingOverride,
  type HarnessType,
  type ProviderHealthState,
  type RoutingTier,
} from '@agentmesh/shared';
import type { ProviderStatusItem, RoutingPolicyDto } from '../api/types';

export interface RoutingOption {
  value: string | null;
  label: string;
  group: 'preset' | 'provider';
  subtitle?: string;
  healthState?: ProviderHealthState;
  scheduleEligible?: boolean;
  eligible?: boolean;
}

export const TIER_LABELS: Record<RoutingTier, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export const TIER_DESCRIPTIONS: Record<RoutingTier, string> = {
  high: 'Frontier reasoning & complex tasks',
  medium: 'Balanced everyday coding & chat',
  low: 'Fast & low-cost quick turns',
};

export const TIER_PRESETS: Array<{ value: RoutingTier | null; label: string; subtitle: string }> = [
  { value: null, label: 'Auto (Mode)', subtitle: 'Plan → High · Chat → Medium' },
  { value: 'high', label: TIER_LABELS.high, subtitle: TIER_DESCRIPTIONS.high },
  { value: 'medium', label: TIER_LABELS.medium, subtitle: TIER_DESCRIPTIONS.medium },
  { value: 'low', label: TIER_LABELS.low, subtitle: TIER_DESCRIPTIONS.low },
];

const CROSS_TIER_ORDER: Record<RoutingTier, readonly RoutingTier[]> = {
  high: ['high', 'medium', 'low'],
  medium: ['medium', 'low', 'high'],
  low: ['low', 'medium', 'high'],
};

export interface TierResolutionPreview {
  providerId: string;
  providerName: string;
  harnessType: HarnessType;
  modelId: string;
  tier: RoutingTier;
  usedCrossTierFallback: boolean;
  usedSoftCapFallback: boolean;
}

export function resolveTierPreview(
  tier: RoutingTier,
  providerStatuses: ProviderStatusItem[],
  policy: RoutingPolicyDto | null = null,
): TierResolutionPreview | null {
  const byId = new Map(providerStatuses.map((s) => [s.provider.id, s]));

  if (!policy) {
    const first = providerStatuses.find((s) => s.eligible);
    if (!first) return null;
    return {
      providerId: first.provider.id,
      providerName: first.provider.name,
      harnessType: first.provider.harnessType,
      modelId: first.provider.modelId,
      tier,
      usedCrossTierFallback: false,
      usedSoftCapFallback: first.quota.softCapped,
    };
  }

  const hasAnyValidTarget = (['high', 'medium', 'low'] as const).some((t) =>
    (policy.tiers[t] ?? []).some((target) => byId.has(target.providerId)),
  );

  const tiersToSearch: readonly RoutingTier[] = policy.failoverConfig.allowCrossTierFallback
    ? CROSS_TIER_ORDER[tier]
    : [tier];

  let firstSoftCapped: TierResolutionPreview | null = null;

  if (hasAnyValidTarget) {
    for (const candidateTier of tiersToSearch) {
      for (const target of policy.tiers[candidateTier] ?? []) {
        const status = byId.get(target.providerId);
        if (!status || !status.eligible) continue;
        const modelId = (target.modelId ?? status.provider.modelId).trim();
        const preview: TierResolutionPreview = {
          providerId: status.provider.id,
          providerName: status.provider.name,
          harnessType: status.provider.harnessType,
          modelId,
          tier: candidateTier,
          usedCrossTierFallback: candidateTier !== tier,
          usedSoftCapFallback: status.quota.softCapped,
        };
        if (!status.quota.softCapped) {
          return preview;
        }
        if (!firstSoftCapped) {
          firstSoftCapped = preview;
        }
      }
    }
    return firstSoftCapped;
  }

  for (const status of providerStatuses) {
    if (!status.eligible) continue;
    const preview: TierResolutionPreview = {
      providerId: status.provider.id,
      providerName: status.provider.name,
      harnessType: status.provider.harnessType,
      modelId: status.provider.modelId,
      tier,
      usedCrossTierFallback: false,
      usedSoftCapFallback: status.quota.softCapped,
    };
    if (!status.quota.softCapped) {
      return preview;
    }
    if (!firstSoftCapped) {
      firstSoftCapped = preview;
    }
  }
  return firstSoftCapped;
}

function formatTierSubtitle(
  tier: RoutingTier,
  providerStatuses: ProviderStatusItem[],
  policy: RoutingPolicyDto | null,
): string {
  const preview = resolveTierPreview(tier, providerStatuses, policy);
  if (!preview) {
    const hasConfigured = Boolean(policy && (policy.tiers[tier] ?? []).length > 0);
    if (providerStatuses.length === 0) return TIER_DESCRIPTIONS[tier];
    return hasConfigured ? 'All assigned models unavailable' : 'No eligible providers';
  }
  const modelText = preview.modelId || 'CLI default';
  const base = `${preview.providerName} · ${modelText}`;
  return preview.usedCrossTierFallback ? `${base} (via ${TIER_LABELS[preview.tier]})` : base;
}

export function buildRoutingOptions(
  providerStatuses: ProviderStatusItem[],
  policy: RoutingPolicyDto | null = null,
): RoutingOption[] {
  const autoSubtitle = policy
    ? `Plan → ${TIER_LABELS[policy.modeDefaults.plan]} · Chat → ${TIER_LABELS[policy.modeDefaults.chat]}`
    : 'Plan → High · Chat → Medium';

  const presets: RoutingOption[] = [
    { value: null, label: 'Auto (Mode)', group: 'preset', subtitle: autoSubtitle },
    {
      value: 'high',
      label: TIER_LABELS.high,
      group: 'preset',
      subtitle: formatTierSubtitle('high', providerStatuses, policy),
    },
    {
      value: 'medium',
      label: TIER_LABELS.medium,
      group: 'preset',
      subtitle: formatTierSubtitle('medium', providerStatuses, policy),
    },
    {
      value: 'low',
      label: TIER_LABELS.low,
      group: 'preset',
      subtitle: formatTierSubtitle('low', providerStatuses, policy),
    },
  ];

  const byId = new Map(providerStatuses.map((s) => [s.provider.id, s]));
  const seenKeys = new Set<string>();
  const directOverrides: RoutingOption[] = [];

  const pushOverride = (status: ProviderStatusItem, explicitModelId?: string | null) => {
    const modelId = (explicitModelId ?? status.provider.modelId).trim();
    const overrideValue = formatProviderModelOverride(status.provider.id, modelId);
    if (seenKeys.has(overrideValue)) return;
    seenKeys.add(overrideValue);
    directOverrides.push({
      value: overrideValue,
      label: modelId ? `${status.provider.name} · ${modelId}` : status.provider.name,
      group: 'provider',
      subtitle: `${status.provider.harnessType}${modelId ? ` · ${modelId}` : ' · CLI default'}`,
      healthState: status.effectiveHealthState,
      scheduleEligible: status.schedule.eligible,
      eligible: status.eligible,
    });
  };

  // Include unique (Provider, Model) pairs configured across High / Medium / Low tiers first
  if (policy) {
    for (const tier of ['high', 'medium', 'low'] as const) {
      for (const target of policy.tiers[tier] ?? []) {
        const status = byId.get(target.providerId);
        if (status) {
          pushOverride(status, target.modelId ?? status.provider.modelId);
        }
      }
    }
  }

  // Also include each provider's default configuration if not already listed
  for (const status of providerStatuses) {
    pushOverride(status, status.provider.modelId);
  }

  return [...presets, ...directOverrides];
}

export function resolveRoutingLabel(
  routingOverride: string | null | undefined,
  providerStatuses: ProviderStatusItem[],
): string {
  const parsed = parseRoutingOverride(routingOverride);
  if (parsed.kind === 'auto') return 'Auto (Mode)';
  if (parsed.kind === 'tier') return TIER_LABELS[parsed.tier];

  const provider = providerStatuses.find((p) => p.provider.id === parsed.providerId);
  if (provider) {
    return parsed.modelId ? `${provider.provider.name} · ${parsed.modelId}` : provider.provider.name;
  }
  const normalizedLegacy = normalizeRoutingTier(routingOverride);
  if (normalizedLegacy) return TIER_LABELS[normalizedLegacy];
  return parsed.modelId ? `${parsed.providerId} · ${parsed.modelId}` : parsed.providerId;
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
