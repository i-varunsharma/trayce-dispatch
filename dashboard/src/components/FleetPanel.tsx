import { memo } from 'react';
import { isOnline, type SimRider } from '../sim/engine';

const Rider = memo(function Rider(props: {
  rider: SimRider;
  online: boolean;
  selected: boolean;
  onRider: (id: string) => void;
}) {
  const { rider, online } = props;
  const used = rider.orders.length;
  const held = rider.held.length;
  const state = !online
    ? 'Offline'
    : used + held >= rider.capacity
      ? 'Full'
      : used + held === 0
        ? 'Free'
        : `${rider.capacity - used - held} free`;
  return (
    <li>
      <button
        type="button"
        aria-pressed={props.selected}
        className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-raised aria-pressed:bg-hover"
        onClick={() => {
          props.onRider(rider.id);
        }}
      >
        <span className={`font-mono ${online ? '' : 'text-ink-3'}`}>{rider.id}</span>
        <span className="flex flex-1 gap-1" aria-hidden="true">
          {Array.from({ length: rider.capacity }, (_, i) => (
            <span
              key={i}
              className={`h-1.5 flex-1 rounded-full ${
                i < used ? (online ? 'bg-rider' : 'bg-ink-3') : i < used + held ? 'bg-warn' : 'bg-line-strong'
              }`}
            />
          ))}
        </span>
        <span className="w-12 text-right text-xs text-ink-2">{state}</span>
      </button>
    </li>
  );
});

export function FleetPanel(props: {
  riders: ReadonlyMap<string, SimRider>;
  now: number;
  selectedId: string | null;
  onRider: (id: string) => void;
}) {
  return (
    <section aria-labelledby="fleet-title" className="px-4 py-3.5 wide:px-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="fleet-title" className="font-semibold">
          Rider capacity
        </h2>
        <p className="flex flex-wrap gap-x-3 text-xs text-ink-2" aria-hidden="true">
          <span className="flex items-center gap-1.5">
            <i className="h-1.5 w-3 rounded-full bg-rider" /> Carrying
          </span>
          <span className="flex items-center gap-1.5">
            <i className="h-1.5 w-3 rounded-full bg-warn" /> Held by an offer
          </span>
        </p>
      </div>
      <ul className="-mx-2 mt-2 grid grid-cols-1 gap-x-4 sm:grid-cols-2">
        {[...props.riders.values()].map((rider) => (
          <Rider
            key={rider.id}
            rider={rider}
            online={isOnline(rider, props.now)}
            selected={rider.id === props.selectedId}
            onRider={props.onRider}
          />
        ))}
      </ul>
    </section>
  );
}
