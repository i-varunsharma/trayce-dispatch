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

export const API_BASE = readApiBase(import.meta.env.VITE_API_BASE_URL);
export const GITHUB_URL = publicLink(
  import.meta.env.VITE_GITHUB_URL,
  'https://github.com/i-varunsharma/trayce-dispatch',
);
export const API_DOCS_URL = publicLink(
  import.meta.env.VITE_API_DOCS_URL,
  'https://trayce-dispatch-production.up.railway.app/docs',
);
