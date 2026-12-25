import { KeyRound, RefreshCw, Unplug } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { API_DOCS_URL } from '../config';
import { formatDuration } from '../domain/format';
import { liveOrderDetail, type HealthState, type LiveSession, type LiveState } from '../live/session';
import { tokenProblem } from '../live/token';
import { liveMapModel } from '../map/model';
import { useConversation } from '../state/conversation';
import { useClock } from '../state/hooks';
import { EventFeed } from './EventFeed';
import type { Connection } from './Header';
import { OrderInspector, type InspectorTab } from './OrderInspector';
import { Empty, ErrorBoundary, Notice } from './ui';

const DispatchMap = lazy(() => import('../map/DispatchMap'));

export function liveConnection(state: LiveState): Connection {
  const { stream, health } = state;
  if (stream?.kind === 'live') return { text: 'Live', tone: 'good' };
  if (stream?.kind === 'connecting') return { text: 'Connecting', tone: 'busy' };
  if (stream?.kind === 'reconnecting') return { text: 'Reconnecting', tone: 'busy' };
  if (stream?.kind === 'closed' && state.order) return { text: 'Stream ended', tone: 'off' };
  if (health.kind === 'up')
    return health.health.ok ? { text: 'Backend ready', tone: 'ready' } : { text: 'Backend degraded', tone: 'busy' };
  if (health.kind === 'down') return { text: 'Backend unreachable', tone: 'bad' };
  return { text: 'Not connected', tone: 'off' };
}

function healthNote(health: HealthState): string | null {
  if (health.kind === 'down') return 'The backend cannot be reached right now, so connecting will probably fail.';
  if (health.kind !== 'up' || health.health.ok) return null;
  // The backend counts its queue for every health check. No count means the database did not answer.
  return health.health.queued === null
    ? 'The backend is running but cannot read its database, so connecting will probably fail.'
    : 'The backend is running but reports a dispatch problem. Tracking may still work.';
}

function ConnectForm(props: {
  health: HealthState;
  error: string | null;
  initialOrderId: string;
  onConnect: (orderId: string, token: string) => void;
}) {
  const [orderId, setOrderId] = useState(props.initialOrderId);
  const [token, setToken] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const shown = problem ?? props.error;
  const note = healthNote(props.health);
  return (
    <div className="mx-auto grid max-w-4xl gap-10 px-5 py-12 md:grid-cols-[1fr_17rem]">
      <form
        className="space-y-5"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          const secret = token.trim().replace(/^Bearer\s+/i, '');
          const issue = orderId.trim() ? tokenProblem(secret, Date.now()) : 'Enter an order ID.';
          setProblem(issue);
          if (issue) return;
          setToken('');
          props.onConnect(orderId.trim(), secret);
        }}
      >
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Track one live order</h2>
          <p className="mt-1.5 max-w-prose text-ink-2">
            Streams updates for a single order from the Trayce API, using the customer’s own token.
          </p>
        </div>
        {note && <p className="rounded-md border border-warn/35 bg-warn/8 px-3 py-2 text-sm">{note}</p>}
        {shown && <Notice>{shown}</Notice>}
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Order ID</span>
          <input
            className="field font-mono"
            value={orderId}
            spellCheck={false}
            onChange={(event) => {
              setOrderId(event.target.value);
            }}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Customer token</span>
          <input
            type="password"
            className="field font-mono"
            autoComplete="off"
            value={token}
            aria-describedby="token-note"
            onChange={(event) => {
              setToken(event.target.value);
            }}
          />
          <span id="token-note" className="block text-xs text-ink-3">
            Kept in this tab’s memory only. Disconnecting or reloading forgets it.
          </span>
        </label>
        <button type="submit" className="btn btn-primary">
          <KeyRound size={14} aria-hidden="true" />
          Connect
        </button>
      </form>
      <div className="space-y-5 text-sm md:border-l md:border-line md:pl-8">
        <div>
          <h3 className="font-semibold">What you will see</h3>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-ink-2">
            <li>Status, payment, items and ETA</li>
            <li>The rider’s position as it changes</li>
            <li>Support answers from the backend</li>
          </ul>
        </div>
        <div>
          <h3 className="font-semibold">Why not the whole fleet?</h3>
          <p className="mt-1.5 text-ink-2">
            The API lets a customer read only their own orders, and has no fleet endpoint.
          </p>
        </div>
        <div>
          <h3 className="font-semibold">No order to hand?</h3>
          <p className="mt-1.5 text-ink-2">
            The{' '}
            <a className="text-ink underline underline-offset-4 hover:text-accent" href="#demo">
              simulated demo
            </a>{' '}
            shows the full dispatch view without one.
          </p>
        </div>
        <a className="inline-block text-accent underline-offset-4 hover:underline" href={API_DOCS_URL} target="_blank" rel="noreferrer">
          Read the API contract
        </a>
      </div>
    </div>
  );
}

function StreamBanner({ state, now, onDisconnect }: { state: LiveState; now: number; onDisconnect: () => void }) {
  const { stream } = state;
  if (!stream) return null;
  const message = {
    connecting: () => 'Opening the event stream…',
    live: () => 'Streaming updates from the backend.',
    reconnecting: () =>
      stream.kind === 'reconnecting'
        ? `${stream.reason} Retrying in ${formatDuration(Math.ceil(Math.max(0, stream.retryAt - now) / 1000))}.${state.order ? ' Showing the last known state.' : ''}`
        : '',
    closed: () => (stream.kind === 'closed' ? `${stream.message} The stream has ended.` : ''),
  }[stream.kind]();
  return (
    <div className="flex min-h-12 items-center gap-3 border-b border-line px-4 py-2 text-sm wide:px-5">
      {stream.kind === 'reconnecting' && <RefreshCw size={14} className="shrink-0 text-warn" aria-hidden="true" />}
      <p className="num mr-auto">{message}</p>
      <button type="button" className="btn" onClick={onDisconnect}>
        <Unplug size={14} aria-hidden="true" />
        Disconnect
      </button>
    </div>
  );
}

export function LiveView({ session }: { session: LiveSession | null }) {
  if (!session)
    return (
      <main className="py-16">
        <Empty title="Live mode is not configured">
          This build has no backend address. Set VITE_API_BASE_URL and rebuild to track a real order. The simulated demo
          works without it.
        </Empty>
      </main>
    );
  return <Connected session={session} />;
}

function Connected({ session }: { session: LiveSession }) {
  const state = useSyncExternalStore(session.subscribe, session.getState);
  // The ID is not a secret, so a refused token does not mean pasting it again.
  const [orderId, setOrderId] = useState('');
  const { stream, order } = state;

  useEffect(() => session.watchHealth(), [session]);
  // Leaving live mode closes the stream and drops the token.
  useEffect(
    () => () => {
      session.disconnect();
    },
    [session],
  );

  const rejected = stream?.kind === 'closed' && !order ? stream.message : null;
  return (
    <main>
      {!stream || rejected ? (
        <ConnectForm
          health={state.health}
          error={rejected}
          initialOrderId={orderId}
          onConnect={(id, secret) => {
            setOrderId(id);
            session.connect(id, secret);
          }}
        />
      ) : (
        <Tracker session={session} state={state} />
      )}
    </main>
  );
}

/** Mounted for one connection, so the tab, follow state and conversation end with it. */
function Tracker({ session, state }: { session: LiveSession; state: LiveState }) {
  const now = useClock();
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [followId, setFollowId] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);

  const detail = liveOrderDetail(state, now);
  const model = useMemo(() => {
    const order = liveOrderDetail(state, 0);
    return order && liveMapModel(order);
  }, [state]);
  const conversation = useConversation(detail?.id ?? null, (question, signal) => session.ask(question, signal));

  const followTarget = detail?.rider?.location ? detail.rider.id : null;
  // After a reassignment the old rider is gone, so following ends for good.
  if (followId !== null && followId !== followTarget) setFollowId(null);
  const selection = detail ? ({ kind: 'order', id: detail.id } as const) : null;

  /** On small screens the panel sits below the map, so focus also brings it into view. */
  function show(next: InspectorTab) {
    setTab(next);
    requestAnimationFrame(() => {
      panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  }

  return (
    <div className="wide:grid wide:grid-cols-[minmax(0,1fr)_23.5rem]">
      <div className="flex min-w-0 flex-col">
        <StreamBanner
          state={state}
          now={now}
          onDisconnect={() => {
            session.disconnect();
          }}
        />
        <div className="h-[55dvh] wide:h-auto wide:min-h-96 wide:flex-1">
          {detail && model ? (
            <ErrorBoundary what="The map">
              <Suspense fallback={<p className="grid h-full place-content-center text-sm text-ink-2">Loading map…</p>}>
                <DispatchMap
                  model={model}
                  center={detail.customer.location}
                  selection={selection}
                  onSelect={(next) => {
                    if (next?.kind === 'rider') setFollowId(next.id);
                    else show('overview');
                  }}
                  pingMs={1000}
                  followId={followId}
                  onFollow={setFollowId}
                  followTarget={followTarget}
                  showShops={false}
                />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <Empty title="Waiting for the first update">The backend sends the current state as soon as it accepts the token.</Empty>
          )}
        </div>
        <div className="flex h-72 flex-col border-t border-line">
          <EventFeed
            events={state.events}
            onOrder={() => {
              show('timeline');
            }}
            emptyHint="Changes appear here as they happen."
          />
        </div>
      </div>
      <aside
        ref={panel}
        aria-label="Order details"
        className="flex min-h-0 flex-col border-line bg-panel max-wide:border-t wide:sticky wide:top-(--head) wide:h-[calc(100dvh-var(--head))] wide:border-l"
      >
        {detail && (
          <OrderInspector
            order={detail}
            tab={tab}
            onTab={setTab}
            conversation={conversation}
            simulated={false}
            following={followId !== null}
            onFollow={(id) => {
              setFollowId(followId ? null : id);
            }}
            onClose={null}
          />
        )}
      </aside>
    </div>
  );
}
