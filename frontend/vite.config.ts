import { readFileSync } from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv, type ProxyOptions } from 'vite';
import { defineConfig } from 'vitest/config';

interface VercelConfig {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
}

// vercel.json is the single source for the production headers and for which
// backend endpoints may be reached. Using it here means a policy or a missing
// rewrite that would break the hosted page also breaks it locally.
const vercel = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8')) as VercelConfig;
const productionHeaders = Object.fromEntries(
  (vercel.headers.find((rule) => rule.source === '/(.*)')?.headers ?? []).map(({ key, value }) => [key, value]),
);

/** The same endpoints Vercel forwards, but to a backend on this computer. */
function backendProxy(target: string): Record<string, ProxyOptions> {
  const options: ProxyOptions = {
    target,
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/backend/, ''),
    // By default this proxy keeps the browser's stream open after the backend
    // dies. Closing it lets the page notice at once, as a direct connection would.
    configure: (server) => {
      server.on('proxyRes', (upstream, _request, response) => {
        upstream.on('close', () => {
          if (!upstream.complete) response.destroy();
        });
      });
    },
  };
  // "/orders/:id([0-9a-f-]{36})/track" becomes the pattern "/orders/([0-9a-f-]{36})/track".
  return Object.fromEntries(
    vercel.rewrites.map(({ source }) => [`^${source.replace(/:\w+(?=\()/g, '')}(\\?.*)?$`, options]),
  );
}

export default defineConfig(({ mode }) => {
  // Not prefixed with VITE_, so this address is never compiled into the bundle.
  const env = loadEnv(mode, import.meta.dirname, 'TRAYCE_');
  const proxy = {
    ...backendProxy(env['TRAYCE_PROXY_TARGET'] ?? 'http://127.0.0.1:3000'),
    // "Try live demo", served by `npm run demo:live`. vercel.json has no such rule, so a hosted page cannot reach it.
    '^/live-demo/': { target: env['TRAYCE_DEMO_TARGET'] ?? 'http://127.0.0.1:3100' },
  };
  return {
    // One page, no client-side routes. Unknown paths answer 404, as they do on Vercel.
    appType: 'mpa',
    plugins: [react(), tailwindcss()],
    server: { host: '127.0.0.1', port: 5173, proxy },
    preview: { host: '127.0.0.1', port: 4173, proxy, headers: productionHeaders },
    build: { target: 'es2023', chunkSizeWarningLimit: 1100 },
    test: {
      environment: 'node',
      include: ['tests/**/*.test.{ts,tsx}'],
      restoreMocks: true,
    },
  };
});
