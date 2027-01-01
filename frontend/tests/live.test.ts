import { afterEach, describe, expect, it, vi } from 'vitest';
import { readApiBase } from '../src/config';
import { ApiClient, ApiError, InvalidResponseError, parseOrder, parseSupport } from '../src/live/api';
import { LIVE_EVENT_LIMIT, LiveSession, observedChanges } from '../src/live/session';
import { readClaims, tokenProblem } from '../src/live/token';
import { frame, order, socket, supportBody, token } from './helpers';

afterEach(() => vi.unstubAllGlobals());
const never = new AbortController().signal;

describe('response validation', () => {
  it('accepts a real snapshot and keeps only known fields', () => {
    expect(parseOrder({ ...order(), eta: null, extra: 1 })).toEqual(order());
  });
  it.each([
    ['null', null],
    ['an array', []],
    ['an unknown status', { ...order(), status: 'TELEPORTED' }],
    ['a text total', { ...order(), total: '180' }],
    ['a bad date', { ...order(), updated_at: 'soon' }],
    ['coordinates out of range', { ...order(), delivery_location: { lat: 128, lng: 77 } }],
    ['a half-built rider location', { ...order(), rider_location: { lat: 28, lng: 77 } }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseOrder(value)).toThrow(InvalidResponseError);
  });
  // Only the server hides it. A page that guessed would treat a broken answer as an order without an address.
  it('accepts a hidden destination only when the server says so', () => {
    expect(parseOrder(order({ delivery_location: null })).delivery_location).toBeNull();
    const without: Record<string, unknown> = { ...order() };
    delete without['delivery_location'];
    for (const broken of [without, { ...order(), delivery_location: {} }, { ...order(), delivery_location: { lat: null, lng: null } }])
      expect(() => parseOrder(broken)).toThrow(InvalidResponseError);
  });
  it('accepts the item aliases the backend stores verbatim', () => {
    const { items } = parseOrder({ ...order(), items: [{ sku: 'A1', qty: 2, unit_price: 40 }, { name: 'Tea' }] });
    expect(items).toEqual([
      { name: 'A1', quantity: 2, price: 40 },
      { name: 'Tea', quantity: 1, price: null },
    ]);
  });
  it('never lets a server response pose as a simulated answer', () => {
    expect(() => parseSupport({ source: 'simulated', answer: 'hi' })).toThrow(InvalidResponseError);
  });
});

describe('API client', () => {
  const client = (response: Response) => new ApiClient('/backend', () => Promise.resolve(response));
  it('maps an error body to a readable error', async () => {
    const failing = client(Response.json({ error: { code: 'FORBIDDEN', message: 'x' } }, { status: 403 }));
    const error: unknown = await failing.askSupport('t', 'o', 'q', never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: 'FORBIDDEN', message: 'This token does not own that order.' });
  });
  it('copes with HTML from a proxy, on success and on failure', async () => {
    await expect(client(new Response('<html>', { status: 502 })).health(never)).rejects.toMatchObject({ status: 502 });
    await expect(client(new Response('<html>')).health(never)).rejects.toBeInstanceOf(InvalidResponseError);
  });
});

describe('observed changes', () => {
  it('reports payment, readiness and assignment in causal order', () => {
    const before = order({ status: 'ACCEPTED', paid: true });
    const after = order({ status: 'READY', rider_id: 'rider-a' });
    expect(observedChanges(before, after).map((e) => e.type)).toEqual(['FOOD_READY', 'RIDER_ASSIGNED']);
  });
  it('shows a rider swap as a revocation and a new assignment', () => {
    const changes = observedChanges(order({ rider_id: 'a' }), order({ rider_id: 'b' }));
    expect(changes.map((e) => [e.type, e.riderId])).toEqual([
      ['RIDER_ASSIGNMENT_REVOKED', 'a'],
      ['RIDER_ASSIGNED', 'b'],
    ]);
  });
  it('does not invent steps it missed while offline', () => {
    const changes = observedChanges(order({ status: 'PLACED', paid: false }), order({ status: 'PICKED_UP', rider_id: 'a' }));
    expect(changes.map((e) => e.type)).toEqual(['PAYMENT_CONFIRMED', 'RIDER_ASSIGNED', 'ORDER_PICKED_UP']);
  });
  it('ignores a pure location update', () => {
    expect(observedChanges(order({ rider_id: 'a' }), order({ rider_id: 'a', eta_seconds: 30 }))).toEqual([]);
  });
});

describe('live session', () => {
  it('uses one stream at a time and forgets everything on disconnect', async () => {
    const links = [socket(), socket()];
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return Promise.resolve(links[signals.length - 1]?.response);
    });
    const session = new LiveSession(new ApiClient('/backend'));
    session.connect('o1', token({ role: 'customer' }));
    session.connect('o2', token({ role: 'customer' }));
    await vi.waitFor(() => { expect(signals).toHaveLength(2); });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    links[1]?.send(frame(order()));
    await vi.waitFor(() => { expect(session.getState().order?.status).toBe('READY'); });
    session.disconnect();
    expect(signals[1]?.aborted).toBe(true);
    expect(session.getState()).toMatchObject({ order: null, stream: null, events: [] });
    await expect(session.ask('where')).rejects.toThrow('Connect');
  });

  it('drops a delay check as soon as the order moves on', async () => {
    const link = socket();
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(url.endsWith('/track') ? link.response : Response.json(supportBody())));
    const session = new LiveSession(new ApiClient('/backend'));
    session.connect('o1', token({ role: 'customer' }));
    link.send(frame(order()));
    await vi.waitFor(() => { expect(session.getState().order).not.toBeNull(); });
    await session.ask('Why is it late?');
    expect(session.getState().delay?.assessment.stage).toBe('AWAITING_RIDER');
    link.send(frame(order({ rider_id: 'a' })));
    await vi.waitFor(() => { expect(session.getState().delay).toBeNull(); });
    session.disconnect();
  });

  it('ignores a delay check that payment has overtaken', async () => {
    const link = socket();
    let answer: (response: Response) => void = () => undefined;
    vi.stubGlobal('fetch', (url: string) =>
      url.endsWith('/track') ? Promise.resolve(link.response) : new Promise<Response>((resolve) => { answer = resolve; }));
    const session = new LiveSession(new ApiClient('/backend'));
    session.connect('o1', token({ role: 'customer' }));
    link.send(frame(order({ status: 'PLACED', paid: false })));
    await vi.waitFor(() => { expect(session.getState().order).not.toBeNull(); });
    const asked = session.ask('Why is it late?');
    link.send(frame(order({ status: 'PLACED', paid: true })));
    await vi.waitFor(() => { expect(session.getState().order?.paid).toBe(true); });
    answer(Response.json(supportBody({ status: 'PLACED', stage: 'PAYMENT_PENDING' })));
    await asked;
    expect(session.getState().delay).toBeNull();
    session.disconnect();
  });

  it('bounds the event list', async () => {
    const link = socket();
    vi.stubGlobal('fetch', () => Promise.resolve(link.response));
    const session = new LiveSession(new ApiClient('/backend'));
    session.connect('o1', token({ role: 'customer' }));
    for (let i = 0; i < LIVE_EVENT_LIMIT; i++) link.send(frame(order({ rider_id: i % 2 ? 'a' : 'b' })));
    await vi.waitFor(() => { expect(session.getState().events).toHaveLength(LIVE_EVENT_LIMIT); });
    session.disconnect();
  });
});

describe('token checks', () => {
  const now = 1_000_000;
  it('accepts a current customer token only', () => {
    expect(tokenProblem(token({ role: 'customer', exp: 2_000 }), now)).toBeNull();
    expect(tokenProblem(token({ role: 'customer', exp: 1_000 }), now)).toMatch(/expired/);
    expect(tokenProblem(token({ role: 'admin' }), now)).toMatch(/Do not paste an admin/);
    expect(tokenProblem(token({ role: 'rider' }), now)).toMatch(/rider token/);
  });
  it('rejects a token cut short with an ellipsis instead of retrying forever', () => {
    expect(tokenProblem(`${token({ role: 'customer' }).slice(0, -3)}…`, now)).toMatch(/not a JWT/);
  });
  it.each(['', 'abc', 'a.b.c', 'a..c', `a.${btoa('null')}.c`])('rejects %j', (value) => {
    expect(readClaims(value)).toBeNull();
  });
});

describe('API base configuration', () => {
  it('allows a same-origin path or HTTPS, and plain HTTP only on loopback', () => {
    expect(readApiBase('/backend/')).toBe('/backend');
    expect(readApiBase('https://api.example.com')).toBe('https://api.example.com');
    expect(readApiBase('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    for (const bad of ['http://api.example.com', '//evil.example', 'javascript:alert(1)', 'https://u:p@x.com', 'nope'])
      expect(readApiBase(bad)).toBeNull();
    expect(readApiBase(undefined)).toBe('/backend');
    expect(readApiBase('')).toBeNull();
  });
});
