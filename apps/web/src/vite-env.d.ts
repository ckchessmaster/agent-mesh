/// <reference types="vite/client" />

// Build-time globals injected by the appVersionPlugin in vite.config.ts.
// Guarded with `typeof` at use sites so vitest (which does not run the Vite
// define pipeline) still resolves them safely.
declare const __APP_BUILD_ID__: string;
declare const __APP_VERSION__: string;