import { type EventType, type OrderEvent, type OrderSnapshot, type OrderStatus } from '../domain/order';
import type { DelayAssessment } from '../domain/delays';
import type { SupportAnswer } from '../domain/support';
import type { OrderDetail } from '../state/detail';
import type { ApiClient, Health } from './api';
import { followOrder, type StreamState } from './stream';
import { readClaims } from './token';

export const LIVE_EVENT_LIMIT = 200;
const HEALTH_INTERVAL_MS = 30_000;

export type HealthState = { kind: 'unknown' } | { kind: 'up'; health: Health } | { kind: 'down' };

export interface LiveState {
  stream: StreamState | null;
  order: OrderSnapshot | null;
  /** Changes seen since connecting. The API has no history endpoint. */
  events: readonly OrderEvent[];
  /** From the last support answer. Dropped as soon as the order moves on. */
  delay: { assessment: DelayAssessment; checkedMs: number } | null;
  health: HealthState;
}

const REACHED: Record<OrderStatus, EventType> = {
  PLACED: 'ORDER_PLACED',
  ACCEPTED: 'RESTAURANT_ACCEPTED',
  READY: 'FOOD_READY',
  PICKED_UP: 'ORDER_PICKED_UP',
  DELIVERED: 'ORDER_DELIVERED',
  CANCELLED: 'ORDER_CANCELLED',
};

/**
 * Compares two snapshots. The stream carries state, not history, so after a
 * reconnect some steps may be missing. Only what the snapshots prove is reported.
 */
export function observedChanges(previous: OrderSnapshot, next: OrderSnapshot): Omit<OrderEvent, 'id'>[] {
  const at = Date.parse(next.updated_at);
  const change = (type: EventType, riderId: string | null = null) => ({
    orderId: next.id,
    type,
    at,
    riderId,
    offerId: null,
  });
  const changes: Omit<OrderEvent, 'id'>[] = [];
  if (!previous.paid && next.paid) changes.push(change('PAYMENT_CONFIRMED'));
  if (previous.rider_id && previous.rider_id !== next.rider_id)
    changes.push(change('RIDER_ASSIGNMENT_REVOKED', previous.rider_id));
  const assigned = next.rider_id && next.rider_id !== previous.rider_id;
  const moved = previous.status !== next.status;
  // Food is ready before a rider can be assigned. Pickup comes after.
  if (moved && next.status === 'READY') changes.push(change('FOOD_READY'));
  if (assigned) changes.push(change('RIDER_ASSIGNED', next.rider_id));
  if (moved && next.status !== 'READY') changes.push(change(REACHED[next.status], next.rider_id));
  return changes;
}

/** One tracked order. The token lives in this object's memory and nowhere else. */
export class LiveSession {
  private state: LiveState = {
    stream: null,
    order: null,
    events: [],
    delay: null,
    health: { kind: 'unknown' },
  };
  private readonly listeners = new Set<() => void>();
  private stopStream: (() => void) | null = null;
  private credentials: { token: string | null; orderId: string } | null = null;
  private asking: AbortController | null = null;
  private eventSeq = 0;

  constructor(private readonly api: ApiClient) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): LiveState => this.state;

  /** No token means the page's own session cookie decides who is asking. */
  connect(orderId: string, token: string | null): void {
    this.disconnect();
    this.credentials = { orderId, token };
    this.set({ order: null, events: [], delay: null });
    this.open(orderId, token);
  }
  /** Tries again now instead of after the backoff. The last known state stays. */
  resume(): void {
    if (!this.credentials) return;
    this.stopStream?.();
    this.open(this.credentials.orderId, this.credentials.token);
  }
  private open(orderId: string, token: string | null): void {
    this.stopStream = followOrder({
      url: `${this.api.baseUrl}/api/orders/${encodeURIComponent(orderId)}/track`,
      token,
      expiresAtMs: (token !== null && readClaims(token)?.expiresAtMs) || null,
      onSnapshot: (order) => {
        this.receive(order);
      },
      onState: (stream) => {
        if (stream.kind === 'live' && this.state.stream?.kind === 'live') return;
        this.set({ stream });
      },
    });
  }

  /** Stops the stream and forgets the token. */
  disconnect(): void {
    this.stopStream?.();
    this.stopStream = null;
    this.asking?.abort();
    this.asking = null;
    this.credentials = null;
    this.set({ stream: null, order: null, events: [], delay: null });
  }

  async ask(question: string, signal?: AbortSignal): Promise<SupportAnswer> {
    if (!this.credentials) throw new Error('Connect to an order first.');
    const { token, orderId } = this.credentials;
    this.asking?.abort();
    const asking = new AbortController();
    this.asking = asking;
    const either = signal ? AbortSignal.any([asking.signal, signal]) : asking.signal;
    const before = this.state.order;
    const answer = await this.api.askSupport(token, orderId, question, either);
    either.throwIfAborted();
    // The order may have moved on while the question was in flight.
    const after = this.state.order;
    if (
      answer.status === after?.status &&
      before?.status === after.status &&
      before.paid === after.paid &&
      before.rider_id === after.rider_id
    )
      this.set({ delay: { assessment: answer, checkedMs: Date.now() } });
    return answer;
  }

  /** Polls readiness while the page is visible. Returns a cleanup function. */
  watchHealth(): () => void {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      clearTimeout(timer);
      if (!document.hidden) {
        let health: HealthState;
        try {
          health = { kind: 'up', health: await this.api.health(abort.signal) };
        } catch {
          health = { kind: 'down' };
        }
        if (abort.signal.aborted) return;
        this.set({ health });
      }
      timer = setTimeout(() => void check(), HEALTH_INTERVAL_MS);
    };
    void check();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }

  private receive(order: OrderSnapshot): void {
    const previous = this.state.order;
    const found = previous
      ? observedChanges(previous, order)
      : [{ orderId: order.id, type: 'ORDER_PLACED' as const, at: Date.parse(order.created_at), riderId: null, offerId: null }];
    const events = found.length
      ? [...this.state.events, ...found.map((event) => ({ ...event, id: ++this.eventSeq }))].slice(-LIVE_EVENT_LIMIT)
      : this.state.events;
    this.set({ order, events, delay: found.length ? null : this.state.delay });
  }

  private set(changes: Partial<LiveState>): void {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) listener();
  }
}

export function liveOrderDetail(state: LiveState, now: number): OrderDetail | null {
  const { order } = state;
  if (!order) return null;
  const location = order.rider_location;
  return {
    id: order.id,
    status: order.status,
    paid: order.paid,
    total: order.total,
    items: order.items,
    now,
    createdMs: Date.parse(order.created_at),
    updatedMs: Date.parse(order.updated_at),
    // The API returns the restaurant's ID but not its name or position.
    restaurant: { id: order.restaurant_id, name: null, location: null },
    customer: { id: order.customer_id, location: order.delivery_location },
    rider: order.rider_id
      ? {
          id: order.rider_id,
          location,
          seenMs: location?.seen_ms ?? null,
          online: location?.online ?? null,
          slots: null,
        }
      : null,
    searchEnded: order.search_ended,
    etaSeconds: order.eta_seconds,
    timeline: state.events,
    timelineComplete: false,
    timelineRecorded: false,
    offers: null,
    delay: state.delay?.assessment ?? null,
    delayCheckedMs: state.delay?.checkedMs ?? null,
  };
}
