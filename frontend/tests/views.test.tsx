// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { DemoView } from '../src/components/DemoView';
import { LiveView } from '../src/components/LiveView';
import { ErrorBoundary } from '../src/components/ui';
import { ApiClient } from '../src/live/api';
import { LiveSession } from '../src/live/session';
import { SimulationStore } from '../src/sim/store';
import { frame, order, socket, supportBody, token } from './helpers';

// WebGL and layout do not exist in jsdom. The stubs show what the views pass down.
vi.mock('../src/map/DispatchMap', () => ({
  default: (props: { selection: { id: string } | null; followId: string | null; children?: React.ReactNode }) => (
    <div data-testid="map" data-selected={props.selection?.id ?? ''} data-follow={props.followId ?? ''}>
      {props.children}
    </div>
  ),
}));
vi.mock('../src/components/SupplyChart', () => ({ default: () => null }));

let wide = true;
beforeEach(() => {
  wide = true;
  location.hash = '';
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('reduce') ? false : wide,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const map = () => screen.findByTestId('map');
const feed = () => screen.getByRole('list', { name: 'Events, newest first' });

/** A demo whose clock moves only when the test says so. */
function demo() {
  const store = new SimulationStore();
  store.pause();
  render(<DemoView store={store} />);
  const engine = (store as unknown as { engine: { advance: (ms: number) => void } }).engine;
  const advance = (minutes: number) => {
    act(() => {
      engine.advance(minutes * 60_000);
      store.setSpeed(10); // Publishes a new snapshot.
    });
  };
  return { store, advance };
}

describe('data source label', () => {
  it('opens both modes by saying where the data comes from', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ ok: true, queued: 0 })));
    render(<App />);
    const label = () => screen.getByRole('region', { name: 'Data source' }).textContent;
    expect(label()).toContain('Simulated data');
    expect(label()).not.toContain('Real backend data');
    await userEvent.click(screen.getByRole('radio', { name: 'Live order' }));
    await waitFor(() => { expect(label()).toContain('Real backend'); });
    expect(label()).not.toContain('Simulated data');
    await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
    await waitFor(() => { expect(label()).toContain('Simulated data'); });
  });

  it('claims real data only once an order has arrived', async () => {
    location.hash = '#live';
    const link = socket();
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(url.endsWith('/health') ? Response.json({ ok: true, queued: 0 }) : link.response));
    render(<App />);
    const label = () => screen.getByRole('region', { name: 'Data source' }).textContent;
    expect(label()).toContain('No order loaded yet');
    expect(label()).not.toContain('Real backend data');
    await userEvent.type(screen.getByLabelText('Order ID'), 'order-9');
    await userEvent.type(screen.getByLabelText(/Customer token/), token({ role: 'customer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    act(() => { link.send(frame(order())); });
    await waitFor(() => { expect(label()).toContain('Real backend data'); });
    expect(label()).not.toContain('No order loaded yet');
  });
});

describe('demo view', () => {
  it('stays paused after a visit to live mode', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    render(<App />);
    const status = () => screen.getByRole('status').textContent;
    expect(status()).toBe('Simulation running');
    await userEvent.click(screen.getByRole('button', { name: /^Pause/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'Live order' }));
    await waitFor(() => { expect(status()).not.toContain('Simulation'); });
    await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
    await waitFor(() => { expect(status()).toBe('Simulation paused'); });
  });

  it('drops the selection when a closed order leaves the simulation', async () => {
    const { advance } = demo();
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    await userEvent.type(screen.getByRole('searchbox'), 'ORD-1001');
    await userEvent.click(within(screen.getByRole('table')).getByRole('button', { name: 'ORD-1001' }));
    expect((await map()).dataset['selected']).toBe('ORD-1001');
    advance(120);
    expect((await map()).dataset['selected']).toBe('');
    expect(feed()).toBeTruthy();
  });

  it('moves focus into the order opened from the feed, then back, and keeps the filter', async () => {
    demo();
    await userEvent.click(screen.getByRole('radio', { name: 'Delivery' }));
    const row = within(feed()).getAllByRole('button')[2] as HTMLElement;
    row.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Overview' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close order' }));
    expect(document.activeElement).toBe(row);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Delivery' }).checked).toBe(true);
  });

  it('moves focus into an order opened while a rider is selected', async () => {
    demo();
    const rider = () => within(screen.getByRole('region', { name: 'Rider capacity' })).getAllByRole('button')[4] as HTMLElement;
    await userEvent.click(rider());
    (within(feed()).getAllByRole('button')[1] as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Overview' }));

    await userEvent.click(rider());
    const card = await screen.findByRole('region', { name: 'Rider details' });
    (within(card).getAllByRole('button', { name: /^ORD-/ })[0] as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Overview' }));
  });

  it('starts a new conversation when an order is closed and opened again', async () => {
    demo();
    const open = () => userEvent.click(within(screen.getByRole('table')).getAllByRole('button')[0] as HTMLElement);
    await open();
    await userEvent.click(screen.getByRole('tab', { name: 'Support' }));
    await userEvent.click(screen.getByRole('button', { name: 'Where is my order?' }));
    await screen.findByText(/Simulated\. No AI model/);
    await userEvent.click(screen.getByRole('button', { name: 'Close order' }));
    await open();
    expect(screen.queryByText(/Simulated\. No AI model/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Where is my order?' })).toBeTruthy();
  });

  it('keeps the support conversation when the user looks at another tab', async () => {
    demo();
    await userEvent.click(within(screen.getByRole('table')).getAllByRole('button')[0] as HTMLElement);
    await userEvent.click(screen.getByRole('tab', { name: 'Support' }));
    await userEvent.click(screen.getByRole('button', { name: 'Where is my order?' }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Your question' }));
    await screen.findByText(/Simulated\. No AI model/);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'half typed');
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Support' }));
    expect(screen.getByText(/Simulated\. No AI model/)).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your question' }).value).toBe('half typed');
    await userEvent.click(within(screen.getByRole('table')).getAllByRole('button')[1] as HTMLElement);
    expect(screen.queryByText(/Simulated\. No AI model/)).toBeNull();
  });

  it('stops following a rider who lost the order', async () => {
    const { advance } = demo();
    await userEvent.click(screen.getByRole('button', { name: 'Rider goes offline' }));
    await userEvent.click(screen.getByRole('button', { name: /^Pause/ }));
    advance(0.5);
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await userEvent.click(screen.getByRole('button', { name: 'Follow on map' }));
    expect((await map()).dataset['follow']).toMatch(/^RDR-/);
    advance(1.5);
    expect((await map()).dataset['follow']).toBe('');
    expect(screen.getByRole('button', { name: 'Follow on map' })).toBeTruthy();
  });

  it('does not blame the API for a field missing from a closed simulated order', async () => {
    demo();
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    await userEvent.click(within(screen.getByRole('table')).getAllByRole('button')[0] as HTMLElement);
    expect(screen.queryByText('Not provided by the API')).toBeNull();
  });
});

describe('live view', () => {
  const live = (track: (init: RequestInit) => Promise<Response>, health = () => Response.json({ ok: true, queued: 0 })) => {
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('/health')) return Promise.resolve(health());
      if (url.endsWith('/ask')) return Promise.resolve(Response.json(supportBody({ order_id: order().id })));
      return track(init);
    });
    const session = new LiveSession(new ApiClient('/backend'));
    render(<LiveView session={session} />);
    return session;
  };
  const connect = async () => {
    await userEvent.clear(screen.getByLabelText('Order ID'));
    await userEvent.type(screen.getByLabelText('Order ID'), 'order-9');
    await userEvent.type(screen.getByLabelText(/Customer token/), token({ role: 'customer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
  };

  it('keeps the order ID, but not the token, after a refusal', async () => {
    live(() => Promise.resolve(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })));
    await connect();
    expect((await screen.findByRole('alert')).textContent).toContain('No order has that ID');
    expect(screen.getByLabelText<HTMLInputElement>('Order ID').value).toBe('order-9');
    expect(screen.getByLabelText<HTMLInputElement>(/Customer token/).value).toBe('');
  });

  it('claims a last known state only once there is one', async () => {
    live(() => Promise.reject(new TypeError('network')));
    await connect();
    expect((await screen.findByText(/Retrying in/)).textContent).not.toContain('last known state');
  });

  it('tells an unreachable backend from one with stalled dispatch', async () => {
    live(() => new Promise(() => undefined), () => Response.json({ ok: false, queued: 3 }, { status: 503 }));
    expect(await screen.findByText(/reports a dispatch problem/)).toBeTruthy();
    cleanup();
    live(() => new Promise(() => undefined), () => new Response('Bad gateway', { status: 502 }));
    expect(await screen.findByText(/cannot be reached right now/)).toBeTruthy();
    cleanup();
    live(() => new Promise(() => undefined), () => Response.json({ ok: false, queued: null }, { status: 503 }));
    expect(await screen.findByText(/cannot read its database/)).toBeTruthy();
  });

  it('does not pull the page to the support panel while nothing has been asked', async () => {
    const link = socket();
    live(() => Promise.resolve(link.response));
    await connect();
    act(() => { link.send(frame(order())); });
    await userEvent.click(await screen.findByRole('tab', { name: 'Support' }));
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    act(() => { link.send(frame(order({ status: 'ACCEPTED' }))); });
    await screen.findByText('Restaurant accepted');
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('does not start following again when the same rider gets the order back', async () => {
    const link = socket();
    live(() => Promise.resolve(link.response));
    await connect();
    const held = { rider_id: 'rider-a', rider_location: { lat: 28.6, lng: 77.2, seen_ms: Date.now(), online: true } };
    act(() => { link.send(frame(order(held))); });
    await userEvent.click(await screen.findByRole('button', { name: 'Follow on map' }));
    act(() => { link.send(frame(order({ rider_id: null, rider_location: null }))); });
    await waitFor(async () => { expect((await map()).dataset['follow']).toBe(''); });
    act(() => { link.send(frame(order(held))); });
    expect(await screen.findByRole('button', { name: 'Follow on map' })).toBeTruthy();
    expect((await map()).dataset['follow']).toBe('');
  });

  it('keeps an answer across tabs, and forgets it and the follow state on disconnect', async () => {
    const link = socket();
    live(() => Promise.resolve(link.response));
    await connect();
    const seen = { lat: 28.6, lng: 77.2, seen_ms: Date.now(), online: true };
    act(() => { link.send(frame(order({ rider_id: 'rider-a', rider_location: seen }))); });
    await userEvent.click(await screen.findByRole('button', { name: 'Follow on map' }));
    expect((await map()).dataset['follow']).toBe('rider-a');
    act(() => { link.send(frame(order({ rider_id: 'rider-b', rider_location: seen }))); });
    await waitFor(async () => { expect((await map()).dataset['follow']).toBe(''); });
    await userEvent.click(screen.getByRole('tab', { name: 'Support' }));
    await userEvent.click(screen.getByRole('button', { name: 'Why is it late?' }));
    await screen.findByText('Your food is ready.');
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    expect(screen.getByText(/of the 3m review limit/)).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: 'Support' }));
    expect(screen.getByText('Your food is ready.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(screen.queryByText('Your food is ready.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
  });
});

describe('failed download', () => {
  it('offers a reload, because the browser remembers a failed import', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Panel = () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/x.js');
    };
    render(<ErrorBoundary what="The map"><Panel /></ErrorBoundary>);
    expect(screen.getByRole('button', { name: 'Reload the page' })).toBeTruthy();
  });
});
