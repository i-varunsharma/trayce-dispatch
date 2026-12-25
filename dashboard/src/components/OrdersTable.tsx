import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { formatAgo, formatEta, formatMoney } from '../domain/format';
import { statusLabel } from '../domain/labels';
import { isTerminal } from '../domain/order';
import type { SimOrder, WorldState } from '../sim/engine';
import { etaSeconds, restaurantOf } from '../sim/selectors';
import { Empty, Segmented, Status } from './ui';

const PAGE_SIZE = 10;
type Filter = 'open' | 'waiting' | 'moving' | 'closed';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'waiting', label: 'Needs rider' },
  { value: 'moving', label: 'With rider' },
  { value: 'closed', label: 'Closed' },
];
const MATCHES: Record<Filter, (order: SimOrder) => boolean> = {
  open: (order) => !isTerminal(order.status),
  waiting: (order) => order.status === 'READY' && order.riderId === null,
  moving: (order) => order.riderId !== null && !isTerminal(order.status),
  closed: (order) => isTerminal(order.status),
};

/** Takes plain values, so a row renders again only when something it shows has changed. */
const Row = memo(function Row(props: {
  order: SimOrder;
  eta: string;
  updated: string;
  selected: boolean;
  onOrder: (id: string) => void;
}) {
  const { order } = props;
  return (
    <tr
      data-selected={props.selected}
      onClick={() => {
        props.onOrder(order.id);
      }}
    >
      <th scope="row" className="font-normal">
        <button type="button" className="font-mono text-sm hover:underline" aria-pressed={props.selected}>
          {order.id}
        </button>
      </th>
      <td>
        <Status label={statusLabel(order.status, order.paid, order.riderId !== null)} />
      </td>
      <td>{restaurantOf(order).name}</td>
      <td data-label="Rider">{order.riderId ?? <span className="text-ink-3">Unassigned</span>}</td>
      <td data-label="Total" className="num right">
        {formatMoney(order.total)}
      </td>
      <td data-label="ETA" className="num right">
        {props.eta}
      </td>
      <td data-label="Updated" className="num right text-ink-2">
        {props.updated}
      </td>
    </tr>
  );
});

export function OrdersTable(props: {
  world: WorldState;
  selectedId: string | null;
  onOrder: (id: string) => void;
}) {
  const { world, selectedId } = props;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('open');
  const [page, setPage] = useState(0);
  const { orders } = world;

  const matching = useMemo(() => {
    const words = query.trim().toLowerCase();
    const found: SimOrder[] = [];
    for (const order of orders.values()) {
      if (!MATCHES[filter](order)) continue;
      const text = `${order.id} ${restaurantOf(order).name} ${order.riderId ?? ''}`.toLowerCase();
      if (!words || text.includes(words)) found.push(order);
    }
    // Insertion order is age order. Newest first keeps rows still between updates.
    return found.reverse();
  }, [orders, filter, query]);

  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const first = current * PAGE_SIZE;
  const rows = matching.slice(first, first + PAGE_SIZE);

  return (
    <section aria-labelledby="orders-title" className="border-t border-line">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 wide:px-5">
        <h2 id="orders-title" className="mr-auto font-semibold">
          Orders
        </h2>
        <label className="relative w-full sm:w-56">
          <span className="sr-only">Search orders</span>
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <input
            type="search"
            className="field pl-8"
            placeholder="Order, restaurant or rider"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(0);
            }}
          />
        </label>
        <Segmented
          legend="Filter orders"
          value={filter}
          options={FILTERS}
          onChange={(value) => {
            setFilter(value);
            setPage(0);
          }}
        />
      </div>
      <div className="orders overflow-x-auto border-t border-line">
        {rows.length ? (
          <table aria-labelledby="orders-title">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Status</th>
                <th scope="col">Restaurant</th>
                <th scope="col">Rider</th>
                <th scope="col" className="right">Total</th>
                <th scope="col" className="right">ETA</th>
                <th scope="col" className="right">Updated</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((order) => (
                <Row
                  key={order.id}
                  order={order}
                  eta={isTerminal(order.status) ? '–' : formatEta(etaSeconds(world, order))}
                  updated={formatAgo(world.now - order.updatedMs)}
                  selected={order.id === selectedId}
                  onOrder={props.onOrder}
                />
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title="No orders match">
            {query ? 'Clear the search or pick another filter.' : 'Orders appear here as the simulation creates them.'}
          </Empty>
        )}
      </div>
      <div className="flex items-center justify-between px-4 py-2 text-sm text-ink-2 wide:px-5">
        <span className="num">
          {matching.length ? `${first + 1}–${first + rows.length} of ${matching.length}` : '0 orders'}
        </span>
        <div className="flex gap-1">
          <button
            type="button"
            className="btn btn-icon btn-quiet"
            disabled={current === 0}
            onClick={() => {
              setPage(current - 1);
            }}
          >
            <ChevronLeft size={16} aria-hidden="true" />
            <span className="sr-only">Previous page</span>
          </button>
          <button
            type="button"
            className="btn btn-icon btn-quiet"
            disabled={current >= pages - 1}
            onClick={() => {
              setPage(current + 1);
            }}
          >
            <ChevronRight size={16} aria-hidden="true" />
            <span className="sr-only">Next page</span>
          </button>
        </div>
      </div>
    </section>
  );
}
