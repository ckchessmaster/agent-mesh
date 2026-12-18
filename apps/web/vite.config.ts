import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const apiTarget = process.env.VITE_API_PROXY ?? 'http://localhost:3000';

function readPackageVersion(): string {
  try {
    // import.meta.url always points at this file, so the lookup resolves
    // apps/web/package.json whether vite runs from the repo root or apps/web.
    const pkgPath = fileURLToPath(new URL('./package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

interface VersionManifest {
  buildId: string;
  version: string;
  builtAt: string;
}

/**
 * Stamps every web build with a unique buildId:
 * - injects `__APP_BUILD_ID__` / `__APP_VERSION__` into the client bundle,
 * - emits `dist/version.json` ({ buildId, version, builtAt }) at build time,
 * - serves `/version.json` (no-store) during `vite dev` so the update toast
 *   never sees SPA HTML fallbacks or false positives while developing.
 *
 * Builds without an explicit APP_BUILD_ID/APP_VERSION get
 * `<version>-<timestamp36>-<random>` so every deploy is distinguishable and
 * the update toast reliably fires on each new build.
 */
function appVersionPlugin(): Plugin {
  const appVersion =
    process.env.APP_VERSION || process.env.VITE_APP_VERSION || readPackageVersion();
  const buildId =
    process.env.APP_BUILD_ID ||
    process.env.VITE_APP_BUILD_ID ||
    `${appVersion}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const builtAt = new Date().toISOString();
  const manifest: VersionManifest = { buildId, version: appVersion, builtAt };
  const manifestJson = JSON.stringify(manifest, null, 2);

  return {
    name: 'agentmesh-app-version',
    config() {
      return {
        define: {
          __APP_BUILD_ID__: JSON.stringify(buildId),
          __APP_VERSION__: JSON.stringify(appVersion),
        },
      };
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: manifestJson,
      });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0];
        if (pathname !== '/version.json') {
          next();
          return;
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.end(manifestJson);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), appVersionPlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom'],
          'markdown-vendor': ['react-markdown', 'remark-gfm'],
          'oidc-vendor': ['oidc-client-ts'],
          'icons-vendor': ['lucide-react'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/ws': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
      '/healthz': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/readyz': {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
});