import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffMs, followOrder, SILENCE_LIMIT_MS, type StreamOptions, type StreamState } from '../src/live/stream';
import { frame, order, socket } from './helpers';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const flush = () => vi.advanceTimersByTimeAsync(0);

function follow(responses: ((signal: AbortSignal) => Response)[], extra: Partial<StreamOptions> = {}) {
  const states: StreamState[] = [];
  const statuses: string[] = [];
  const signals: AbortSignal[] = [];
  const fetcher = vi.fn<typeof fetch>((_url, init) => {
    const signal = init?.signal as AbortSignal;
    signals.push(signal);
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason as Error); });
      resolve(next(signal));
    });
  });
  const stop = followOrder({
    url: '/backend/api/orders/o1/track',
    token: 'secret-token',
    expiresAtMs: null,
    onState: (state) => states.push(state),
    onSnapshot: (snapshot) => statuses.push(snapshot.status),
    fetcher,
    random: () => 0,
    ...extra,
  });
  return { states, statuses, signals, fetcher, stop, last: () => states.at(-1) };
}
const refuse = (status: number, code: string, headers: HeadersInit = {}) => () =>
  Response.json({ error: { code, message: 'x' } }, { status, headers });

describe('order stream', () => {
  it('sends the token in a header, never in the URL', async () => {
    const link = socket();
    const run = follow([link.open]);
    await flush();
    const [url, init] = run.fetcher.mock.calls[0] ?? [];
    expect(url).not.toContain('secret-token');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-token');
    run.stop();
  });

  it('goes live on the first snapshot and closes on a terminal status', async () => {
    const link = socket();
    const run = follow([link.open]);
    await flush();
    expect(run.last()).toEqual({ kind: 'connecting' });
    link.send(frame(order()));
    await flush();
    expect(run.last()).toEqual({ kind: 'live' });
    link.send(frame(order({ status: 'DELIVERED' })));
    link.end();
    await flush();
    expect(run.last()).toMatchObject({ kind: 'closed', reason: 'finished' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.fetcher).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['', 'event: message\n', 'event: order\n'])('reads snapshots framed with %j', async (prefix) => {
    const link = socket();
    const run = follow([link.open]);
    await flush();
    link.send(`${prefix}data: ${JSON.stringify(order())}\n\n`);
    link.send('event: other\ndata: not a snapshot\n\n');
    await flush();
    expect(run.statuses).toEqual(['READY']);
    expect(run.last()).toEqual({ kind: 'live' });
    run.stop();
  });

  it('reconnects after a dropped connection and resets the backoff', async () => {
    const [first, second, third] = [socket(), socket(), socket()];
    const run = follow([first.open, second.open, third.open]);
    await flush();
    first.send(frame(order()));
    await flush();
    first.fail();
    await flush();
    expect(run.last()).toMatchObject({ kind: 'reconnecting', attempt: 1 });
    await vi.advanceTimersByTimeAsync(500);
    second.send(frame(order({ rider_id: 'x' })));
    await flush();
    expect(run.last()).toEqual({ kind: 'live' });
    second.end();
    await flush();
    expect(run.last()).toMatchObject({ kind: 'reconnecting', attempt: 1, reason: 'The server closed the stream.' });
    run.stop();
  });

  it('treats 40 silent seconds as a dead link, but heartbeats keep it alive', async () => {
    const [first, second] = [socket(), socket()];
    const run = follow([first.open, second.open]);
    await flush();
    first.send(frame(order()));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      first.send(': keepalive\n\n');
      await flush();
    }
    expect(run.last()).toEqual({ kind: 'live' });
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS);
    expect(run.last()).toMatchObject({ kind: 'reconnecting' });
    run.stop();
  });

  it.each([401, 403, 404])('does not retry HTTP %i', async (status) => {
    const run = follow([refuse(status, 'NOPE')]);
    await flush();
    expect(run.last()).toMatchObject({ kind: 'closed', reason: 'rejected' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run.fetcher).toHaveBeenCalledTimes(1);
  });

  it('waits a full minute after 429 because the backend limits per minute', async () => {
    const link = socket();
    const run = follow([refuse(429, 'RATE_LIMITED'), link.open]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(run.fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.fetcher).toHaveBeenCalledTimes(2);
    run.stop();
  });

  it('survives malformed snapshots and HTML error pages by retrying', async () => {
    const bad = socket();
    const run = follow([
      bad.open,
      () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    ]);
    await flush();
    bad.send('event: order\ndata: {oops\n\n');
    await flush();
    expect(run.last()).toMatchObject({ kind: 'reconnecting', attempt: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(run.last()).toMatchObject({ kind: 'reconnecting', attempt: 2 });
    expect(run.statuses).toEqual([]);
    run.stop();
  });

  it('stops without leaving a request, timer or late update', async () => {
    const link = socket();
    const run = follow([link.open]);
    await flush();
    run.stop();
    expect(run.signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run.fetcher).toHaveBeenCalledTimes(1);
    expect(run.last()).toMatchObject({ kind: 'closed', reason: 'stopped' });
  });

  it('does not reconnect with an expired token', async () => {
    const link = socket();
    const run = follow([link.open], { expiresAtMs: Date.now() + 1_000 });
    await flush();
    await vi.advanceTimersByTimeAsync(800);
    link.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.last()).toMatchObject({ kind: 'closed', reason: 'expired' });
    expect(run.fetcher).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially up to 30 s, with jitter', () => {
    expect([1, 2, 3, 4, 9].map((n) => backoffMs(n, () => 1))).toEqual([1000, 2000, 4000, 8000, 30000]);
    expect(backoffMs(3, () => 0)).toBe(2000);
  });
});
