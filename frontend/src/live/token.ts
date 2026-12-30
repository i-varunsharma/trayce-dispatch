export interface TokenClaims {
  role: string;
  expiresAtMs: number | null;
}

/**
 * Reads the payload for display and early validation only. The browser cannot and
 * does not verify the signature: the backend decides what the token may do.
 */
export function readClaims(token: string): TokenClaims | null {
  const parts = token.split('.');
  const payload = parts[1];
  // The backend accepts this alphabet only. It also catches a token cut short with "…".
  if (parts.length !== 3 || !payload || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof claims !== 'object' || claims === null || !('role' in claims)) return null;
    if (typeof claims.role !== 'string') return null;
    const exp = 'exp' in claims && typeof claims.exp === 'number' ? claims.exp * 1000 : null;
    return { role: claims.role, expiresAtMs: exp };
  } catch {
    return null;
  }
}

/** Live mode takes the least powerful token that works. Returns a message, or null if fine. */
export function tokenProblem(token: string, now: number): string | null {
  const claims = readClaims(token);
  if (!claims) return 'That is not a JWT. Paste the customer’s bearer token.';
  if (claims.role === 'admin') return 'Do not paste an admin token here. Use the customer’s token.';
  if (claims.role !== 'customer') return `This is a ${claims.role} token. Tracking needs the customer’s token.`;
  if (claims.expiresAtMs !== null && claims.expiresAtMs <= now) return 'This token has expired.';
  return null;
}
