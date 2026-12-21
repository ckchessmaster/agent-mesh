import { createHash } from 'node:crypto';
import type {
  SecurityFindingCategory,
  SecurityFindingSeverity,
  SecuritySummary,
} from '@agentmesh/shared';

export interface ParsedSarifFinding {
  fingerprint: string;
  category: SecurityFindingCategory;
  severity: SecurityFindingSeverity;
  ruleId: string;
  title: string;
  description: string | null;
  filePath: string | null;
  startLine: number | null;
  packageName: string | null;
  installedVer: string | null;
  fixedVer: string | null;
  redactedSnippet: string | null;
}

export interface ParsedSarifReport {
  scannerVersion: string | null;
  findings: ParsedSarifFinding[];
  summary: SecuritySummary;
}

interface SarifRule {
  id?: string;
  name?: string;
  shortDescription?: { text?: string };
  fullDescription?: { text?: string };
  help?: { text?: string };
  properties?: Record<string, unknown>;
}

interface SarifResult {
  ruleId?: string;
  ruleIndex?: number;
  level?: string;
  message?: { text?: string };
  locations?: Array<{
    physicalLocation?: {
      artifactLocation?: { uri?: string };
      region?: {
        startLine?: number;
        snippet?: { text?: string };
      };
    };
  }>;
  properties?: Record<string, unknown>;
}

interface SarifDocument {
  runs?: Array<{
    tool?: {
      driver?: {
        name?: string;
        semanticVersion?: string;
        version?: string;
        rules?: SarifRule[];
      };
    };
    results?: SarifResult[];
  }>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

function normalizeSeverity(raw: string | null | undefined, sarifLevel?: string): SecurityFindingSeverity {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'critical') return 'critical';
  if (s === 'high') return 'high';
  if (s === 'medium') return 'medium';
  if (s === 'low') return 'low';
  if (s === 'error') return 'high';
  if (s === 'warning') return 'medium';
  if (s === 'note') return 'low';

  const lvl = (sarifLevel ?? '').trim().toLowerCase();
  if (lvl === 'error') return 'high';
  if (lvl === 'warning') return 'medium';
  if (lvl === 'note') return 'low';
  return 'unknown';
}

function inferCategory(
  ruleId: string,
  rule: SarifRule | undefined,
  result: SarifResult,
): SecurityFindingCategory {
  const resultProps = result.properties ?? {};
  const ruleProps = rule?.properties ?? {};
  const tags = [
    ...asStringArray(ruleProps.tags),
    ...asStringArray(resultProps.tags),
  ].map((t) => t.toLowerCase());

  const explicitCategory = (
    asString(resultProps.category) ??
    asString(ruleProps.category) ??
    asString(rule?.name) ??
    ''
  ).toLowerCase();

  if (
    tags.includes('secret') ||
    tags.includes('secrets') ||
    explicitCategory.includes('secret') ||
    ruleId.toLowerCase().includes('secret')
  ) {
    return 'secret';
  }

  if (
    tags.includes('misconfiguration') ||
    tags.includes('misconfig') ||
    explicitCategory.includes('misconfig') ||
    /^(AVD-|DS\d+|KSV\d+|TF-|CKV_)/i.test(ruleId)
  ) {
    return 'misconfig';
  }

  return 'vuln';
}

function extractPackageMetadata(
  rule: SarifRule | undefined,
  result: SarifResult,
): {
  packageName: string | null;
  installedVer: string | null;
  fixedVer: string | null;
} {
  const rProps = result.properties ?? {};
  const ruleProps = rule?.properties ?? {};

  const packageName =
    asString(rProps.pkgName) ??
    asString(rProps.packageName) ??
    asString(ruleProps.pkgName) ??
    asString(ruleProps.packageName);

  const installedVer =
    asString(rProps.installedVersion) ??
    asString(rProps.installedVer) ??
    asString(ruleProps.installedVersion) ??
    asString(ruleProps.installedVer);

  const fixedVer =
    asString(rProps.fixedVersion) ??
    asString(rProps.fixedVer) ??
    asString(ruleProps.fixedVersion) ??
    asString(ruleProps.fixedVer);

  if (packageName || installedVer || fixedVer) {
    return { packageName, installedVer, fixedVer };
  }

  // Fallback: Trivy SARIF help/fullDescription often embeds lines like:
  // "Package: lodash\nInstalled Version: 4.17.20\nFixed Version: 4.17.21"
  const helpText = [
    rule?.help?.text,
    rule?.fullDescription?.text,
    result.message?.text,
  ]
    .filter((s): s is string => typeof s === 'string')
    .join('\n');

  const pkgMatch = helpText.match(/Package:\s*([^\n\r]+)/i);
  const instMatch = helpText.match(/Installed Version:\s*([^\n\r]+)/i);
  const fixedMatch = helpText.match(/Fixed Version:\s*([^\n\r]+)/i);

  return {
    packageName: pkgMatch?.[1]?.trim() || null,
    installedVer: instMatch?.[1]?.trim() || null,
    fixedVer: fixedMatch?.[1]?.trim() || null,
  };
}

export function computeSecurityFindingFingerprint(input: {
  projectId: string;
  repoId?: string | null;
  scanner?: string;
  ruleId: string;
  packageName?: string | null;
  filePath?: string | null;
}): string {
  const raw = [
    input.projectId,
    input.repoId ?? '',
    input.scanner ?? 'trivy',
    input.ruleId,
    input.packageName ?? '',
    input.filePath ?? '',
  ].join('|');
  return createHash('sha256').update(raw).digest('hex');
}

export function parseSarifReport(
  sarifInput: string | unknown,
  context: { projectId: string; repoId?: string | null; scanner?: string },
): ParsedSarifReport {
  const doc: SarifDocument =
    typeof sarifInput === 'string'
      ? (JSON.parse(sarifInput) as SarifDocument)
      : ((sarifInput ?? {}) as SarifDocument);

  const run = doc.runs?.[0];
  const driver = run?.tool?.driver;
  const scannerVersion =
    asString(driver?.semanticVersion) ?? asString(driver?.version) ?? null;

  const rules = driver?.rules ?? [];
  const rulesById = new Map<string, SarifRule>();
  for (const r of rules) {
    if (r.id) rulesById.set(r.id, r);
  }

  const findingsByFingerprint = new Map<string, ParsedSarifFinding>();
  const summary: SecuritySummary = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
  };

  for (const result of run?.results ?? []) {
    const rule =
      (typeof result.ruleIndex === 'number' ? rules[result.ruleIndex] : undefined) ??
      (result.ruleId ? rulesById.get(result.ruleId) : undefined);

    const ruleId = asString(result.ruleId) ?? asString(rule?.id) ?? 'UNKNOWN';
    const category = inferCategory(ruleId, rule, result);

    const rawSeverity =
      asString(result.properties?.severity) ??
      asString(rule?.properties?.severity) ??
      asString(
        asStringArray(rule?.properties?.tags).find((t) =>
          ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(t.toUpperCase()),
        ),
      );
    const severity = normalizeSeverity(rawSeverity, result.level);

    const firstLoc = result.locations?.[0]?.physicalLocation;
    const filePath = asString(firstLoc?.artifactLocation?.uri);
    const startLine =
      typeof firstLoc?.region?.startLine === 'number' &&
      Number.isFinite(firstLoc.region.startLine)
        ? Math.trunc(firstLoc.region.startLine)
        : null;

    const { packageName, installedVer, fixedVer } = extractPackageMetadata(rule, result);

    const title =
      category === 'secret'
        ? (asString(rule?.shortDescription?.text) ?? ruleId)
        : (asString(rule?.shortDescription?.text) ??
          asString(result.message?.text) ??
          ruleId);

    const rawDescription =
      asString(rule?.fullDescription?.text) ??
      asString(result.message?.text) ??
      null;

    // Mandatory Secret Redaction: NEVER persist raw secret material
    const rawSnippet = asString(firstLoc?.region?.snippet?.text);
    const redactedSnippet =
      category === 'secret'
        ? '[REDACTED]'
        : rawSnippet
          ? rawSnippet.slice(0, 500)
          : null;

    const description =
      category === 'secret'
        ? 'Potential secret detected. Value redacted prior to persistence.'
        : rawDescription;

    const fingerprint = computeSecurityFindingFingerprint({
      projectId: context.projectId,
      repoId: context.repoId ?? null,
      scanner: context.scanner ?? 'trivy',
      ruleId,
      packageName,
      filePath,
    });

    if (!findingsByFingerprint.has(fingerprint)) {
      findingsByFingerprint.set(fingerprint, {
        fingerprint,
        category,
        severity,
        ruleId,
        title,
        description,
        filePath,
        startLine,
        packageName,
        installedVer,
        fixedVer,
        redactedSnippet,
      });
    }
  }

  const findings = Array.from(findingsByFingerprint.values());
  for (const f of findings) {
    summary[f.severity] += 1;
  }

  return {
    scannerVersion,
    findings,
    summary,
  };
}
