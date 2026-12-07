import { paraglideVitePlugin } from '@inlang/paraglide-js';
import tailwindcss from '@tailwindcss/vite';
import devtoolsJson from 'vite-plugin-devtools-json';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { ip2region } from './plugins/ip2region';
import { firebaseProxy } from './plugins/firebase-proxy';
import { scalarReferenceAsset } from './plugins/scalar-reference';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const scalarRoot = path.dirname(path.dirname(require.resolve('@scalar/api-reference')));
const scalarPackage = JSON.parse(readFileSync(path.join(scalarRoot, 'package.json'), 'utf8')) as {
  browser?: string;
};
if (!scalarPackage.browser) {
  throw new Error('@scalar/api-reference does not declare its browser bundle');
}
const scalarBundle = path.resolve(scalarRoot, scalarPackage.browser);

export default defineConfig({
  assetsInclude: ['**/*.ktx2'],
  plugins: [
    scalarReferenceAsset(scalarBundle),
    ip2region(),
    tailwindcss(),
    sveltekit(),
    devtoolsJson(),
    firebaseProxy(),
    // i18n
    paraglideVitePlugin({
      project: './project.inlang',
      outdir: './src/lib/paraglide',
      strategy: ['cookie', 'localStorage', 'preferredLanguage', 'baseLocale']
    }),
    // Progressive Web App integration
    VitePWA({
      registerType: 'autoUpdate',
      // allow PWA features during dev
      devOptions: {
        enabled: false,
        suppressWarnings: true,
        type: 'module'
      },
      srcDir: 'src',
      filename: 'sw.ts',
      strategies: 'injectManifest',
      useCredentials: true,
      // `injectManifest` — not `workbox` — is the block workbox-build reads:
      // under the injectManifest strategy vite-plugin-pwa forwards only this
      // object, and the service worker source (`src/sw.ts`) owns the runtime
      // routes and the precache manifest.
      //
      // There is deliberately no `workbox` key here, because it would be dead
      // config: vite-plugin-pwa reads `workbox` only under the `generateSW`
      // strategy (v1.3.0, `dist/index.js:354`), so a `globPatterns` or
      // `runtimeCaching` entry added there would silently never take effect.
      // Runtime caching behavior is defined in `src/sw.ts`.
      injectManifest: {
        // The API reference bundle is a multi-megabyte developer tool. Precaching
        // it would tax every visitor's service-worker install for no benefit.
        // The browser and service worker cache it at runtime according to its
        // explicit cache policy.
        globIgnores: [`**/${path.parse(scalarBundle).name}.*${path.extname(scalarBundle)}`]
      },
      // auto-generate manifest
      manifest: {
        name: 'nearcade',
        short_name: 'nearcade',
        description: 'A website that helps players find arcades and connect with the community.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#1B1618',
        theme_color: '#1B1618',
        lang: 'en',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
          { src: 'icon-192.webp', sizes: '192x192', type: 'image/webp', purpose: 'any maskable' },
          { src: 'icon-256.png', sizes: '256x256', type: 'image/png', purpose: 'any maskable' },
          { src: 'icon-256.webp', sizes: '256x256', type: 'image/webp', purpose: 'any maskable' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          { src: 'icon-512.webp', sizes: '512x512', type: 'image/webp', purpose: 'any maskable' }
        ]
      }
    })
  ],
  resolve: {
    alias: [{ find: /^\$scalar-reference\/bundle(?=\?|$)/, replacement: scalarBundle }],
    dedupe: ['@better-auth/core', 'better-auth']
  },
  build: {
    minify: 'terser',
    terserOptions: {
      compress: {
        passes: 2
      },
      mangle: true,
      format: {
        comments: false
      }
    },
    sourcemap: true
  },
  envPrefix: 'PUBLIC_'
});
