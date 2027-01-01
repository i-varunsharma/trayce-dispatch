import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config';

const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
};
const id = '3f0c9a52-1111-4222-8333-444455556666';
const allowed = [
  '/backend/health', '/backend/api/support/ask', '/backend/api/accounts', '/backend/api/orders',
  ...['signup', 'login', 'logout', 'me'].map((name) => `/backend/api/auth/${name}`),
  ...['track', 'status', 'pay', 'search'].map((name) => `/backend/api/orders/${id}/${name}`),
  `/backend/api/restaurants/${id}/menu`, `/backend/api/restaurants/${id}/menu/${id}`,
  `/backend/api/riders/${id}/location`, `/backend/api/riders/${id}/availability`, `/backend/api/riders/${id}/offers`, `/backend/api/riders/${id}/offers/${id}/accept`,
];
const refused = [
  '/backend', '/backend/', '/backend/docs', '/backend/openapi.json', '/backend/health/x',
  '/backend/api/eval/actors', '/backend/api/payments/webhook', '/backend/api/admin/delays',
  '/backend/api/auth', '/backend/api/auth/reset', `/backend/api/orders/${id}`, `/backend/api/riders/${id}`,
  '/backend/api/orders/../eval/actors/track', '/backend/api/orders/%2e%2e/track',
  '/backend/api/orders/..%2feval%2factors%3f/track', `/backend/api/orders/${id}/track/../status`,
  `/backend/api/restaurants/${id}`, `/backend/api/restaurants/x/menu`, `/backend/api/restaurants/${id}/menu/${id}/x`,
];

describe('backend proxy', () => {
  it('forwards only the listed endpoints on Vercel, all to one HTTPS origin', () => {
    const origins = new Set(vercel.rewrites.map(({ destination }) => new URL(destination).origin));
    expect(origins.size).toBe(1);
    expect([...origins][0]).toMatch(/^https:/);
    expect(vercel.rewrites.map(({ source }) => source)).toEqual([
      '/backend/health', '/backend/api/auth/:action(signup|login|logout|me)', '/backend/api/accounts', '/backend/api/orders',
      '/backend/api/orders/:id([0-9a-f-]{36})/:action(track|status|pay|search)',
      '/backend/api/restaurants/:id([0-9a-f-]{36})/menu', '/backend/api/restaurants/:id([0-9a-f-]{36})/menu/:dish([0-9a-f-]{36})',
      '/backend/api/riders/:id([0-9a-f-]{36})/:action(location|availability|offers)',
      '/backend/api/riders/:id([0-9a-f-]{36})/offers/:offer([0-9a-f-]{36})/accept', '/backend/api/support/ask',
    ]);
    // The path must not change on the way, apart from the /backend prefix.
    for (const { source, destination } of vercel.rewrites)
      expect(destination.endsWith(source.replace('/backend', '').replace(/\([^)]*\)/g, ''))).toBe(true);
  });

  it('applies the same list locally', async () => {
    const config = await (viteConfig as (env: { mode: string; command: string }) => unknown)({ mode: 'test', command: 'serve' });
    const { server, preview } = config as Record<'server' | 'preview', { proxy: Record<string, unknown> }>;
    for (const { proxy } of [server, preview]) {
      const rules = Object.keys(proxy).map((rule) => new RegExp(rule));
      const forwarded = (path: string) => rules.some((rule) => rule.test(path));
      expect(allowed.filter((path) => !forwarded(path))).toEqual([]);
      expect(refused.filter(forwarded)).toEqual([]);
    }
  });

  it('reaches the live demo locally, but never from the hosted page', async () => {
    const config = await (viteConfig as (env: { mode: string; command: string }) => unknown)({ mode: 'test', command: 'serve' });
    const { server } = config as { server: { proxy: Record<string, unknown> } };
    const forwarded = (path: string) => Object.keys(server.proxy).some((rule) => new RegExp(rule).test(path));
    expect(forwarded('/live-demo/sessions')).toBe(true);
    expect(forwarded('/live-demo')).toBe(false);
    expect(JSON.stringify(vercel.rewrites)).not.toMatch(/live-demo/);
  });

  it('never lets Vercel cache a proxied response', () => {
    const headers = new Map(
      vercel.headers.find(({ source }) => source === '/backend/(.*)')?.headers.map(({ key, value }) => [key, value]),
    );
    expect(headers.get('x-vercel-enable-rewrite-caching')).toBe('0');
    expect(headers.get('Cache-Control')).toBe('private, no-store, no-transform');
  });
});
