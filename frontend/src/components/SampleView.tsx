import { CircleHelp, Play, RefreshCw, RotateCcw, Users } from 'lucide-react';
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { formatDuration } from '../domain/format';
import { isTerminal, type OrderSnapshot, type OrderStatus } from '../domain/order';
import type { LiveState } from '../live/session';
import { sampleMapModel } from '../map/model';
import { type NextStep, type Sample } from '../sample/client';
import { sampleOrderDetail, type SampleState, type SampleStore } from '../sample/store';
import { useClock, useWide } from '../state/hooks';
import type { Connection } from './Header';
import { liveConnection } from './LiveView';
import { OrderTracker, useOrderPanel } from './OrderTracker';
import { RolePanel, RoleSwitch } from './RolePanel';
import { Empty, Notice } from './ui';

export function sampleConnection(state: SampleState | null, live: LiveState | null): Connection {
  if (state?.kind === 'starting') return { text: 'Starting a sample', tone: 'busy' };
  if (state?.kind === 'failed') return { text: 'No live demo', tone: 'bad' };
  if (state?.kind !== 'running' || !live) return { text: 'Not started', tone: 'off' };
  if (!state.reachable) return { text: 'Reconnecting', tone: 'busy' };
  return live.stream ? liveConnection(live) : { text: 'Sample ready', tone: 'ready' };
}

const STATUS: Record<OrderStatus, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  READY: 'Ready',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const STEP_NUMBER: Partial<Record<OrderStatus, number>> = { PLACED: 1, ACCEPTED: 2, READY: 3, PICKED_UP: 4, DELIVERED: 5 };
const NEXT: Record<NonNullable<NextStep['action']>, string> = {
  place: 'Customer places the order',
  pay: 'Mock payment is confirmed',
  accept: 'Restaurant accepts the order',
  ready: 'Restaurant marks the food ready',
  accept_offer: 'Rider accepts the offer',
  pickup: 'Rider picks up the order',
  deliver: 'Rider delivers the order',
};

const secondsLeft = (at: number, now: number): number => Math.max(0, Math.ceil((at - now) / 1000));

function riderFact(sample: Sample, now: number): { text: string; note: string } {
  const name = (id: string) => sample.riders.find((rider) => rider.id === id)?.name ?? 'A rider';
  if (sample.riderId)
    return { text: name(sample.riderId), note: sample.status === 'DELIVERED' ? 'delivered it' : 'assigned' };
  const open = sample.offers.find((offer) => offer.state === 'PENDING' && offer.expiresMs > now);
  if (open) return { text: `Offered to ${name(open.riderId)}`, note: `${Math.min(30, secondsLeft(open.expiresMs, now))}s to accept` };
  if (sample.searchEnded) return { text: 'No rider found', note: 'dispatch stopped looking' };
  if (sample.status === 'READY') return { text: 'Searching', note: 'dispatch worker is choosing' };
  return { text: 'Not assigned', note: 'until Ready' };
}
function nextFact(sample: Sample, now: number): { text: string; note: string } {
  const { next } = sample;
  if (!next) return { text: 'Nothing left to do', note: 'the order is closed' };
  if (sample.searchEnded) return { text: 'Start again', note: 'the search ended after 5 minutes' };
  if (next.action === null) return { text: 'Offer to the nearest rider', note: 'only the dispatch worker can do this' };
  const text = NEXT[next.action];
  if (next.by === 'you') return { text, note: 'your turn' };
  if (next.by === 'nobody') return { text, note: `waiting for you as ${next.role}` };
  const left = next.at === null ? 0 : secondsLeft(next.at, now);
  return { text, note: left > 0 ? `automatic in ${left}s` : 'automatic, any moment' };
}

/** Status, rider and next step. Pinned under the header on small screens. */
export function SampleStatus({ sample, order, className }: { sample: Sample; order: OrderSnapshot | null; className: string }) {
  const now = useClock(500);
  // The stream is newer than the runner's last answer.
  const status = order?.status ?? sample.status;
  const step = status && STEP_NUMBER[status];
  const facts = [
    {
      label: 'Order status',
      text: status ? STATUS[status] : 'Not placed',
      note: status === 'PLACED' ? ((order?.paid ?? sample.paid) ? 'paid' : 'awaiting payment') : step ? `step ${step} of 5` : '',
    },
    { label: 'Rider', ...riderFact(sample, now) },
    { label: 'Next', ...nextFact(sample, now) },
  ];
  return (
    <dl className={`grid grid-cols-2 gap-x-4 gap-y-1.5 px-4 py-2 text-sm sm:grid-cols-[auto_auto_1fr] sm:gap-x-8 wide:px-5 ${className}`}>
      {facts.map(({ label, text, note }) => (
        <div key={label} className="min-w-0 last:max-sm:col-span-2">
          <dt className="text-xs text-ink-3">{label}</dt>
          <dd className="font-medium">
            {text} <span className="num font-normal text-ink-2">{note}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

const SIMULATION = (
  <a className="btn" href="#demo">
    Open the browser simulation
  </a>
);

function Screen({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl space-y-5 px-5 py-12">
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      {children}
      <div className="flex flex-wrap gap-2">{actions}</div>
    </main>
  );
}

function Intro({ store }: { store: SampleStore }) {
  return (
    <Screen
      title="Follow one order through the real backend"
      actions={
        <>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              store.start();
            }}
          >
            <Play size={13} fill="currentColor" aria-hidden="true" />
            Watch a sample order
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              store.start({ role: 'customer', assist: false });
            }}
          >
            <Users size={14} aria-hidden="true" />
            Play the roles yourself
          </button>
        </>
      }
    >
      <p className="max-w-prose text-ink-2">
        A ₹180 order goes from payment to delivery in about a minute. It runs on its own Trayce server with its own
        database, and everything is deleted when you leave.
      </p>
      <ul className="list-disc space-y-1 pl-4 text-sm text-ink-2">
        <li>Real: the API rules, the signed payment webhook, the dispatch worker, offers and the live stream</li>
        <li>Synthetic: the people, the restaurant, the payment provider and the riders’ GPS</li>
      </ul>
    </Screen>
  );
}

const FAILURES: Record<string, { title: string; text: ReactNode }> = {
  UNREACHABLE: {
    title: 'The live demo server is not answering',
    text: (
      <>
        It runs on this computer. Start it with <code className="font-mono text-ink">npm run demo:live</code> in the
        repository root, then try again.
      </>
    ),
  },
  DEMO_BUSY: {
    title: 'Every sample slot is in use',
    text: 'Samples nobody watches close after a minute, so a slot should free up soon.',
  },
  RATE_LIMITED: { title: 'Too many samples were started', text: 'Wait a minute, then try again.' },
  DEMO_START_FAILED: {
    title: 'The sample server did not start',
    text: 'Nothing was left behind. The terminal running the demo server shows the reason.',
  },
};

function Failure({ code, message, store }: { code: string; message: string; store: SampleStore }) {
  const known = FAILURES[code];
  const ended = code === 'DEMO_ENDED' || code === 'UNAUTHORIZED';
  return (
    <Screen
      title={known?.title ?? (ended ? 'This sample has ended' : 'The live demo stopped')}
      actions={
        <>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              store.start();
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {ended ? 'Start a new sample' : 'Try again'}
          </button>
          {SIMULATION}
        </>
      }
    >
      <Notice>
        {known?.text ?? (ended ? `${message || 'It is no longer running.'} Its data was deleted.` : 'Something unexpected happened. Start again, or use the simulation.')}
      </Notice>
      <p className="text-sm text-ink-2">The browser simulation needs no server, but its orders are invented in your browser.</p>
    </Screen>
  );
}

function Lost({ store, live, now }: { store: SampleStore; live: LiveState; now: number }) {
  const { stream } = live;
  const wait = stream?.kind === 'reconnecting' ? secondsLeft(stream.retryAt, now) : 0;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-warn/35 bg-warn/8 px-4 py-2 text-sm wide:px-5">
      <p className="mr-auto">
        <RefreshCw size={14} className="mr-2 inline text-warn" aria-hidden="true" />
        The connection to the sample dropped. Showing the last known state.
        {/* Counting down out loud would drown out everything else. */}
        <span aria-hidden="true" className="num text-ink-2">{wait > 0 ? ` Retrying in ${wait}s.` : ' Retrying…'}</span>
      </p>
      <button
        type="button"
        className="btn"
        onClick={() => {
          store.retry();
        }}
      >
        Retry now
      </button>
      {SIMULATION}
    </div>
  );
}

const QUESTION = 'Where is my order?';

function AskButton() {
  const { ask } = useOrderPanel();
  return (
    <button
      type="button"
      className="btn"
      onClick={() => {
        ask(QUESTION);
      }}
    >
      <CircleHelp size={14} aria-hidden="true" />
      Ask “{QUESTION}”
    </button>
  );
}

function Running({ store, state, live }: { store: SampleStore; state: Extract<SampleState, { kind: 'running' }>; live: LiveState }) {
  const now = useClock();
  const { sample } = state;
  const control = state.wanted ?? sample.control;
  const detail = sampleOrderDetail(live, sample, now);
  const { restaurant, customer } = sample;
  const model = useMemo(() => sampleMapModel(sampleOrderDetail(live, sample, 0), sample), [live, sample]);
  const wide = useWide();
  // Only the first value counts. It frames everyone who takes part.
  const places = [restaurant.location, customer, ...sample.riders.map((rider) => rider.location)];
  const middle = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
  const order = live.order;
  const closed = order !== null && isTerminal(order.status);
  const lost = !closed && (!state.reachable || live.stream?.kind === 'reconnecting');
  const took = closed ? (Date.parse(order.updated_at) - Date.parse(order.created_at)) / 1000 : 0;

  const bar = (
    <>
      {lost && <Lost store={store} live={live} now={now} />}
      <section aria-label="Sample order" className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line py-1 max-wide:px-4 max-wide:py-2 wide:pr-5">
        <SampleStatus sample={sample} order={order} className="max-wide:hidden" />
        <p role="status" className="sr-only">
          {order ? `Order ${STATUS[order.status]}. ${riderFact(sample, 0).text}.` : ''}
        </p>
        <div className="flex flex-wrap items-center gap-2 wide:ml-auto">
          {closed && <p className="num mr-1 text-sm">Delivered {formatDuration(took)} after it was placed.</p>}
          {order && !closed && <AskButton />}
          <button
            type="button"
            className={closed ? 'btn btn-primary' : 'btn'}
            onClick={() => {
              store.restart(control);
            }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            {closed ? 'Run another' : 'Restart'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              store.stop();
            }}
          >
            End
          </button>
        </div>
      </section>
      <RoleSwitch
        control={control}
        onControl={(choice) => {
          store.steer(choice);
        }}
      />
      {state.problem && (
        <div className="border-b border-line px-4 py-2 wide:px-5">
          <Notice>{state.problem}</Notice>
        </div>
      )}
      {control.role && (
        <RolePanel
          role={control.role}
          sample={sample}
          order={detail}
          pending={state.pending}
          onAct={(action, payload) => {
            store.act(action, payload);
          }}
          onRole={(role) => {
            store.steer({ ...control, role });
          }}
        />
      )}
    </>
  );

  return (
    <main>
      <OrderTracker
        detail={detail}
        model={model}
        events={sample.events}
        ask={(question, signal) => store.live.ask(question, signal)}
        pingMs={1500}
        showShops
        center={{ lat: middle(places.map((place) => place.lat)), lng: middle(places.map((place) => place.lng)) }}
        zoom={wide ? 14 : 13.3}
        top={bar}
        waiting={<Empty title="No order yet">The order, its timeline and support appear here once it is placed.</Empty>}
      />
    </main>
  );
}

export function SampleView({ store }: { store: SampleStore | null }) {
  if (!store)
    return (
      <main className="flex flex-col items-center py-16">
        <Empty title="The live demo runs on a local copy">
          This page has no demo server behind it. Run Trayce on your own computer to try it.
        </Empty>
        {SIMULATION}
      </main>
    );
  return <Stage store={store} />;
}

function Stage({ store }: { store: SampleStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const live = useSyncExternalStore(store.live.subscribe, store.live.getState);
  if (state.kind === 'idle') return <Intro store={store} />;
  if (state.kind === 'failed') return <Failure code={state.code} message={state.message} store={store} />;
  if (state.kind === 'starting')
    return (
      <main className="grid place-items-center gap-3 px-5 py-20 text-center">
        <p className="font-medium" role="status">Starting a private Trayce server for you…</p>
        <progress aria-label="Starting the sample" className="w-48" />
      </main>
    );
  return <Running store={store} state={state} live={live} />;
}
