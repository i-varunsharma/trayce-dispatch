import { ArrowRight, Check, CircleHelp, ListTree, MapPin, MapPinOff } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { formatAgo, formatClock, formatDistance, formatDuration, formatEta, formatMoney } from '../domain/format';
import { meters } from '../domain/geo';
import { delayLabel, EVENT_META, STAGE_LABELS, type Tone } from '../domain/labels';
import { isTerminal, OFFER_LIFETIME_MS, OFFLINE_AFTER_MS } from '../domain/order';
import type { Control, Role, Sample, SampleAction, SampleRider, StepAction } from '../sample/client';
import type { OrderDetail } from '../state/detail';
import { useClock } from '../state/hooks';
import { useOrderPanel } from './OrderTracker';
import { Dot, Segmented, Status } from './ui';

const ROLE_NAMES: Record<Role, string> = {
  customer: 'Customer',
  restaurant: 'Restaurant',
  rider: 'Rider',
  operations: 'Operations',
};
const OPTIONS: { value: Role | 'watch'; label: string }[] = [
  { value: 'watch', label: 'Watch' },
  { value: 'customer', label: 'Customer' },
  { value: 'restaurant', label: 'Restaurant' },
  { value: 'rider', label: 'Rider' },
  { value: 'operations', label: 'Operations' },
];

/** The visitor's part in their own sample. It never signs them in as anyone. */
export function RoleSwitch({ control, onControl }: { control: Control; onControl: (control: Control) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-4 py-2 wide:px-5">
      <Segmented
        legend="Your role in this sample"
        value={control.role ?? 'watch'}
        options={OPTIONS}
        onChange={(value) => {
          onControl(value === 'watch' ? { role: null, assist: true } : { role: value, assist: control.assist });
        }}
      />
      {control.role ? (
        <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4"
            checked={control.assist}
            onChange={(event) => {
              onControl({ ...control, assist: event.target.checked });
            }}
          />
          Automate the other roles
        </label>
      ) : (
        <p className="text-sm text-ink-2">Every step is automatic. Pick a role to take part.</p>
      )}
    </div>
  );
}

interface PanelProps {
  role: Role;
  sample: Sample;
  order: OrderDetail | null;
  pending: SampleAction | 'control' | null;
  onAct: (action: SampleAction, payload?: Record<string, string>) => void;
  onRole: (role: Role) => void;
}

/**
 * The steps a role can take. Each stays a focusable button in every state, so
 * keyboard focus survives the click that finishes a step.
 */
function Steps(props: PanelProps & { steps: { action: StepAction; label: string; done: boolean; payload?: Record<string, string> }[] }) {
  const { next } = props.sample;
  return (
    <ol className="flex flex-wrap gap-2">
      {props.steps.map(({ action, label, done, payload }) => {
        const mine = next?.action === action && next.by === 'you';
        const usable = mine && props.pending === null;
        return (
          <li key={action}>
            <button
              type="button"
              className={`btn ${mine ? 'btn-primary' : ''}`}
              data-done={done}
              aria-disabled={!usable}
              onClick={() => {
                if (usable) props.onAct(action, payload);
              }}
            >
              {done && <Check size={14} className="text-accent" aria-hidden="true" />}
              {label}
              {done && <span className="sr-only">, done</span>}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Whose turn it is when it is not this role's. */
function Turn({ role, sample, pending, onRole }: PanelProps) {
  const { next } = sample;
  if (sample.searchEnded) return <>Dispatch stopped after five minutes without a rider. Restart the sample.</>;
  if (!next) return <>The order is closed. Run another sample to play again.</>;
  if (next.by === 'you') return pending ? <>Waiting for the backend…</> : null;
  if (next.role === 'dispatch') return <>The dispatch worker is choosing a rider. Nobody can skip this.</>;
  if (next.role === role) return null;
  const other = next.role;
  return next.by === 'auto' ? (
    <>Automation is playing the {other} now.</>
  ) : (
    <span className="inline-flex flex-wrap items-center gap-2">
      Now it is the {other}’s turn.
      <button
        type="button"
        className="btn"
        onClick={() => {
          onRole(other);
        }}
      >
        Switch to {ROLE_NAMES[other]}
        <ArrowRight size={14} aria-hidden="true" />
      </button>
    </span>
  );
}

function Frame(props: PanelProps & { facts: { label: string; value: ReactNode }[]; children?: ReactNode; hint?: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3 border-b border-line bg-panel px-4 py-3 wide:px-5">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <h2 id={id} className="font-semibold">
          {ROLE_NAMES[props.role]}
        </h2>
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          {props.facts.map(({ label, value }) => (
            <div key={label} className="flex gap-2">
              <dt className="text-ink-2">{label}</dt>
              <dd className="num">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
      {props.children}
      <div className="text-sm text-ink-2 empty:hidden">
        <Turn {...props} />
      </div>
      {props.hint && <p className="max-w-prose text-xs text-ink-3">{props.hint}</p>}
    </section>
  );
}

function Customer(props: PanelProps) {
  const { sample, order } = props;
  const { ask } = useOrderPanel();
  return (
    <Frame
      {...props}
      facts={[
        { label: 'Order', value: order ? `${order.items.map((item) => item.name).join(', ')}, ${formatMoney(order.total)}` : 'Veg thali, ₹180' },
        { label: 'ETA', value: order?.status === 'DELIVERED' ? 'Delivered' : formatEta(order?.etaSeconds ?? null) },
      ]}
    >
      <div className="flex flex-wrap gap-2">
        <Steps
          {...props}
          steps={[
            { action: 'place', label: 'Place sample order', done: sample.orderId !== null },
            { action: 'pay', label: 'Pay ₹180 (mock)', done: sample.paid },
          ]}
        />
        {order && !isTerminal(order.status) && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              ask('Why is it late?');
            }}
          >
            <CircleHelp size={14} aria-hidden="true" />
            Ask “Why is it late?”
          </button>
        )}
      </div>
    </Frame>
  );
}

function Restaurant(props: PanelProps) {
  const { status, paid } = props.sample;
  const cooked = status === 'READY' || status === 'PICKED_UP' || status === 'DELIVERED';
  return (
    <Frame
      {...props}
      facts={[
        {
          label: 'Payment',
          value: <Status label={paid ? { text: 'Confirmed by signed webhook', tone: 'active' } : { text: 'Not received', tone: 'waiting' }} />,
        },
      ]}
      hint={!paid && 'The backend refuses to accept an unpaid order.'}
    >
      <Steps
        {...props}
        steps={[
          { action: 'accept', label: 'Accept order', done: cooked || status === 'ACCEPTED' },
          { action: 'ready', label: 'Mark food ready', done: cooked },
        ]}
      />
    </Frame>
  );
}

function RiderSignal(props: { rider: SampleRider; now: number; busy: boolean; onToggle: () => void }) {
  const { rider, now } = props;
  const silent = now - rider.seenMs;
  const left = Math.max(0, Math.ceil((OFFLINE_AFTER_MS - silent) / 1000));
  const text = !rider.online
    ? 'Offline'
    : rider.sending
      ? `Online, last ping ${formatAgo(silent)}`
      : `Silent, offline in ${left}s`;
  const tone: Tone = !rider.online ? 'bad' : rider.sending ? 'active' : 'waiting';
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium">{rider.name}</span>
      <span className="num">
        <Status label={{ text, tone }} />
      </span>
      <button type="button" className="btn" aria-disabled={props.busy} onClick={props.onToggle}>
        {rider.sending ? <MapPinOff size={14} aria-hidden="true" /> : <MapPin size={14} aria-hidden="true" />}
        {rider.sending ? 'Stop GPS' : 'Resume GPS'}
        <span className="sr-only"> for {rider.name}</span>
      </button>
    </li>
  );
}

function Rider(props: PanelProps) {
  const { sample, order, pending } = props;
  const now = useClock(500);
  const name = (id: string) => sample.riders.find((rider) => rider.id === id)?.name ?? 'A rider';
  const offer = sample.offers.find((item) => item.state === 'PENDING' && item.expiresMs > now);
  const left = offer ? Math.min(OFFER_LIFETIME_MS, offer.expiresMs - now) : 0;
  const expired = sample.offers.filter((item) => item.state === 'EXPIRED').length;
  const carrying = sample.status === 'PICKED_UP' || sample.status === 'DELIVERED';
  const at = order?.rider?.location;
  const goal = carrying ? sample.customer : sample.restaurant.location;
  return (
    <Frame
      {...props}
      facts={[
        {
          label: 'Work',
          value: sample.riderId
            ? `${name(sample.riderId)} ${sample.status === 'DELIVERED' ? 'delivered it' : 'has the order'}`
            : offer
              ? `Offer for ${name(offer.riderId)}`
              : 'No offer yet',
        },
        ...(at && !isTerminal(order.status) ? [{ label: carrying ? 'To customer' : 'To restaurant', value: `${formatDistance(meters(at, goal))} direct` }] : []),
        ...(expired ? [{ label: 'Expired offers', value: expired }] : []),
      ]}
      hint="There is no decline button because the API has none. An offer you ignore expires after 30 seconds and moves to the other rider. A rider who is silent for 60 seconds loses an order they have not picked up."
    >
      {offer && (
        <div className="flex max-w-md items-center gap-3 text-sm">
          <progress className="offer-time" aria-label={`Time left for ${name(offer.riderId)} to accept`} max={OFFER_LIFETIME_MS} value={left} />
          <span className="num whitespace-nowrap">{Math.ceil(left / 1000)}s left</span>
        </div>
      )}
      <Steps
        {...props}
        steps={[
          { action: 'accept_offer', label: offer ? `Accept as ${name(offer.riderId)}` : 'Accept offer', done: sample.riderId !== null, ...(offer ? { payload: { offer_id: offer.id } } : {}) },
          { action: 'pickup', label: 'Pick up', done: carrying },
          { action: 'deliver', label: 'Deliver', done: sample.status === 'DELIVERED' },
        ]}
      />
      {sample.status !== 'DELIVERED' && (
        <ul className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          {sample.riders.map((rider) => (
            <RiderSignal
              key={rider.id}
              rider={rider}
              now={now}
              busy={pending !== null}
              onToggle={() => {
                if (!pending) props.onAct(rider.sending ? 'rider_offline' : 'rider_online', { rider_id: rider.id });
              }}
            />
          ))}
        </ul>
      )}
    </Frame>
  );
}

function Operations(props: PanelProps) {
  const { sample } = props;
  const { show } = useOrderPanel();
  const { delay, events, offers } = sample;
  const spent = delay?.delay_category === 'LOCATION_STALE' ? delay.last_ping_age_seconds : (delay?.stage_age_seconds ?? null);
  return (
    <Frame
      {...props}
      facts={[
        { label: 'Stage', value: delay ? (STAGE_LABELS[delay.stage] ?? delay.stage) : 'No order yet' },
        { label: 'Delay check', value: <Status label={delayLabel(delay)} /> },
        ...(delay?.threshold_seconds != null && spent !== null
          ? [{ label: 'In this stage', value: `${formatDuration(spent)} of ${formatDuration(delay.threshold_seconds)}` }]
          : []),
        { label: 'Offers', value: `${offers.length} made, ${offers.filter((offer) => offer.state === 'EXPIRED').length} expired` },
        ...(delay?.last_ping_age_seconds != null ? [{ label: 'Rider signal', value: formatAgo(delay.last_ping_age_seconds * 1000) }] : []),
      ]}
      hint="Times come from the backend’s event history for this order only. Review limits are shorter than normal, so you can see a step become late."
    >
      {events.length > 0 && (
        <>
          <ol aria-label="Recorded steps" className="flex flex-wrap gap-x-2 gap-y-2 text-sm">
            {events.map((event, i) => {
              const previous = events[i - 1];
              return (
                <li key={event.id} className="rounded-md border border-line px-2.5 py-1">
                  <span className="flex items-center gap-2">
                    <Dot tone={EVENT_META[event.type].tone} />
                    {EVENT_META[event.type].label}
                  </span>
                  <span className="num block text-xs text-ink-2">
                    <time dateTime={new Date(event.at).toISOString()}>{formatClock(event.at)}</time>
                    {previous && `, after ${formatDuration((event.at - previous.at) / 1000)}`}
                  </span>
                </li>
              );
            })}
          </ol>
          <button
            type="button"
            className="btn"
            onClick={() => {
              show('timeline');
            }}
          >
            <ListTree size={14} aria-hidden="true" />
            Open the full timeline
          </button>
        </>
      )}
    </Frame>
  );
}

export function RolePanel(props: PanelProps) {
  switch (props.role) {
    case 'customer':
      return <Customer {...props} />;
    case 'restaurant':
      return <Restaurant {...props} />;
    case 'rider':
      return <Rider {...props} />;
    case 'operations':
      return <Operations {...props} />;
  }
}
