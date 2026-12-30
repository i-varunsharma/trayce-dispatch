import { OFFLINE_AFTER_MS, OFFER_LIFETIME_MS, type EventType, type OrderEvent } from '../domain/order';
import { BURST_SIZE, slotsInUse, type ScenarioKind, type WorldState } from './engine';
import { restaurantOf } from './selectors';

export const SCENARIO_INFO: Record<ScenarioKind, { title: string; hint: string }> = {
  timeout: {
    title: 'Offer timeout',
    hint: 'A rider ignores an offer. After 30 s it expires and moves to someone else.',
  },
  capacity: {
    title: 'Capacity rush',
    hint: `${BURST_SIZE} orders become ready together. Riders with two orders are skipped.`,
  },
  offline: {
    title: 'Rider goes offline',
    hint: 'An assigned rider stops sending GPS. After 60 s the order is reassigned.',
  },
};

export interface ScenarioStep {
  label: string;
  done: boolean;
}
export interface ScenarioProgress {
  title: string;
  steps: ScenarioStep[];
  finished: boolean;
}

const nth = (events: readonly OrderEvent[], type: EventType, n = 0): OrderEvent | undefined =>
  events.filter((event) => event.type === type)[n];

/** Derives progress from recorded events, so the narration cannot run ahead of the engine. */
export function scenarioProgress(world: WorldState): ScenarioProgress | null {
  const { scenario } = world;
  if (!scenario) return null;
  const orders = scenario.orderIds.flatMap((id) => world.orders.get(id) ?? []);
  const first = orders[0];
  if (!first) return null;
  const { title } = SCENARIO_INFO[scenario.kind];
  const events = first.events;
  let steps: ScenarioStep[];

  if (scenario.kind === 'timeout') {
    // An earlier offer may have been withdrawn, so follow the one that expired.
    const expired = nth(events, 'OFFER_EXPIRED');
    const offers = events.filter((event) => event.type === 'OFFER_CREATED');
    const offered = expired ? offers.find((offer) => offer.offerId === expired.offerId) : offers.at(-1);
    const again = expired && offers.find((offer) => offer.id > expired.id);
    const assigned = nth(events, 'RIDER_ASSIGNED');
    steps = [
      { label: offered ? `Offered to ${offered.riderId ?? ''}` : 'Send the first offer', done: !!offered },
      { label: `No answer for ${OFFER_LIFETIME_MS / 1000} s, offer expires`, done: !!expired },
      { label: again ? `Offered to ${again.riderId ?? ''}` : 'Offer the next rider', done: !!again },
      { label: assigned ? `${assigned.riderId ?? ''} accepted` : 'Next rider accepts', done: !!assigned },
    ];
  } else if (scenario.kind === 'offline') {
    const assigned = nth(events, 'RIDER_ASSIGNED');
    const revoked = nth(events, 'RIDER_ASSIGNMENT_REVOKED');
    const again = nth(events, 'RIDER_ASSIGNED', 1);
    steps = [
      {
        label: assigned ? `${assigned.riderId ?? ''} accepted, then lost signal` : 'A rider accepts',
        done: !!assigned,
      },
      { label: `${OFFLINE_AFTER_MS / 1000} s without GPS, assignment revoked`, done: !!revoked },
      { label: again ? `${again.riderId ?? ''} took over` : 'Another rider takes over', done: !!again },
    ];
  } else {
    const total = scenario.orderIds.length;
    // Orders leave the simulation some time after delivery. Those are done, not undone.
    const gone = total - orders.length;
    const ready = gone + orders.filter((order) => order.readyMs !== null).length;
    const assigned = gone + orders.filter((order) => nth(order.events, 'RIDER_ASSIGNED')).length;
    let peak = 0;
    for (const rider of world.riders.values()) peak = Math.max(peak, slotsInUse(rider));
    steps = [
      { label: `${ready} of ${total} ready at ${restaurantOf(first).name}`, done: ready === total },
      { label: `Busiest rider holds ${peak} of 2 slots`, done: ready === total },
      { label: `${assigned} of ${total} assigned as slots free up`, done: assigned === total },
    ];
  }
  return { title, steps, finished: steps.every((step) => step.done) };
}
