import { Check, Copy, LocateFixed, X } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { formatAgo, formatClock, formatDistance, formatDuration, formatEta, formatMoney, shortId } from '../domain/format';
import { meters } from '../domain/geo';
import { EVENT_META, STAGE_LABELS, statusLabel, type Tone } from '../domain/labels';
import { OFFER_LIFETIME_MS, type Offer, type OrderEvent, type OrderStatus } from '../domain/order';
import type { Conversation } from '../state/conversation';
import type { OrderDetail } from '../state/detail';
import { SupportPanel } from './SupportPanel';
import { Dot, Status } from './ui';

export type InspectorTab = 'overview' | 'timeline' | 'support';
const TABS: { id: InspectorTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'support', label: 'Support' },
];
const STEPS: { status: OrderStatus; label: string }[] = [
  { status: 'PLACED', label: 'Placed' },
  { status: 'ACCEPTED', label: 'Accepted' },
  { status: 'READY', label: 'Ready' },
  { status: 'PICKED_UP', label: 'Picked up' },
  { status: 'DELIVERED', label: 'Delivered' },
];

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-icon btn-quiet"
      title={`Copy ${id}`}
      onClick={() => {
        navigator.clipboard.writeText(id).then(
          () => {
            setCopied(true);
            setTimeout(() => {
              setCopied(false);
            }, 1500);
          },
          () => undefined,
        );
      }}
    >
      {copied ? <Check size={14} className="text-accent" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span className="sr-only">{copied ? 'Copied' : 'Copy order ID'}</span>
    </button>
  );
}

/** The logo's trace, used as a progress line. */
function Progress({ status }: { status: OrderStatus }) {
  if (status === 'CANCELLED') return null;
  const reached = STEPS.findIndex((step) => step.status === status);
  return (
    <ol className="@container flex" aria-label="Order progress">
      {STEPS.map((step, i) => (
        <li key={step.status} className="relative flex-1 text-center" aria-current={i === reached ? 'step' : undefined}>
          {i > 0 && (
            <span
              aria-hidden="true"
              className={`absolute top-[5px] right-1/2 left-[-50%] h-0.5 ${i <= reached ? 'bg-accent' : 'bg-line-strong'}`}
            />
          )}
          <span
            aria-hidden="true"
            className={`relative z-1 mx-auto block size-3 rounded-full border-2 ${
              i < reached
                ? 'border-accent bg-accent'
                : i === reached
                  ? 'border-accent bg-panel'
                  : 'border-line-strong bg-panel'
            }`}
          />
          {/* With enlarged text the labels would collide, so only the current one stays visible. */}
          <span
            className={`mt-1.5 block text-xs ${i === reached ? 'text-ink' : 'text-ink-3 @max-[18rem]:sr-only'}`}
          >
            {step.label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line px-4 py-3.5">
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-0.5 text-sm">
      <dt className="shrink-0 text-ink-2">{label}</dt>
      <dd className="num min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}
const NotShared = () => <span className="text-ink-3">Not provided by the API</span>;

function etaNote(order: OrderDetail): string {
  if (order.status === 'DELIVERED') return 'Order complete';
  if (order.status === 'CANCELLED') return 'Order cancelled';
  if (!order.rider) return 'An estimate appears once a rider is assigned';
  if (!order.rider.online) return 'No estimate while the rider is offline';
  return order.status === 'READY'
    ? 'Ride to pickup, 2 min handover, then drop-off'
    : 'Straight-line estimate, not road routing';
}

function DelaySection({ order }: { order: OrderDetail }) {
  const { delay } = order;
  if (!delay)
    return (
      <Section title="Delay check">
        <p className="text-sm text-ink-2">The tracking stream has no timing data. Ask support a question to load it.</p>
      </Section>
    );
  if (delay.stage === 'CLOSED') return null;
  const { stage_age_seconds: age, threshold_seconds: limit } = delay;
  const stale = delay.delay_category === 'LOCATION_STALE';
  const spent = stale ? delay.last_ping_age_seconds : age;
  const tone: Tone = delay.is_delayed === null ? 'neutral' : delay.is_delayed ? 'bad' : 'active';
  const verdict = delay.is_delayed === null ? 'Unknown' : delay.is_delayed ? 'Needs attention' : 'On track';
  return (
    <Section title="Delay check">
      <div className="flex items-baseline justify-between text-sm">
        <span>{stale ? 'Rider location is stale' : (STAGE_LABELS[delay.stage] ?? delay.stage)}</span>
        <Status label={{ text: verdict, tone }} />
      </div>
      {spent !== null && limit !== null && (
        <>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line-strong" aria-hidden="true">
            <div
              className={`h-full rounded-full ${delay.is_delayed ? 'bg-bad' : 'bg-accent'}`}
              style={{ width: `${Math.min(100, (spent / limit) * 100)}%` }}
            />
          </div>
          <p className="num mt-1.5 text-xs text-ink-2">
            {formatDuration(spent)} of the {formatDuration(limit)} review limit
            {order.delayCheckedMs !== null && `, checked ${formatAgo(order.now - order.delayCheckedMs)}`}
          </p>
        </>
      )}
      <dl className="mt-1.5">
        {delay.assignment_wait_seconds !== null && (
          <Fact label="Searching for a rider">{formatDuration(delay.assignment_wait_seconds)}</Fact>
        )}
        {delay.food_ready_seconds !== null && <Fact label="Food waited">{formatDuration(delay.food_ready_seconds)}</Fact>}
        {delay.expired_offers > 0 && <Fact label="Expired offers">{delay.expired_offers}</Fact>}
      </dl>
    </Section>
  );
}

function Overview(props: { order: OrderDetail; following: boolean; onFollow: ((riderId: string) => void) | null }) {
  const { order } = props;
  const { rider, restaurant } = order;
  const area = (p: { lat: number; lng: number }) => `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;
  const destination = order.status === 'READY' ? restaurant.location : order.customer.location;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" tabIndex={0} role="region" aria-label="Order overview">
      <div className="space-y-4 px-4 pt-4 pb-4">
        <div>
          <p className="text-xs text-ink-2">Estimated arrival</p>
          <p className="text-3xl leading-10 font-semibold tracking-tight">
            {order.status === 'DELIVERED' ? 'Delivered' : formatEta(order.etaSeconds)}
          </p>
          <p className="text-xs text-ink-3">{etaNote(order)}</p>
        </div>
        <Progress status={order.status} />
      </div>

      <DelaySection order={order} />

      <Section title="Rider">
        {rider ? (
          <>
            <dl>
              <Fact label="ID">
                <span className="font-mono" title={rider.id}>{shortId(rider.id)}</span>
              </Fact>
              {rider.location && (
                <Fact label="Capacity">
                  {rider.slots ? `${rider.slots.used} of ${rider.slots.capacity} slots used` : <NotShared />}
                </Fact>
              )}
              {rider.location && rider.seenMs !== null ? (
                <>
                  <Fact label="Signal">
                    <Status
                      label={{
                        text: `${rider.online ? 'Online' : 'Offline'}, ${formatAgo(order.now - rider.seenMs)}`,
                        tone: rider.online ? 'active' : 'bad',
                      }}
                    />
                  </Fact>
                  <Fact label="Last position">{area(rider.location)}</Fact>
                  {destination && (
                    <Fact label={order.status === 'READY' ? 'To restaurant' : 'To customer'}>
                      {formatDistance(meters(rider.location, destination))} direct
                    </Fact>
                  )}
                </>
              ) : (
                <Fact label="Location">Not shared after closing</Fact>
              )}
            </dl>
            {rider.location && props.onFollow && (
              <button
                type="button"
                className="btn mt-2 w-full"
                aria-pressed={props.following}
                onClick={() => props.onFollow?.(rider.id)}
              >
                <LocateFixed size={14} aria-hidden="true" />
                {props.following ? 'Stop following' : 'Follow on map'}
              </button>
            )}
          </>
        ) : (
          <p className="text-sm text-ink-2">
            {order.searchEnded
              ? 'No rider was free, so the search has ended. The restaurant can search again or cancel the order.'
              : order.status === 'READY'
                ? 'Looking for the nearest rider with a free slot.'
                : 'No rider assigned.'}
          </p>
        )}
      </Section>

      <Section title="Order">
        <ul className="mb-2 space-y-0.5 text-sm">
          {order.items.map((item, i) => (
            <li key={i} className="flex justify-between gap-4">
              <span>
                <span className="num text-ink-2">{item.quantity} ×</span> {item.name}
              </span>
              <span className="num">{item.price === null ? '' : formatMoney(item.price * item.quantity)}</span>
            </li>
          ))}
        </ul>
        <dl>
          <Fact label="Total">
            <strong>{formatMoney(order.total)}</strong>
          </Fact>
          <Fact label="Payment">
            <Status label={order.paid ? { text: 'Confirmed', tone: 'active' } : { text: 'Not received', tone: 'waiting' }} />
          </Fact>
          <Fact label="Restaurant">
            {restaurant.name ?? <span className="font-mono" title={restaurant.id}>{shortId(restaurant.id)}</span>}
          </Fact>
          <Fact label="Drop-off">{order.customer.location ? area(order.customer.location) : <NotShared />}</Fact>
          <Fact label="Placed">{formatClock(order.createdMs)}</Fact>
          <Fact label="Last change">{formatAgo(order.now - order.updatedMs)}</Fact>
        </dl>
      </Section>
    </div>
  );
}

const OFFER_LABELS: Record<Offer['state'], { text: string; tone: Tone }> = {
  PENDING: { text: 'Waiting for reply', tone: 'waiting' },
  ACCEPTED: { text: 'Accepted', tone: 'active' },
  EXPIRED: { text: 'Expired', tone: 'neutral' },
  CANCELLED: { text: 'Withdrawn', tone: 'bad' },
};

function Timeline({ order }: { order: OrderDetail }) {
  const events = order.timeline;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto py-4" tabIndex={0} role="region" aria-label="Order timeline">
      {order.timelineRecorded && (
        <p className="px-4 pb-3 text-sm text-ink-2">Recorded by the backend, with its own event times.</p>
      )}
      {!order.timelineComplete && (
        <p className="px-4 pb-3 text-sm text-ink-2">
          Changes seen since you connected. The API has no history endpoint, so earlier steps are not listed.
        </p>
      )}
      <ol className="px-4">
        {events.map((event: OrderEvent, i) => {
          const meta = EVENT_META[event.type];
          const previous = events[i - 1];
          return (
            <li key={event.id} className="relative flex gap-3 pb-4 text-sm last:pb-0">
              {i < events.length - 1 && <span aria-hidden="true" className="absolute top-3 bottom-[-4px] left-[3px] w-0.5 bg-line-strong" />}
              <span className="relative mt-1.5">
                <Dot tone={meta.tone} />
              </span>
              <span className="flex-1">
                {meta.label}
                {event.riderId && <span className="font-mono text-ink-2"> {shortId(event.riderId)}</span>}
                {previous && (
                  <span className="num block text-xs text-ink-3">
                    {formatDuration((event.at - previous.at) / 1000)} after previous
                  </span>
                )}
              </span>
              <time className="num text-xs text-ink-2" dateTime={new Date(event.at).toISOString()}>
                {formatClock(event.at)}
              </time>
            </li>
          );
        })}
      </ol>
      {order.offers && order.offers.length > 0 && (
        <div className="mt-4 border-t border-line px-4 pt-3.5">
          <h3 className="mb-2 text-sm font-semibold">Offers</h3>
          <ul className="space-y-2.5">
            {order.offers.map((offer) => {
              const left = Math.max(0, offer.expiresMs - order.now);
              return (
                <li key={offer.id} className="text-sm">
                  <div className="flex justify-between gap-3">
                    <span className="font-mono">{offer.riderId}</span>
                    <Status label={OFFER_LABELS[offer.state]} />
                  </div>
                  {offer.state === 'PENDING' ? (
                    <div className="mt-1 flex items-center gap-2">
                      <span className="h-1 flex-1 overflow-hidden rounded-full bg-line-strong" aria-hidden="true">
                        <span className="block h-full bg-warn" style={{ width: `${(left / OFFER_LIFETIME_MS) * 100}%` }} />
                      </span>
                      <span className="num text-xs text-ink-2">{Math.ceil(left / 1000)}s left</span>
                    </div>
                  ) : (
                    <p className="text-xs text-ink-3">Search radius {offer.radiusM / 1000} km</p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export function OrderInspector(props: {
  order: OrderDetail;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  conversation: Conversation;
  simulated: boolean;
  following: boolean;
  onFollow: ((riderId: string) => void) | null;
  /** Absent in live mode, where the inspector is the whole view. */
  onClose: (() => void) | null;
}) {
  const { order, tab } = props;
  const base = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  function onKeyDown(event: KeyboardEvent) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (TABS.findIndex((item) => item.id === tab) + step + TABS.length) % TABS.length;
    const target = TABS[next];
    if (!target) return;
    props.onTab(target.id);
    tabs.current[next]?.focus();
  }

  return (
    <section aria-labelledby={`${base}-title`} className="panel-in flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-4 pt-3">
        <div className="mr-auto min-w-0">
          <h2 id={`${base}-title`} className="truncate font-mono font-semibold" title={order.id}>
            {shortId(order.id)}
          </h2>
          <p className="text-sm text-ink-2">
            <Status label={statusLabel(order.status, order.paid, order.rider !== null, order.searchEnded)} />
          </p>
        </div>
        <CopyId id={order.id} />
        {props.onClose && (
          <button type="button" className="btn btn-icon btn-quiet" onClick={props.onClose}>
            <X size={16} aria-hidden="true" />
            <span className="sr-only">Close order</span>
          </button>
        )}
      </div>
      <div role="tablist" aria-label="Order details" className="mt-2 flex flex-wrap gap-x-4 border-b border-line px-4" onKeyDown={onKeyDown}>
        {TABS.map((item, i) => (
          <button
            key={item.id}
            ref={(node) => {
              tabs.current[i] = node;
            }}
            type="button"
            role="tab"
            id={`${base}-${item.id}`}
            aria-selected={item.id === tab}
            aria-controls={`${base}-panel`}
            tabIndex={item.id === tab ? 0 : -1}
            className="-mb-px border-b-2 border-transparent py-2 text-sm text-ink-2 hover:text-ink aria-selected:border-accent aria-selected:text-ink"
            onClick={() => {
              props.onTab(item.id);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id={`${base}-panel`} role="tabpanel" aria-labelledby={`${base}-${tab}`} className="flex min-h-0 flex-1 flex-col">
        {tab === 'overview' && <Overview order={order} following={props.following} onFollow={props.onFollow} />}
        {tab === 'timeline' && <Timeline order={order} />}
        {tab === 'support' && <SupportPanel conversation={props.conversation} simulated={props.simulated} />}
      </div>
    </section>
  );
}
