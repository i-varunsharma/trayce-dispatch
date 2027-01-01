// JSON requests to the live demo runner and to the backend's account routes.

/** `code` is the server's own. UNREACHABLE means that nothing answered. */
export class GatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export async function gatewayRequest(
  fetcher: typeof fetch,
  url: string,
  request: {
    method: 'GET' | 'POST';
    body?: unknown;
    signal: AbortSignal;
    /** The live demo sends a key. Without one, the browser sends its own login cookie. */
    key?: string | null;
    headers?: Record<string, string>;
  },
): Promise<unknown> {
  const { method, body, signal, key, headers } = request;
  let response: Response;
  try {
    response = await fetcher(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
      credentials: key === undefined ? 'same-origin' : 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new GatewayError('UNREACHABLE', error instanceof Error ? error.message : 'Request failed');
  }
  const answer: unknown = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (response.ok && answer !== null) return answer;
  // When the server is down, the proxy answers with an error page of its own.
  const failure = typeof answer === 'object' && answer !== null && 'error' in answer ? answer.error : null;
  if (typeof failure === 'object' && failure !== null && 'code' in failure && typeof failure.code === 'string')
    throw new GatewayError(failure.code, 'message' in failure && typeof failure.message === 'string' ? failure.message : '');
  throw new GatewayError('UNREACHABLE', `HTTP ${response.status}`);
}
