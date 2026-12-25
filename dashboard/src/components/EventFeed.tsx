import { memo, useMemo, useState } from 'react';
import { formatClock, shortId } from '../domain/format';
import { EVENT_GROUPS, EVENT_META, type EventGroup } from '../domain/labels';
import type { OrderEvent } from '../domain/order';
import { Dot, Empty, Segmented } from './ui';

type Filter = 'all' | EventGroup;
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  ...EVENT_GROUPS.map(({ id, label }) => ({ value: id, label })),
];
/** The buffer is bounded by its owner. This bounds the DOM as well. */
const VISIBLE_LIMIT = 80;

const Row = memo(function Row(props: { event: OrderEvent; onOrder: (id: string) => void }) {
  const { event } = props;
  const meta = EVENT_META[event.type];
  return (
    <li className="feed-row">
      <button
        type="button"
        className="flex w-full flex-wrap items-baseline gap-x-2 px-4 py-1.5 text-left text-sm hover:bg-raised"
        onClick={() => {
          props.onOrder(event.orderId);
        }}
      >
        <time className="num w-[4.25rem] text-xs text-ink-3" dateTime={new Date(event.at).toISOString()}>
          {formatClock(event.at)}
        </time>
        <span className="flex min-w-0 flex-1 basis-36 items-baseline gap-2">
          <Dot tone={meta.tone} />
          <span>
            {meta.label}
            {event.riderId && <span className="text-ink-2"> {shortId(event.riderId)}</span>}
          </span>
        </span>
        <span className="font-mono text-xs text-ink-2">{shortId(event.orderId)}</span>
      </button>
    </li>
  );
});

export function EventFeed(props: {
  events: readonly OrderEvent[];
  onOrder: (id: string) => void;
  emptyHint: string;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const { events } = props;
  const visible = useMemo(() => {
    const newest: OrderEvent[] = [];
    for (let i = events.length - 1; i >= 0 && newest.length < VISIBLE_LIMIT; i--) {
      const event = events[i];
      if (event && (filter === 'all' || EVENT_META[event.type].group === filter)) newest.push(event);
    }
    return newest;
  }, [events, filter]);

  return (
    <section aria-label="Event feed" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2.5 px-4 pt-3.5 pb-2.5">
        <h2 className="font-semibold">Events</h2>
        <Segmented legend="Filter events" value={filter} options={FILTERS} onChange={setFilter} stretch />
      </div>
      {visible.length ? (
        <ol className="min-h-0 flex-1 overflow-y-auto border-t border-line py-1" tabIndex={0} aria-label="Events, newest first">
          {visible.map((event) => (
            <Row key={event.id} event={event} onOrder={props.onOrder} />
          ))}
        </ol>
      ) : (
        <Empty title="No matching events">{props.emptyHint}</Empty>
      )}
    </section>
  );
}
