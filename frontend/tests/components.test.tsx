// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventFeed } from '../src/components/EventFeed';
import { LiveView } from '../src/components/LiveView';
import { OrderInspector, type InspectorTab } from '../src/components/OrderInspector';
import { OrdersTable } from '../src/components/OrdersTable';
import { SupportPanel } from '../src/components/SupportPanel';
import { ErrorBoundary } from '../src/components/ui';
import { ApiClient, ApiError, parseSupport } from '../src/live/api';
import type { LatLng } from '../src/domain/geo';
import { liveOrderDetail, LiveSession } from '../src/live/session';
import { liveMapModel } from '../src/map/model';
import { SimEngine } from '../src/sim/engine';
import { simOrderDetail } from '../src/sim/selectors';
import { useConversation, type AskSupport } from '../src/state/conversation';
import { order, supportBody, token } from './helpers';

beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const nothing = () => undefined;
const idle = { exchanges: [], draft: '', busy: false, setDraft: nothing, send: nothing };

function Support({ ask, orderId = 'o1' }: { ask: AskSupport; orderId?: string }) {
  return <SupportPanel conversation={useConversation(orderId, ask)} simulated={false} />;
}

function world(minutes = 20) {
  const engine = new SimEngine(7);
  engine.advance(minutes * 60_000);
  return engine.snapshot();
}

describe('orders table', () => {
  it('searches, filters, pages and opens an order', async () => {
    const user = userEvent.setup();
    const state = world();
    const onOrder = vi.fn();
    render(<OrdersTable world={state} selectedId={null} onOrder={onOrder} />);
    const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows()).toHaveLength(10);
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText(`11–${state.metrics.active} of ${state.metrics.active}`)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Closed' }));
    expect(rows()).toHaveLength(Math.min(10, state.metrics.delivered + state.metrics.cancelled));
    await user.type(screen.getByRole('searchbox'), 'ORD-1001');
    expect(rows()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'ORD-1001' }));
    expect(onOrder).toHaveBeenCalledTimes(1);
    expect(onOrder).toHaveBeenCalledWith('ORD-1001');
  });

  it('explains an empty result', async () => {
    render(<OrdersTable world={world()} selectedId={null} onOrder={nothing} />);
    await userEvent.type(screen.getByRole('searchbox'), 'zzz');
    expect(screen.getByText('No orders match')).toBeTruthy();
  });
});

describe('event feed', () => {
  it('filters by group and reports when nothing matches', async () => {
    const { events } = world(1);
    render(<EventFeed events={events} onOrder={nothing} emptyHint="hint" />);
    expect(screen.getAllByText('Order placed').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('radio', { name: 'Exceptions' }));
    expect(screen.queryByText('Order placed')).toBeNull();
    expect(screen.getByText('No matching events')).toBeTruthy();
  });
  it('caps how many rows reach the DOM', () => {
    const state = world(90);
    expect(state.events.length).toBe(300);
    render(<EventFeed events={state.events} onOrder={nothing} emptyHint="" />);
    expect(screen.getAllByRole('listitem')).toHaveLength(80);
  });
});

describe('order inspector', () => {
  const inspect = (detail: Parameters<typeof OrderInspector>[0]['order'], tab: InspectorTab = 'overview', onTab: (tab: InspectorTab) => void = nothing) =>
    render(
      <OrderInspector order={detail} tab={tab} onTab={onTab} simulated={false} following={false}
        conversation={idle} onFollow={null} onClose={null} />,
    );

  it('admits what the API does not provide instead of guessing', () => {
    const detail = liveOrderDetail(
      {
        stream: { kind: 'live' }, events: [], delay: null, health: { kind: 'unknown' },
        order: order({ rider_id: 'rider-1', rider_location: { lat: 28.6, lng: 77.2, seen_ms: 1000, online: true }, eta_seconds: 300 }),
      },
      5_000,
    );
    if (!detail) throw new Error('no detail');
    inspect(detail);
    expect(screen.getByText('5 min')).toBeTruthy();
    expect(screen.getByText('Not provided by the API')).toBeTruthy();
    expect(screen.getByText(/no timing data/)).toBeTruthy();
  });

  it('shows no ETA while the rider is offline', () => {
    const detail = liveOrderDetail(
      {
        stream: { kind: 'live' }, events: [], delay: null, health: { kind: 'unknown' },
        order: order({ status: 'PICKED_UP', rider_id: 'r', rider_location: { lat: 28.6, lng: 77.2, seen_ms: 0, online: false } }),
      },
      90_000,
    );
    if (!detail) throw new Error('no detail');
    inspect(detail);
    expect(screen.getByText('No estimate while the rider is offline')).toBeTruthy();
    expect(screen.getByText('Offline, 1m ago')).toBeTruthy();
  });

  it('draws and names no drop-off that the server hides', () => {
    const rider = { rider_id: 'rider-1', rider_location: { lat: 28.6, lng: 77.2, seen_ms: 1000, online: true } };
    const shown = (delivery_location: LatLng | null) => {
      const detail = liveOrderDetail(
        { stream: { kind: 'live' }, events: [], delay: null, health: { kind: 'unknown' }, order: order({ status: 'PICKED_UP', ...rider, delivery_location }) },
        5_000,
      );
      if (!detail) throw new Error('no detail');
      return detail;
    };
    expect(liveMapModel(shown({ lat: 28.62, lng: 77.22 }))).toMatchObject({ drops: [{ location: { lat: 28.62 } }], legs: [{ kind: 'drop' }] });
    expect(liveMapModel(shown(null))).toMatchObject({ riders: [{ id: 'rider-1' }], drops: [], legs: [] });
    inspect(shown(null));
    expect(screen.getByText('Drop-off').parentElement?.textContent).toContain('Not provided by the API');
  });

  it('moves between tabs with the arrow keys', async () => {
    const state = world();
    const id = [...state.orders.keys()].at(-1) ?? '';
    const detail = simOrderDetail(state, id);
    if (!detail) throw new Error('no detail');
    const onTab = vi.fn();
    inspect(detail, 'overview', onTab);
    screen.getByRole('tab', { name: 'Overview' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onTab).toHaveBeenLastCalledWith('timeline');
    await userEvent.keyboard('{ArrowLeft}');
    expect(onTab).toHaveBeenLastCalledWith('support');
  });
});

describe('support panel', () => {
  it('labels where a live answer came from', async () => {
    const ask: AskSupport = () => Promise.resolve(parseSupport(supportBody({ source: 'gemini' })));
    render(<Support ask={ask} />);
    await userEvent.click(screen.getByRole('button', { name: 'Why is it late?' }));
    expect(await screen.findByText('Your food is ready.')).toBeTruthy();
    expect(screen.getByText(/Gemini picked the tool/)).toBeTruthy();
  });

  it('shows a rate limit error and lets the user ask again', async () => {
    const ask = vi.fn<AskSupport>()
      .mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again in a minute.'))
      .mockResolvedValueOnce(parseSupport(supportBody()));
    render(<Support ask={ask} />);
    await userEvent.type(screen.getByRole('textbox'), 'late?{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('Too many requests');
    await userEvent.type(screen.getByRole('textbox'), 'late?{Enter}');
    expect(await screen.findByText('Your food is ready.')).toBeTruthy();
  });

  it('renders markup in an answer as plain text', async () => {
    const answer = '<img src=x onerror=alert(1)>';
    const ask: AskSupport = () => Promise.resolve(parseSupport(supportBody({ answer })));
    const { container } = render(<Support ask={ask} />);
    await userEvent.type(screen.getByRole('textbox'), 'hi{Enter}');
    expect(await screen.findByText(answer)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('cancels a pending question on unmount', async () => {
    let signal: AbortSignal | undefined;
    const { unmount } = render(
      <Support ask={(_question, s) => { signal = s; return new Promise(nothing); }} />,
    );
    await userEvent.type(screen.getByRole('textbox'), 'hi{Enter}');
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});

describe('live view', () => {
  it('says so when the build has no backend address', () => {
    render(<LiveView session={null} />);
    expect(screen.getByText('Live mode is not configured')).toBeTruthy();
  });

  it('rejects the wrong token locally and reports a refused one', async () => {
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(url.endsWith('/health')
        ? Response.json({ ok: true, queued: 0 })
        : Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
    vi.stubGlobal('fetch', fetcher);
    const user = userEvent.setup();
    render(<LiveView session={new LiveSession(new ApiClient('/backend'))} />);
    const tracked = () => fetcher.mock.calls.filter(([url]) => url.endsWith('/track'));
    await user.type(screen.getByLabelText('Order ID'), 'o1');
    await user.type(screen.getByLabelText(/Customer token/), token({ role: 'admin' }));
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(screen.getByRole('alert').textContent).toContain('admin token');
    expect(tracked()).toHaveLength(0);
    await user.clear(screen.getByLabelText(/Customer token/));
    await user.type(screen.getByLabelText(/Customer token/), token({ role: 'customer' }));
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('does not own that order'); });
    expect(tracked()).toHaveLength(1);
  });
});

describe('error boundary', () => {
  it('contains a crash and can recover', async () => {
    vi.spyOn(console, 'error').mockImplementation(nothing);
    let broken = true;
    const Panel = () => {
      if (broken) throw new Error('boom');
      return <p>Recovered</p>;
    };
    render(<ErrorBoundary what="The map"><Panel /></ErrorBoundary>);
    expect(screen.getByText('The map could not be shown')).toBeTruthy();
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Recovered')).toBeTruthy();
  });
});
