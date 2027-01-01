import type { DelayAssessment } from './delays';
import type { EventType, OrderStatus } from './order';

export type Tone = 'neutral' | 'info' | 'waiting' | 'active' | 'done' | 'bad';

export interface StatusLabel {
  text: string;
  tone: Tone;
}

/** Splits READY in three, because an order without a rider is what an operator acts on. */
export function statusLabel(status: OrderStatus, paid: boolean, hasRider: boolean, searchEnded = false): StatusLabel {
  switch (status) {
    case 'PLACED':
      return paid
        ? { text: 'Paid, not accepted', tone: 'neutral' }
        : { text: 'Awaiting payment', tone: 'neutral' };
    case 'ACCEPTED':
      return { text: 'Preparing', tone: 'info' };
    case 'READY':
      if (searchEnded) return { text: 'No rider found', tone: 'bad' };
      return hasRider
        ? { text: 'Rider assigned', tone: 'active' }
        : { text: 'Needs rider', tone: 'waiting' };
    case 'PICKED_UP':
      return { text: 'On the way', tone: 'active' };
    case 'DELIVERED':
      return { text: 'Delivered', tone: 'done' };
    case 'CANCELLED':
      return { text: 'Cancelled', tone: 'bad' };
  }
}

/** The backend's verdict on the current step, for whoever watches many orders. */
export function delayLabel(delay: DelayAssessment | null): StatusLabel {
  if (delay?.is_delayed == null) return { text: 'No timing yet', tone: 'neutral' };
  if (delay.stage === 'CLOSED') return { text: 'Closed', tone: 'done' };
  return delay.is_delayed ? { text: 'Needs attention', tone: 'bad' } : { text: 'On track', tone: 'active' };
}

export type EventGroup = 'orders' | 'dispatch' | 'delivery' | 'exceptions';

export const EVENT_META: Record<EventType, { label: string; group: EventGroup; tone: Tone }> = {
  ORDER_PLACED: { label: 'Order placed', group: 'orders', tone: 'neutral' },
  PAYMENT_CONFIRMED: { label: 'Payment confirmed', group: 'orders', tone: 'neutral' },
  RESTAURANT_ACCEPTED: { label: 'Restaurant accepted', group: 'orders', tone: 'info' },
  FOOD_READY: { label: 'Food ready', group: 'orders', tone: 'waiting' },
  OFFER_CREATED: { label: 'Rider offered', group: 'dispatch', tone: 'neutral' },
  OFFER_EXPIRED: { label: 'Offer expired', group: 'exceptions', tone: 'waiting' },
  OFFER_CANCELLED: { label: 'Offer withdrawn', group: 'exceptions', tone: 'waiting' },
  RIDER_ASSIGNED: { label: 'Rider assigned', group: 'dispatch', tone: 'active' },
  RIDER_ASSIGNMENT_REVOKED: { label: 'Assignment revoked', group: 'exceptions', tone: 'bad' },
  ORDER_PICKED_UP: { label: 'Order picked up', group: 'delivery', tone: 'active' },
  ORDER_DELIVERED: { label: 'Order delivered', group: 'delivery', tone: 'done' },
  ORDER_CANCELLED: { label: 'Order cancelled', group: 'exceptions', tone: 'bad' },
};

export const EVENT_GROUPS: { id: EventGroup; label: string }[] = [
  { id: 'orders', label: 'Orders' },
  { id: 'dispatch', label: 'Dispatch' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'exceptions', label: 'Exceptions' },
];

export const STAGE_LABELS: Record<string, string> = {
  PAYMENT_PENDING: 'Waiting for payment',
  AWAITING_RESTAURANT: 'Waiting for the restaurant',
  PREPARING: 'Preparing food',
  AWAITING_RIDER: 'Finding a rider',
  AWAITING_PICKUP: 'Rider heading to pickup',
  IN_TRANSIT: 'In transit',
  CLOSED: 'Closed',
};
