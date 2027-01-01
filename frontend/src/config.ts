// Public configuration only. Everything here ships to the browser.

const clean = (value: string | undefined): string => (value ?? '').trim().replace(/\/+$/, '');

/** Accept a same-origin path or an http(s) origin. Anything else, or blank, disables live mode. */
export function readApiBase(value: string | undefined): string | null {
  const base = clean(value ?? '/backend');
  if (/^\/(?!\/)/.test(base)) return base;
  try {
    const url = new URL(base);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    // A bearer token must never cross the network unencrypted.
    if (url.username || url.password) return null;
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? base : null;
  } catch {
    return null;
  }
}

function publicLink(value: string | undefined, fallback: string): string {
  const link = clean(value);
  return /^https?:\/\//.test(link) ? link : fallback;
}

/**
 * The live demo is served from this computer only, so a hosted page must not offer it.
 * An explicit value wins, and blank turns the feature off.
 */
export function readLocalBase(value: string | undefined, hostname: string, path: string): string | null {
  if (value !== undefined) return readApiBase(value);
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? path : null;
}
const hostname = typeof location === 'undefined' ? '' : location.hostname;

export const API_BASE = readApiBase(import.meta.env.VITE_API_BASE_URL);
export const DEMO_BASE = readLocalBase(import.meta.env.VITE_DEMO_BASE_URL, hostname, '/live-demo');
/** Logging in needs the backend on this page's own origin. The browser sends the login cookie nowhere else. */
export const ACCOUNT_BASE = API_BASE?.startsWith('/') ? API_BASE : null;
export const GITHUB_URL = publicLink(
  import.meta.env.VITE_GITHUB_URL,
  'https://github.com/i-varunsharma/trayce-dispatch',
);
export const API_DOCS_URL = publicLink(
  import.meta.env.VITE_API_DOCS_URL,
  'https://trayce-dispatch-production.up.railway.app/docs',
);
