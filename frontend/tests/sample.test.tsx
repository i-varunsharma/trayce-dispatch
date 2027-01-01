// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { readLocalBase } from '../src/config';
import { InvalidResponseError } from '../src/live/api';
import { GatewayError } from '../src/live/gateway';
import { sampleMapModel } from '../src/map/model';
import { parseSample, SampleClient, WATCH, type Control, type Sample } from '../src/sample/client';
import { sampleOrderDetail, SampleStore, type SampleState } from '../src/sample/store';
import { frame, order, socket } from './helpers';

vi.mock('../src/map/DispatchMap', () => ({ default: () => <div data-testid="map" /> }));
vi.mock('../src/components/SupplyChart', () => ({ default: () => null }));

const KEY = 'key-for-one-sample';
let clock = 0;
/** What the runner answers. Each answer is newer than the last one. */
function body(changes: Record<string, unknown> = {}) {
  return {
    now: Date.now() + ++clock, expires: Date.now() + 900_000, control: { role: null, assist: true },
    order_id: null, status: null, paid: false, rider_id: null,
    next: { action: 'place', role: 'customer', by: 'auto', at: null },
    restaurant: { id: 'r1', name: 'Sample Kitchen', lat: 28.468, lng: 77.063 },
    customer: { lat: 28.477, lng: 77.074 },
    riders: [
      { id: 'rider-1', name: 'Rider 1', lat: 28.46, lng: 77.06, seen_ms: 1000, sending: true, online: true },
      { id: 'rider-2', name: 'Rider 2', lat: 28.48, lng: 77.05, seen_ms: 1000, sending: true, online: true },
    ],
    offers: [], events: [], delay: null, search_ended: false, ...changes,
  };
}
const sample = (changes?: Record<string, unknown>): Sample => parseSample(body(changes));
const offer = { id: 'offer-1', rider_id: 'rider-1', state: 'PENDING', created_ms: 1, expires_ms: Date.now() + 30_000, radius_m: 1000 };

beforeEach(() => {
  location.hash = '';
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('where the demo is offered', () => {
  it.each([
    [undefined, 'localhost', '/live-demo'],
    [undefined, '127.0.0.1', '/live-demo'],
    [undefined, 'trayce.example', null],
    ['', 'localhost', null],
    ['https://demo.example', 'trayce.example', 'https://demo.example'],
    ['http://demo.example', 'trayce.example', null],
  ])('setting %s on %s gives %s', (value, hostname, expected) => {
    expect(readLocalBase(value, hostname, '/live-demo')).toBe(expected);
  });
});

describe('runner answers', () => {
  it('reads a sample without inventing anything', () => {
    expect(sample({ order_id: 'o1', status: 'READY', paid: true, offers: [offer] })).toMatchObject({
      orderId: 'o1', status: 'READY', next: { action: 'place', by: 'auto' }, offers: [{ riderId: 'rider-1', state: 'PENDING' }],
    });
  });
  it.each([
    ['an unknown status', { status: 'TELEPORTED' }],
    ['an unknown role', { control: { role: 'admin', assist: true } }],
    ['an unknown step', { next: { action: 'refund', role: 'customer', by: 'you', at: null } }],
    ['riders that are not a list', { riders: {} }],
    ['an unknown event', { events: [{ id: 1, type: 'MAGIC', at: 1, rider_id: null, offer_id: null }] }],
  ])('rejects %s', (_name, changes) => {
    expect(() => sample(changes)).toThrow(InvalidResponseError);
  });
  it('sends the key as a header, never in the address', async () => {
    const seen: [string, RequestInit][] = [];
    const client = new SampleClient('/live-demo', (url, init) => {
      seen.push([url as string, init ?? {}]);
      return Promise.resolve(Response.json(body()));
    });
    await client.read(KEY, new AbortController().signal);
    await client.end(KEY);
    for (const [url, init] of seen) {
      expect(url).not.toContain(KEY);
      expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
      expect(init.credentials).toBe('omit');
    }
  });
  it('treats an empty proxy error as a runner that is not there', async () => {
    const client = new SampleClient('/live-demo', () => Promise.resolve(new Response('', { status: 502 })));
    await expect(client.start(WATCH, new AbortController().signal)).rejects.toMatchObject({ code: 'UNREACHABLE' });
  });
});

/** A store on a client whose answers the test controls. */
function setup(first: Record<string, unknown> = {}) {
  vi.stubGlobal('fetch', () => new Promise(() => undefined)); // The order stream stays silent.
  const client = {
    baseUrl: '/live-demo',
    start: vi.fn(() => Promise.resolve({ key: KEY, sample: sample(first) })),
    read: vi.fn(() => Promise.resolve(sample(first))),
    steer: vi.fn((_key: string, control: Control) => Promise.resolve(sample({ ...first, control }))),
    act: vi.fn(() => Promise.resolve(sample(first))),
    end: vi.fn(() => Promise.resolve()),
  };
  const store = new SampleStore(client as unknown as SampleClient);
  const running = () => {
    const state = store.getState();
    if (state.kind !== 'running') throw new Error(`Sample is ${state.kind}`);
    return state;
  };
  return { client, store, running, reach: (kind: SampleState['kind']) => vi.waitFor(() => { expect(store.getState().kind).toBe(kind); }) };
}

describe('sample store', () => {
  it('starts one sample for a double click', async () => {
    const { client, store, reach } = setup();
    store.start();
    store.start();
    await reach('running');
    store.start();
    expect(client.start).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it('frees the old sample before it starts the next one', async () => {
    const { client, store, reach } = setup();
    store.start();
    await reach('running');
    let freed!: () => void;
    client.end.mockReturnValueOnce(new Promise<void>((resolve) => { freed = resolve; }));
    store.restart();
    store.restart();
    await Promise.resolve();
    expect(client.end).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(client.start).toHaveBeenCalledTimes(1);
    freed();
    await reach('running');
    expect(client.start).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it('keeps the last state while the runner is silent, then recovers', async () => {
    vi.useFakeTimers();
    const { client, store, running } = setup();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    client.read.mockRejectedValueOnce(new GatewayError('UNREACHABLE', ''));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(running()).toMatchObject({ reachable: false, sample: { restaurant: { name: 'Sample Kitchen' } } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(running().reachable).toBe(true);
    store.stop();
    client.read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.read).not.toHaveBeenCalled();
  });

  it('says when the sample has ended', async () => {
    const { client, store, reach } = setup();
    store.start();
    await reach('running');
    client.read.mockRejectedValueOnce(new GatewayError('DEMO_ENDED', 'Time limit.'));
    store.retry();
    await reach('failed');
    expect(store.getState()).toMatchObject({ code: 'DEMO_ENDED', message: 'Time limit.' });
  });

  it('never steps back to an older answer', async () => {
    const { client, store, running, reach } = setup();
    const old = sample({ status: 'PLACED' });
    client.start.mockResolvedValueOnce({ key: KEY, sample: sample({ status: 'ACCEPTED' }) });
    store.start();
    await reach('running');
    client.read.mockResolvedValueOnce(old);
    store.retry();
    await vi.waitFor(() => { expect(client.read).toHaveBeenCalled(); });
    await Promise.resolve();
    expect(running().sample.status).toBe('ACCEPTED');
    store.stop();
  });

  it('sends one step at a time and explains a refusal', async () => {
    const { client, store, running, reach } = setup();
    store.start();
    await reach('running');
    client.act.mockRejectedValueOnce(new GatewayError('OFFER_EXPIRED', 'x'));
    store.act('accept_offer', { offer_id: 'offer-1' });
    store.act('accept_offer', { offer_id: 'offer-1' });
    await vi.waitFor(() => { expect(running().problem).toMatch(/offer expired/); });
    expect(client.act).toHaveBeenCalledTimes(1);
    expect(running().pending).toBeNull();
    store.stop();
  });

  it('keeps a role chosen while a step is still on its way', async () => {
    const { client, store, running, reach } = setup();
    store.start();
    await reach('running');
    let answer!: (value: Sample) => void;
    client.act.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    store.act('pay');
    store.steer({ role: 'restaurant', assist: false });
    store.steer({ role: 'rider', assist: false });
    expect(running().wanted?.role).toBe('rider');
    expect(client.steer).not.toHaveBeenCalled();
    answer(sample());
    await vi.waitFor(() => { expect(running().sample.control.role).toBe('rider'); });
    expect(client.steer).toHaveBeenCalledTimes(1);
    expect(running()).toMatchObject({ wanted: null, pending: null });
    store.stop();
  });
});

describe('sample map', () => {
  const live = (changes: Parameters<typeof order>[0]) => ({
    kind: 'live', order: order(changes), stream: null, events: [], health: null, error: null,
  }) as unknown as Parameters<typeof sampleOrderDetail>[0];

  it('draws an offer as planned, and an assignment as a real leg', () => {
    const offered = sample({ order_id: 'o1', status: 'READY', offers: [offer] });
    const before = sampleMapModel(sampleOrderDetail(live({}), offered, 0), offered);
    expect(before.legs.map(({ riderId, kind }) => [riderId, kind])).toEqual([['rider-1', 'planned'], [null, 'planned']]);
    const location = { lat: 28.465, lng: 77.061, seen_ms: 2000, online: true };
    const after = sampleMapModel(sampleOrderDetail(live({ rider_id: 'rider-1', rider_location: location }), offered, 0), offered);
    expect(after.legs[0]).toMatchObject({ riderId: 'rider-1', kind: 'pickup', from: { lat: 28.465, lng: 77.061 } });
    expect(after.riders.map(({ name }) => name)).toEqual(['Rider 1', 'Rider 2']);
  });
});

describe('sample view', () => {
  /** A runner that remembers the visitor's role and counts every request. */
  function runner(changes: Record<string, unknown> = {}) {
    const calls: string[] = [];
    const link = socket();
    let control: Control = WATCH;
    const state = { changes };
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/track')) return Promise.resolve(link.open(init.signal as AbortSignal));
      if (!url.startsWith('/live-demo/')) return Promise.resolve(Response.json({ ok: true, queued: 0 }));
      const sent = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
      if (init.method !== 'GET') calls.push(`${init.method ?? ''} ${url.slice('/live-demo'.length)}${sent['action'] ? ` ${sent['action'] as string}` : ''}`);
      if ('role' in sent) control = sent as unknown as Control;
      return Promise.resolve(Response.json({ ...(url.endsWith('/sessions') ? { key: KEY } : {}), ...body({ control, ...state.changes }) }));
    });
    return { calls, link, state };
  }
  const label = () => screen.getByRole('region', { name: 'Data source' }).textContent;

  it('goes from one click to a labelled live order, and cleans up on the way out', async () => {
    const { calls, link } = runner({ order_id: order().id, status: 'READY', paid: true });
    render(<App />);
    expect(label()).toContain('Browser simulation');
    await userEvent.dblClick(screen.getByRole('button', { name: 'Try live demo' }));
    await waitFor(() => { expect(label()).toContain('Live backend · Sample order'); });
    act(() => { link.send(frame(order())); });
    expect(await screen.findAllByText(/step 3 of 5/)).not.toHaveLength(0);
    expect(calls).toEqual(['POST /sessions']);
    expect(document.body.innerHTML + location.href).not.toContain(KEY);
    await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
    await waitFor(() => { expect(calls).toEqual(['POST /sessions', 'DELETE /session']); });
    expect(label()).toContain('Simulated data');
  });

  it('allows only the step the backend expects from the chosen role', async () => {
    const next = { action: 'accept', role: 'restaurant', by: 'you', at: null };
    const { calls, state } = runner({ order_id: order().id, status: 'PLACED', paid: true, next });
    location.hash = '#live-demo';
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Play the roles yourself' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Restaurant' }));
    const panel = within(await screen.findByRole('region', { name: 'Restaurant' }));
    await userEvent.click(panel.getByRole('button', { name: 'Mark food ready' }));
    expect(calls).not.toContain('POST /session/actions ready');
    state.changes = { ...state.changes, status: 'ACCEPTED', next: { ...next, action: 'ready' } };
    const accept = panel.getByRole('button', { name: 'Accept order' });
    await waitFor(() => { expect(accept.getAttribute('aria-disabled')).toBe('false'); });
    await userEvent.dblClick(accept);
    await waitFor(() => { expect(panel.getByRole('button', { name: 'Accept order, done' })).toBe(document.activeElement); });
    expect(calls.filter((call) => call.endsWith(' accept'))).toHaveLength(1);
  });

  it('names the rider an offer belongs to and has no decline button', async () => {
    const { calls } = runner({
      order_id: order().id, status: 'READY', paid: true, offers: [offer],
      next: { action: 'accept_offer', role: 'rider', by: 'you', at: null },
    });
    location.hash = '#live-demo';
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Watch a sample order' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Rider' }));
    const accept = await screen.findByRole('button', { name: 'Accept as Rider 1' });
    expect(screen.getByRole('progressbar', { name: 'Time left for Rider 1 to accept' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /decline/i })).toBeNull();
    await waitFor(() => { expect(accept.getAttribute('aria-disabled')).toBe('false'); });
    await userEvent.click(accept);
    await waitFor(() => { expect(calls).toContain('POST /session/actions accept_offer'); });
  });

  it('offers a retry and the simulation when no runner answers', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 502 })));
    render(<App />);
    await userEvent.click(screen.getByRole('button', { name: 'Try live demo' }));
    expect(await screen.findByText('The live demo server is not answering')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the browser simulation' }).getAttribute('href')).toBe('#demo');
  });
});
