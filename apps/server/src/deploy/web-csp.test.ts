import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const chartDir = resolve(repoRoot, 'deploy/helm/agent-mesh');
const dockerNginxConf = readFileSync(resolve(repoRoot, 'deploy/docker/nginx.web.conf'), 'utf8');
const helmConfigMapTemplate = readFileSync(
  resolve(chartDir, 'templates/configmap-web.yaml'),
  'utf8',
);

function isHelmAvailable(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function renderWebConfigMap(setArgs: string[] = []): string {
  const args = ['template', 'agent-mesh', chartDir, '-s', 'templates/configmap-web.yaml'];
  for (const arg of setArgs) {
    args.push('--set', arg);
  }
  return execFileSync('helm', args, { encoding: 'utf8' });
}

function extractMainCspHeaders(nginxConf: string): string[] {
  const matches = [...nginxConf.matchAll(/add_header Content-Security-Policy "([^"]+)" always;/g)];
  // Exclude the dedicated benchmark preview sandbox CSP (default-src 'none')
  return matches.map((m) => m[1]!).filter((csp) => !csp.startsWith("default-src 'none'"));
}

describe('web nginx CSP configuration', () => {
  it('allows https: silent-renew iframes in standalone deploy/docker/nginx.web.conf', () => {
    const cspHeaders = extractMainCspHeaders(dockerNginxConf);
    expect(cspHeaders.length).toBeGreaterThanOrEqual(10);
    for (const csp of cspHeaders) {
      expect(csp).toContain("frame-src 'self' https:;");
      expect(csp).toContain("frame-ancestors 'self';");
    }
  });

  it('uses the shared agent-mesh.webCsp helper in templates/configmap-web.yaml', () => {
    expect(helmConfigMapTemplate).toContain('include "agent-mesh.webCsp" .');
    expect(helmConfigMapTemplate).not.toContain("frame-src 'self';");
  });

  describe.runIf(isHelmAvailable())('Helm configmap-web CSP rendering', () => {
    it('keeps frame-src restricted to self when server.config.oidc.issuer is empty', () => {
      const rendered = renderWebConfigMap();
      const cspHeaders = extractMainCspHeaders(rendered);
      expect(cspHeaders.length).toBeGreaterThanOrEqual(10);
      for (const csp of cspHeaders) {
        expect(csp).toContain("frame-src 'self';");
      }
      // Benchmark sandbox CSP stays isolated
      expect(rendered).toContain("default-src 'none'; script-src 'self' 'unsafe-inline'");
    });

    it('derives the OIDC issuer origin into frame-src when server.config.oidc.issuer is set', () => {
      const rendered = renderWebConfigMap([
        'server.config.oidc.issuer=https://authentik.chriskingdon.com/application/o/agent-mesh/',
      ]);
      const cspHeaders = extractMainCspHeaders(rendered);
      expect(cspHeaders.length).toBeGreaterThanOrEqual(10);
      for (const csp of cspHeaders) {
        expect(csp).toContain("frame-src 'self' https://authentik.chriskingdon.com;");
      }
    });

    it('preserves explicit ports in the OIDC issuer origin and deduplicates extraFrameSrc', () => {
      const rendered = renderWebConfigMap([
        'server.config.oidc.issuer=https://auth.internal:8443/application/o/agent-mesh/',
        'web.csp.extraFrameSrc={https://auth.internal:8443,https://idp.example.com}',
      ]);
      const cspHeaders = extractMainCspHeaders(rendered);
      expect(cspHeaders.length).toBeGreaterThanOrEqual(10);
      for (const csp of cspHeaders) {
        expect(csp).toContain("frame-src 'self' https://auth.internal:8443 https://idp.example.com;");
      }
    });
  });
});
