import type { LatLng } from '../domain/geo';
import type { WorldState } from '../sim/engine';
import { isOnline, slotsInUse } from '../sim/engine';
import { isTerminal } from '../domain/order';
import { restaurantOf } from '../sim/selectors';
import { RESTAURANTS } from '../sim/world';
import type { Sample } from '../sample/client';
import type { OrderDetail } from '../state/detail';
import type { Selection } from '../state/selection';

export interface MapRider {
  id: string;
  /** Used instead of the ID when there is one. */
  name?: string;
  location: LatLng;
  seenMs: number;
  online: boolean;
  slots: { used: number; capacity: number } | null;
}
export interface MapPlace {
  id: string;
  name: string;
  location: LatLng;
}
export interface MapDrop extends MapPlace {
  /** Links an order to its restaurant, so selecting one highlights both. */
  shopId: string | null;
}
export type LegKind = 'pickup' | 'drop' | 'planned';
export interface MapLeg {
  orderId: string;
  /** Set when the leg starts at a moving rider. */
  riderId: string | null;
  from: LatLng;
  to: LatLng;
  kind: LegKind;
}
export interface MapModel {
  riders: MapRider[];
  shops: MapPlace[];
  drops: MapDrop[];
  legs: MapLeg[];
}

/** One pass over orders and one over riders. Restaurants are found through an index. */
export function simMapModel(world: WorldState, selection: Selection | null): MapModel {
  const riders: MapRider[] = [];
  for (const rider of world.riders.values()) {
    riders.push({
      id: rider.id,
      location: rider.location,
      seenMs: rider.seenMs,
      online: isOnline(rider, world.now),
      slots: { used: slotsInUse(rider), capacity: rider.capacity },
    });
  }
  const drops: MapDrop[] = [];
  const legs: MapLeg[] = [];
  for (const order of world.orders.values()) {
    const selected = selection?.kind === 'order' && selection.id === order.id;
    if (isTerminal(order.status) && !selected) continue;
    drops.push({ id: order.id, name: order.id, location: order.location, shopId: order.restaurantId });
    const rider = order.riderId ? world.riders.get(order.riderId) : undefined;
    const shop = restaurantOf(order).location;
    if (order.status === 'PICKED_UP' && rider) {
      legs.push({ orderId: order.id, riderId: rider.id, from: rider.location, to: order.location, kind: 'drop' });
      continue;
    }
    if (order.status === 'READY' && rider)
      legs.push({ orderId: order.id, riderId: rider.id, from: rider.location, to: shop, kind: 'pickup' });
    if (selected || rider)
      legs.push({ orderId: order.id, riderId: null, from: shop, to: order.location, kind: 'planned' });
  }
  return { riders, shops: RESTAURANTS.map(({ id, name, location }) => ({ id, name, location })), drops, legs };
}

/**
 * The live demo's order. The runner knows its own restaurant and riders, so both can
 * be drawn. The assigned rider's position comes from the order stream, which is newer.
 */
export function sampleMapModel(order: OrderDetail | null, sample: Pick<Sample, 'restaurant' | 'riders' | 'customer' | 'offers'>): MapModel {
  const { restaurant, customer } = sample;
  const assigned = order?.rider ?? null;
  const riders = sample.riders.map(({ id, name, location, seenMs, online }) =>
    assigned?.id === id && assigned.location && assigned.seenMs !== null && assigned.seenMs >= seenMs
      ? { id, name, location: assigned.location, seenMs: assigned.seenMs, online: assigned.online ?? online, slots: null }
      : { id, name, location, seenMs, online, slots: null },
  );
  const orderId = order?.id ?? 'customer';
  const rider = riders.find(({ id }) => id === assigned?.id);
  const asked = sample.offers.find(({ state }) => state === 'PENDING')?.riderId;
  const offered = riders.find(({ id }) => id === asked);
  const legs: MapLeg[] = [];
  if (order?.status === 'PICKED_UP' && rider)
    legs.push({ orderId, riderId: rider.id, from: rider.location, to: customer, kind: 'drop' });
  else if (order && !isTerminal(order.status)) {
    if (rider) legs.push({ orderId, riderId: rider.id, from: rider.location, to: restaurant.location, kind: 'pickup' });
    // Dotted, because an offer is not an assignment yet.
    else if (offered) legs.push({ orderId, riderId: offered.id, from: offered.location, to: restaurant.location, kind: 'planned' });
    legs.push({ orderId, riderId: null, from: restaurant.location, to: customer, kind: 'planned' });
  }
  return {
    riders,
    shops: [restaurant],
    drops: [{ id: orderId, name: 'Customer', location: customer, shopId: restaurant.id }],
    legs,
  };
}

/** The API shares the rider and the drop-off. Restaurant coordinates are not exposed. */
export function liveMapModel(order: OrderDetail): MapModel {
  const { rider, customer } = order;
  const located = rider?.location && rider.seenMs !== null ? { ...rider, location: rider.location, seenMs: rider.seenMs } : null;
  return {
    riders: located
      ? [{ id: located.id, location: located.location, seenMs: located.seenMs, online: located.online ?? false, slots: null }]
      : [],
    shops: [],
    drops: customer.location ? [{ id: order.id, name: 'Drop-off', location: customer.location, shopId: null }] : [],
    // Before pickup the rider is heading to a restaurant whose position is unknown,
    // so a line to the customer would be wrong.
    legs:
      located && customer.location && order.status === 'PICKED_UP'
        ? [{ orderId: order.id, riderId: located.id, from: located.location, to: customer.location, kind: 'drop' }]
        : [],
  };
}
