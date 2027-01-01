import type { LatLng } from './geo';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** The twelve types allowed by the CHECK constraint in database/migrations/0003_order_events.sql. */
export const EVENT_TYPES = [
  'ORDER_PLACED',
  'PAYMENT_CONFIRMED',
  'RESTAURANT_ACCEPTED',
  'FOOD_READY',
  'OFFER_CREATED',
  'OFFER_EXPIRED',
  'OFFER_CANCELLED',
  'RIDER_ASSIGNED',
  'RIDER_ASSIGNMENT_REVOKED',
  'ORDER_PICKED_UP',
  'ORDER_DELIVERED',
  'ORDER_CANCELLED',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface RiderLocation extends LatLng {
  seen_ms: number;
  online: boolean;
}

export interface OrderItem {
  name: string;
  quantity: number;
  /** Omitted when the order was priced by total only. */
  price: number | null;
}

/** GET /api/orders/{id} and every SSE `order` event. Field names match the API. */
export interface OrderSnapshot {
  id: string;
  status: OrderStatus;
  total: number;
  paid: boolean;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  /** Null for a rider with a login who does not have the order, or not any more. */
  delivery_location: LatLng | null;
  items: OrderItem[];
  created_at: string;
  updated_at: string;
  rider_location: RiderLocation | null;
  eta_seconds: number | null;
  /** Orders of people with a login. Ready, but dispatch stopped looking for a rider. Otherwise false. */
  search_ended: boolean;
  search_retries_left: number;
}

/** Forward transitions enforced by backend/api/orders.js. Cancellation is handled separately. */
export const NEXT_STATUS: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'READY',
  READY: 'PICKED_UP',
  PICKED_UP: 'DELIVERED',
};

export const isTerminal = (status: OrderStatus): boolean =>
  status === 'DELIVERED' || status === 'CANCELLED';

export interface OrderEvent {
  id: number;
  orderId: string;
  type: EventType;
  at: number;
  riderId: string | null;
  offerId: string | null;
}

export type OfferState = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED';

export interface Offer {
  id: string;
  riderId: string;
  state: OfferState;
  createdMs: number;
  expiresMs: number;
  radiusM: number;
}

/** Fixed by the backend: backend/api/dispatch.js and backend/api/orders.js. */
export const OFFER_LIFETIME_MS = 30_000;
export const OFFLINE_AFTER_MS = 60_000;
export const RETRY_MS = 1_500;
export const PING_INTERVAL_MS = 5_000;
export const HANDOVER_SECONDS = 120;
