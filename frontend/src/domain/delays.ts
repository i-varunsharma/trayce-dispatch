import type { OrderStatus } from './order';

// Port of classifyDelay in backend/api/delays.js. Input and output keep the backend's
// field names so tests/parity.test.ts can run both over the same rows.

export interface DelayRow {
  now_ms: number;
  status: OrderStatus;
  payment_id: string | null;
  rider_id: string | null;
  seen_ms: number | null;
  created_ms: number;
  ready_ms: number | null;
  paid_ms: number | null;
  accepted_ms: number | null;
  ready_event_ms: number | null;
  assigned_ms: number | null;
  revoked_ms: number | null;
  pickup_ms: number | null;
  delivered_ms: number | null;
  cancelled_ms: number | null;
  pickup_estimate_seconds: number | null;
  expired_offers: number;
}

export type Stage =
  | 'PAYMENT_PENDING'
  | 'AWAITING_RESTAURANT'
  | 'PREPARING'
  | 'AWAITING_RIDER'
  | 'AWAITING_PICKUP'
  | 'IN_TRANSIT'
  | 'CLOSED';

export interface DelayAssessment {
  stage: Stage;
  delay_reason: Stage | 'LOCATION_STALE';
  order_age_seconds: number | null;
  stage_age_seconds: number | null;
  food_ready_seconds: number | null;
  assignment_wait_seconds: number | null;
  last_ping_age_seconds: number | null;
  expired_offers: number;
  threshold_seconds: number | null;
  is_delayed: boolean | null;
  delay_category: string;
  verified_root_cause: null;
}

/** Defaults from backend/api/delays.js, in seconds. */
export const THRESHOLDS = {
  payment: 120,
  restaurant: 180,
  preparation: 1200,
  dispatch: 180,
  pickup: 420,
  transitBuffer: 300,
} as const;

function elapsed(start: number | null, end: number | null): number | null {
  return start !== null && end !== null && end >= start ? end - start : null;
}
const seconds = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));

export function classifyDelay(o: DelayRow): DelayAssessment {
  const now = o.now_ms;
  const closed = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  const pingAge = !closed && o.rider_id ? elapsed(o.seen_ms, now) : null;
  const stale = pingAge !== null && pingAge >= 60000;
  const waiting = o.status === 'READY' && !o.rider_id;
  const waitStart = waiting ? (o.revoked_ms ?? o.ready_event_ms) : null;
  const readyEnd =
    o.status === 'READY' ? now : o.status === 'CANCELLED' ? o.cancelled_ms : o.pickup_ms;

  let stage: Stage;
  let start: number | null;
  let threshold: number | null = null;
  let category: string;
  if (closed) {
    stage = 'CLOSED';
    start = o.status === 'DELIVERED' ? o.delivered_ms : o.cancelled_ms;
    category = 'CLOSED';
  } else if (!o.payment_id) {
    stage = 'PAYMENT_PENDING';
    start = o.created_ms;
    threshold = THRESHOLDS.payment;
    category = 'PAYMENT_DELAY';
  } else if (o.status === 'PLACED') {
    stage = 'AWAITING_RESTAURANT';
    start = o.paid_ms;
    threshold = THRESHOLDS.restaurant;
    category = 'RESTAURANT_ACCEPTANCE_DELAY';
  } else if (o.status === 'ACCEPTED') {
    stage = 'PREPARING';
    start = o.accepted_ms;
    threshold = THRESHOLDS.preparation;
    category = 'PREPARATION_DELAY';
  } else if (waiting) {
    stage = 'AWAITING_RIDER';
    start = waitStart;
    threshold = THRESHOLDS.dispatch;
    category = 'DISPATCH_DELAY';
  } else if (o.status === 'READY') {
    stage = 'AWAITING_PICKUP';
    start = o.assigned_ms;
    threshold = THRESHOLDS.pickup;
    category = 'PICKUP_DELAY';
  } else {
    stage = 'IN_TRANSIT';
    start = o.pickup_ms;
    if (o.pickup_estimate_seconds !== null)
      threshold = o.pickup_estimate_seconds + THRESHOLDS.transitBuffer;
    category = 'IN_TRANSIT_DELAY';
  }

  const stageAge = elapsed(start, now);
  let delayed: boolean | null = null;
  if (closed) {
    delayed = false;
  } else if (stale) {
    delayed = true;
    threshold = 60;
    category = 'LOCATION_STALE';
  } else if (stageAge === null || threshold === null) {
    category = 'UNKNOWN';
  } else {
    delayed = stageAge >= threshold * 1000;
    if (!delayed) category = 'ON_TRACK';
  }

  return {
    stage,
    delay_reason: stale ? 'LOCATION_STALE' : stage,
    order_age_seconds: seconds(elapsed(o.created_ms, now)),
    stage_age_seconds: seconds(stageAge),
    food_ready_seconds: seconds(elapsed(o.ready_ms, readyEnd)),
    assignment_wait_seconds: seconds(elapsed(waitStart, now)),
    last_ping_age_seconds: seconds(pingAge),
    expired_offers: o.expired_offers,
    threshold_seconds: threshold,
    is_delayed: delayed,
    delay_category: category,
    verified_root_cause: null,
  };
}
