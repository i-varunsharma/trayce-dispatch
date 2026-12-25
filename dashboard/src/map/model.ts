import type { LatLng } from '../domain/geo';
import type { WorldState } from '../sim/engine';
import { isOnline, slotsInUse } from '../sim/engine';
import { isTerminal } from '../domain/order';
import { restaurantOf } from '../sim/selectors';
import { RESTAURANTS } from '../sim/world';
import type { OrderDetail } from '../state/detail';
import type { Selection } from '../state/selection';

export interface MapRider {
  id: string;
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

/** The API shares the rider and the drop-off. Restaurant coordinates are not exposed. */
export function liveMapModel(order: OrderDetail): MapModel {
  const { rider, customer } = order;
  const located = rider?.location && rider.seenMs !== null ? { ...rider, location: rider.location, seenMs: rider.seenMs } : null;
  return {
    riders: located
      ? [{ id: located.id, location: located.location, seenMs: located.seenMs, online: located.online ?? false, slots: null }]
      : [],
    shops: [],
    drops: [{ id: order.id, name: 'Drop-off', location: customer.location, shopId: null }],
    // Before pickup the rider is heading to a restaurant whose position is unknown,
    // so a line to the customer would be wrong.
    legs:
      located && order.status === 'PICKED_UP'
        ? [{ orderId: order.id, riderId: located.id, from: located.location, to: customer.location, kind: 'drop' }]
        : [],
  };
}
