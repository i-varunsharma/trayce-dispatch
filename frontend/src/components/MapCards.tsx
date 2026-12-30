import { Check, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { formatAgo } from '../domain/format';
import { isOnline, slotsInUse, type WorldState } from '../sim/engine';
import type { ScenarioProgress } from '../sim/scenarios';
import { RESTAURANTS } from '../sim/world';
import type { Selection } from '../state/selection';
import { Status } from './ui';

function Card(props: { title: ReactNode; label: string; onClose: () => void; children: ReactNode; className: string }) {
  return (
    <section
      aria-label={props.label}
      className={`panel-in absolute w-64 max-w-[calc(100%-5rem)] rounded-lg border border-line-strong bg-panel/95 p-3 shadow-lg shadow-black/40 ${props.className}`}
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-semibold">{props.title}</h3>
        <button type="button" className="btn btn-icon btn-quiet -mt-1 -mr-1 size-7 min-h-7" onClick={props.onClose}>
          <X size={14} aria-hidden="true" />
          <span className="sr-only">Close {props.label}</span>
        </button>
      </div>
      {props.children}
    </section>
  );
}

/** Raised on phones, where it would otherwise cover the folded legend. */
const ENTITY_PLACE = 'right-14 bottom-20 sm:bottom-8';

export function ScenarioCard({ progress, onClose }: { progress: ScenarioProgress; onClose: () => void }) {
  return (
    <Card title={progress.title} label="Scenario progress" onClose={onClose} className="top-3 left-3">
      <ol className="mt-1.5 space-y-1.5 text-sm" aria-live="polite">
        {progress.steps.map((step, i) => (
          <li key={i} className={`flex gap-2 ${step.done ? '' : 'text-ink-3'}`}>
            <span
              className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border ${step.done ? 'border-accent bg-accent text-accent-ink' : 'border-line-strong'}`}
            >
              {step.done && <Check size={11} strokeWidth={3} aria-hidden="true" />}
            </span>
            <span className="num">
              {step.label}
              <span className="sr-only">{step.done ? ', done' : ', pending'}</span>
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** Details for a rider or restaurant picked on the map. */
export function EntityCard(props: {
  world: WorldState;
  selection: Selection;
  onOrder: (id: string) => void;
  onClose: () => void;
}) {
  const { world, selection } = props;
  const orderButton = (id: string, note: string) => (
    <li key={id}>
      <button
        type="button"
        className="flex w-full justify-between rounded px-1.5 py-1 text-sm hover:bg-hover"
        onClick={() => {
          props.onOrder(id);
        }}
      >
        <span className="font-mono">{id}</span>
        <span className="text-ink-2">{note}</span>
      </button>
    </li>
  );

  if (selection.kind === 'rider') {
    const rider = world.riders.get(selection.id);
    if (!rider) return null;
    const online = isOnline(rider, world.now);
    return (
      <Card title={rider.id} label="Rider details" onClose={props.onClose} className={ENTITY_PLACE}>
        <p className="mt-0.5 text-sm">
          <Status
            label={{
              text: `${online ? 'Online' : 'Offline'}, last ping ${formatAgo(world.now - rider.seenMs)}`,
              tone: online ? 'active' : 'bad',
            }}
          />
        </p>
        <p className="num mt-0.5 text-sm text-ink-2">
          {slotsInUse(rider)} of {rider.capacity} slots used
        </p>
        <ul className="-mx-1.5 mt-1.5">
          {rider.orders.map((id) => orderButton(id, world.orders.get(id)?.status === 'PICKED_UP' ? 'carrying' : 'to pick up'))}
          {rider.held.map((id) => orderButton(id, 'offered'))}
        </ul>
      </Card>
    );
  }
  const shop = RESTAURANTS.find((candidate) => candidate.id === selection.id);
  if (!shop) return null;
  const kitchen: string[] = [];
  const waiting: string[] = [];
  for (const order of world.orders.values()) {
    if (order.restaurantId !== shop.id) continue;
    if (order.status === 'PLACED' || order.status === 'ACCEPTED') kitchen.push(order.id);
    else if (order.status === 'READY') waiting.push(order.id);
  }
  const listed = [...waiting, ...kitchen];
  return (
    <Card title={shop.name} label="Restaurant details" onClose={props.onClose} className={ENTITY_PLACE}>
      <p className="num mt-0.5 text-sm text-ink-2">
        {kitchen.length} being prepared, {waiting.length} ready
      </p>
      <ul className="-mx-1.5 mt-1.5">
        {listed.slice(0, 5).map((id) => orderButton(id, waiting.includes(id) ? 'ready' : 'preparing'))}
      </ul>
      {listed.length > 5 && <p className="mt-1 text-xs text-ink-3">and {listed.length - 5} more</p>}
    </Card>
  );
}
