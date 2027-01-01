import { classifyDelay, type DelayAssessment } from '../domain/delays';
import { meters, travelSeconds } from '../domain/geo';
import {
  HANDOVER_SECONDS,
  isTerminal,
  type EventType,
  type OrderEvent,
  type RiderLocation,
} from '../domain/order';
import { buildSupportAnswer, type SupportAnswer } from '../domain/support';
import type { OrderDetail } from '../state/detail';
import { isOnline, slotsInUse, type SimOrder, type WorldState } from './engine';
import { RESTAURANTS, type Restaurant } from './world';

const restaurants = new Map(RESTAURANTS.map((r) => [r.id, r]));
export function restaurantOf(order: SimOrder): Restaurant {
  const found = restaurants.get(order.restaurantId);
  if (!found) throw new Error(`Unknown restaurant ${order.restaurantId}`);
  return found;
}

/** Same rule as rider_location in the API: absent when unassigned or closed. */
export function riderLocation(world: WorldState, order: SimOrder): RiderLocation | null {
  const rider = order.riderId ? world.riders.get(order.riderId) : undefined;
  if (!rider || isTerminal(order.status)) return null;
  return { ...rider.location, seen_ms: rider.seenMs, online: isOnline(rider, world.now) };
}

/** Same formula as snapshotFromRow in backend/api/tracking.js. */
export function etaSeconds(world: WorldState, order: SimOrder): number | null {
  if (order.status === 'DELIVERED') return 0;
  const rider = riderLocation(world, order);
  if (!rider?.online) return null;
  if (order.status === 'PICKED_UP') return travelSeconds(meters(rider, order.location));
  const shop = restaurantOf(order).location;
  return travelSeconds(meters(rider, shop) + meters(shop, order.location)) + HANDOVER_SECONDS;
}

function latest(events: readonly OrderEvent[], type: EventType): number | null {
  return events.findLast((event) => event.type === type)?.at ?? null;
}

export function assessDelay(world: WorldState, order: SimOrder): DelayAssessment {
  const at = (type: EventType) => latest(order.events, type);
  const rider = order.riderId ? world.riders.get(order.riderId) : undefined;
  return classifyDelay({
    now_ms: world.now,
    status: order.status,
    payment_id: order.paid ? 'simulated' : null,
    rider_id: order.riderId,
    seen_ms: rider?.seenMs ?? null,
    created_ms: order.createdMs,
    ready_ms: order.readyMs,
    paid_ms: at('PAYMENT_CONFIRMED'),
    accepted_ms: at('RESTAURANT_ACCEPTED'),
    ready_event_ms: at('FOOD_READY'),
    assigned_ms: at('RIDER_ASSIGNED'),
    revoked_ms: at('RIDER_ASSIGNMENT_REVOKED'),
    pickup_ms: at('ORDER_PICKED_UP'),
    delivered_ms: at('ORDER_DELIVERED'),
    cancelled_ms: at('ORDER_CANCELLED'),
    pickup_estimate_seconds: order.pickupEstimateSeconds,
    expired_offers: order.offers.filter((offer) => offer.state === 'EXPIRED').length,
  });
}

export function simOrderDetail(world: WorldState, id: string): OrderDetail | null {
  const order = world.orders.get(id);
  if (!order) return null;
  const shop = restaurantOf(order);
  const rider = order.riderId ? world.riders.get(order.riderId) : undefined;
  const location = riderLocation(world, order);
  return {
    id: order.id,
    status: order.status,
    paid: order.paid,
    total: order.total,
    items: order.items,
    now: world.now,
    createdMs: order.createdMs,
    updatedMs: order.updatedMs,
    restaurant: { id: shop.id, name: shop.name, location: shop.location },
    customer: { id: order.customerId, location: order.location },
    rider: rider
      ? {
          id: rider.id,
          location,
          seenMs: location?.seen_ms ?? null,
          online: location?.online ?? null,
          slots: location ? { used: slotsInUse(rider), capacity: rider.capacity } : null,
        }
      : null,
    searchEnded: false,
    etaSeconds: etaSeconds(world, order),
    timeline: order.events,
    timelineComplete: true,
    timelineRecorded: false,
    offers: order.offers,
    delay: assessDelay(world, order),
    delayCheckedMs: null,
  };
}

export function simSupportAnswer(
  world: WorldState,
  orderId: string,
  question: string,
): SupportAnswer | null {
  const order = world.orders.get(orderId);
  if (!order) return null;
  return buildSupportAnswer({
    orderId,
    question,
    status: order.status,
    assessment: assessDelay(world, order),
    etaSeconds: etaSeconds(world, order),
    location: riderLocation(world, order),
    recentEvents: order.events
      .slice(-6)
      .reverse()
      .map((event) => event.type),
  });
}
