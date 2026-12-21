import { describe, expect, it } from 'vitest';
import { computeSecurityFindingFingerprint, parseSarifReport } from './sarif-parser.js';

describe('parseSarifReport', () => {
  it('parses vulnerability, misconfig, and redacted secret findings from Trivy SARIF 2.1.0', () => {
    const sarif = {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'Trivy',
              semanticVersion: '0.69.3',
              rules: [
                {
                  id: 'CVE-2024-9999',
                  shortDescription: { text: 'Prototype Pollution in lodash' },
                  fullDescription: {
                    text: 'Package: lodash\nInstalled Version: 4.17.20\nFixed Version: 4.17.21',
                  },
                  properties: {
                    tags: ['vulnerability', 'CRITICAL'],
                  },
                },
                {
                  id: 'aws-access-key-id',
                  name: 'Secret',
                  shortDescription: { text: 'AWS Access Key ID' },
                  properties: {
                    tags: ['secret'],
                    severity: 'HIGH',
                  },
                },
                {
                  id: 'DS002',
                  shortDescription: { text: 'Image user should not be root' },
                  properties: {
                    tags: ['misconfiguration'],
                    severity: 'MEDIUM',
                  },
                },
              ],
            },
          },
          results: [
            {
              ruleId: 'CVE-2024-9999',
              ruleIndex: 0,
              level: 'error',
              message: { text: 'lodash 4.17.20 has Prototype Pollution' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'package-lock.json' },
                    region: { startLine: 42 },
                  },
                },
              ],
            },
            {
              ruleId: 'aws-access-key-id',
              ruleIndex: 1,
              level: 'error',
              message: { text: 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: '.env.example' },
                    region: {
                      startLine: 3,
                      snippet: { text: 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE' },
                    },
                  },
                },
              ],
            },
            {
              ruleId: 'DS002',
              ruleIndex: 2,
              level: 'warning',
              message: { text: 'Specify at least 1 USER command in Dockerfile' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'Dockerfile' },
                    region: { startLine: 1, snippet: { text: 'FROM node:22' } },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const parsed = parseSarifReport(JSON.stringify(sarif), {
      projectId: 'proj-1',
      repoId: 'repo-1',
    });

    expect(parsed.scannerVersion).toBe('0.69.3');
    expect(parsed.summary).toEqual({
      critical: 1,
      high: 1,
      medium: 1,
      low: 0,
      unknown: 0,
    });
    expect(parsed.findings).toHaveLength(3);

    const vuln = parsed.findings.find((f) => f.ruleId === 'CVE-2024-9999')!;
    expect(vuln.category).toBe('vuln');
    expect(vuln.severity).toBe('critical');
    expect(vuln.packageName).toBe('lodash');
    expect(vuln.installedVer).toBe('4.17.20');
    expect(vuln.fixedVer).toBe('4.17.21');
    expect(vuln.filePath).toBe('package-lock.json');
    expect(vuln.startLine).toBe(42);

    const secret = parsed.findings.find((f) => f.ruleId === 'aws-access-key-id')!;
    expect(secret.category).toBe('secret');
    expect(secret.severity).toBe('high');
    expect(secret.redactedSnippet).toBe('[REDACTED]');
    expect(secret.description).not.toContain('AKIAIOSFODNN7EXAMPLE');

    const misconfig = parsed.findings.find((f) => f.ruleId === 'DS002')!;
    expect(misconfig.category).toBe('misconfig');
    expect(misconfig.severity).toBe('medium');
    expect(misconfig.redactedSnippet).toBe('FROM node:22');
  });

  it('produces distinct deterministic fingerprints per repoId', () => {
    const fp1 = computeSecurityFindingFingerprint({
      projectId: 'proj-1',
      repoId: 'repo-a',
      ruleId: 'CVE-2024-1234',
      packageName: 'axios',
      filePath: 'package-lock.json',
    });
    const fp2 = computeSecurityFindingFingerprint({
      projectId: 'proj-1',
      repoId: 'repo-b',
      ruleId: 'CVE-2024-1234',
      packageName: 'axios',
      filePath: 'package-lock.json',
    });
    expect(fp1).not.toBe(fp2);
    expect(fp1).toHaveLength(64);
  });

  it('never leaks raw secret values from result.message.text into title when shortDescription is missing', () => {
    const rawSecret = 'ghp_1234567890abcdefghijklmnopqrstuvwx1234';
    const sarif = {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'Trivy',
              semanticVersion: '0.69.3',
              rules: [
                {
                  id: 'github-pat',
                  name: 'Secret',
                  properties: {
                    tags: ['secret'],
                    severity: 'CRITICAL',
                  },
                },
              ],
            },
          },
          results: [
            {
              ruleId: 'github-pat',
              ruleIndex: 0,
              level: 'error',
              message: { text: `Found secret token: ${rawSecret}` },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'config.env' },
                    region: {
                      startLine: 10,
                      snippet: { text: `GITHUB_TOKEN=${rawSecret}` },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const parsed = parseSarifReport(sarif, { projectId: 'proj-1', repoId: 'repo-1' });
    expect(parsed.findings).toHaveLength(1);
    const secret = parsed.findings[0]!;
    expect(secret.category).toBe('secret');
    expect(secret.title).toBe('github-pat');
    expect(secret.title).not.toContain(rawSecret);
    expect(secret.description).not.toContain(rawSecret);
    expect(secret.redactedSnippet).toBe('[REDACTED]');
  });

  it('handles empty or missing results gracefully', () => {
    const parsed = parseSarifReport({ runs: [] }, { projectId: 'proj-1' });
    expect(parsed.findings).toEqual([]);
    expect(parsed.summary).toEqual({
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    });
  });
});
