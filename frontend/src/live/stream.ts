import { isTerminal, type OrderSnapshot, type OrderStatus } from '../domain/order';
import { ApiError, InvalidResponseError, parseOrder, toApiError } from './api';
import { SseParser } from './sse';

export type StreamState =
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'reconnecting'; attempt: number; retryAt: number; reason: string }
  | { kind: 'closed'; reason: 'finished' | 'expired' | 'rejected' | 'stopped'; message: string };

export interface StreamOptions {
  url: string;
  /** Null for a logged-in account, whose cookie the browser sends itself. */
  token: string | null;
  /** From the JWT `exp` claim, or null when it cannot be read. */
  expiresAtMs: number | null;
  onSnapshot: (order: OrderSnapshot) => void;
  onState: (state: StreamState) => void;
  fetcher?: typeof fetch;
  random?: () => number;
}

/** The backend sends a comment after 15 idle seconds, so 40 s of silence means a dead link. */
export const SILENCE_LIMIT_MS = 40_000;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

/** Exponential backoff with jitter, so many clients do not return in the same instant. */
export function backoffMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const isFatal = (error: unknown): error is ApiError =>
  error instanceof ApiError && [400, 401, 403, 404].includes(error.status);

/**
 * Follows one order until it closes, the token expires or the caller stops it.
 * Exactly one request is open at a time. Returns the stop function.
 */
export function followOrder(options: StreamOptions): () => void {
  const { url, token, expiresAtMs, onSnapshot, onState } = options;
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const random = options.random ?? Math.random;
  let stopped = false;
  let attempt = 0;
  let request: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;

  /** True once the caller stopped, or a newer request replaced this one. */
  const superseded = (current: AbortController) => stopped || request !== current;
  const expired = () => expiresAtMs !== null && Date.now() >= expiresAtMs;

  function release() {
    clearTimeout(retryTimer);
    clearTimeout(silenceTimer);
    request?.abort();
    request = null;
  }
  function close(state: Extract<StreamState, { kind: 'closed' }>) {
    if (stopped) return;
    stopped = true;
    release();
    onState(state);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    if (expired()) {
      close({ kind: 'closed', reason: 'expired', message: 'The token expired.' });
      return;
    }
    const current = new AbortController();
    request = current;
    const outcome: { finalStatus: OrderStatus | null; failure: unknown } = {
      finalStatus: null,
      failure: null,
    };
    const watch = () => {
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        current.abort(new Error('No data for 40 s'));
      }, SILENCE_LIMIT_MS);
    };
    try {
      watch();
      const response = await fetcher(url, {
        headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), accept: 'text/event-stream' },
        cache: 'no-store',
        credentials: token === null ? 'same-origin' : 'omit',
        referrerPolicy: 'no-referrer',
        signal: current.signal,
      });
      if (!response.ok) throw await toApiError(response);
      if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream'))
        throw new InvalidResponseError('not an event stream');
      const parser = new SseParser(({ event, data }) => {
        // Unnamed frames arrive as "message". Older backends named them "order".
        if ((event !== 'message' && event !== 'order') || stopped) return;
        let snapshot: OrderSnapshot;
        try {
          snapshot = parseOrder(JSON.parse(data));
        } catch (error) {
          throw error instanceof InvalidResponseError ? error : new InvalidResponseError('not JSON');
        }
        // Only a valid snapshot proves the link works, so only that resets the backoff.
        attempt = 0;
        onState({ kind: 'live' });
        onSnapshot(snapshot);
        if (isTerminal(snapshot.status)) outcome.finalStatus = snapshot.status;
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          watch();
          parser.feed(decoder.decode(value, { stream: true }));
        }
      } finally {
        reader.cancel().catch(() => undefined);
      }
    } catch (error) {
      outcome.failure = error;
    }
    clearTimeout(silenceTimer);
    if (superseded(current)) return;
    current.abort();
    const { finalStatus, failure } = outcome;
    if (finalStatus !== null) {
      const message = finalStatus === 'DELIVERED' ? 'Order delivered.' : 'Order cancelled.';
      close({ kind: 'closed', reason: 'finished', message });
      return;
    }
    if (isFatal(failure)) {
      close({ kind: 'closed', reason: failure.status === 401 && expired() ? 'expired' : 'rejected', message: failure.message });
      return;
    }
    retry(failure);
  }

  function retry(failure: unknown) {
    attempt++;
    const asked = failure instanceof ApiError ? failure.retryAfterMs : null;
    // The backend's limiter uses one-minute windows and sends no Retry-After.
    const limited = failure instanceof ApiError && failure.status === 429 ? 60_000 : 0;
    const wait = Math.min(120_000, Math.max(asked ?? limited, backoffMs(attempt, random)));
    const reason =
      failure instanceof ApiError || failure instanceof InvalidResponseError
        ? failure.message
        : failure === null
          ? 'The server closed the stream.'
          : 'The connection dropped.';
    onState({ kind: 'reconnecting', attempt, retryAt: Date.now() + wait, reason });
    retryTimer = setTimeout(() => void connect(), wait);
  }

  onState({ kind: 'connecting' });
  void connect();
  return () => {
    close({ kind: 'closed', reason: 'stopped', message: 'Disconnected.' });
  };
}
