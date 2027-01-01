import type { DelayAssessment } from '../domain/delays';
import type { LatLng } from '../domain/geo';
import { EVENT_TYPES, type Offer, type OrderEvent, type OrderStatus } from '../domain/order';
import { boolean, InvalidResponseError, nullable, number, object, parseAssessment, point, status, string, type Json } from '../live/api';
import { gatewayRequest } from '../live/gateway';

// The live demo runner on this computer. See backend/demo/runner.js.

export const ROLES = ['customer', 'restaurant', 'rider', 'operations'] as const;
export type Role = (typeof ROLES)[number];
export const ACTIONS = ['place', 'pay', 'accept', 'ready', 'accept_offer', 'pickup', 'deliver'] as const;
export type StepAction = (typeof ACTIONS)[number];
export type SampleAction = StepAction | 'rider_offline' | 'rider_online';

/** No role means everything is automatic. `assist` lets automation drive the other roles. */
export interface Control {
  role: Role | null;
  assist: boolean;
}
export const WATCH: Control = { role: null, assist: true };

export interface NextStep {
  /** Null while the dispatch worker is looking for a rider. Nobody can click that step. */
  action: StepAction | null;
  role: Role | 'dispatch';
  by: 'auto' | 'you' | 'nobody' | 'dispatch';
  /** When automation takes the step. */
  at: number | null;
}
export interface SampleRider {
  id: string;
  name: string;
  location: LatLng;
  seenMs: number;
  /** Whether the rider's phone sends its location. The backend only notices the silence. */
  sending: boolean;
  online: boolean;
}
export interface Sample {
  now: number;
  expires: number;
  control: Control;
  orderId: string | null;
  status: OrderStatus | null;
  paid: boolean;
  riderId: string | null;
  next: NextStep | null;
  restaurant: { id: string; name: string; location: LatLng };
  /** Where the order goes. */
  customer: LatLng;
  riders: SampleRider[];
  offers: Offer[];
  /** The backend's order_events rows for this order. */
  events: OrderEvent[];
  delay: DelayAssessment | null;
  /** Dispatch stops after five minutes without a rider. */
  searchEnded: boolean;
}

function oneOf<T extends string>(source: Json, key: string, allowed: readonly T[]): T {
  const value = string(source, key);
  const known = allowed.find((candidate) => candidate === value);
  if (known === undefined) throw new InvalidResponseError(key);
  return known;
}
function list<T>(source: Json, key: string, read: (item: Json) => T): T[] {
  const value = source[key];
  if (!Array.isArray(value)) throw new InvalidResponseError(key);
  return value.map((item) => read(object(item, key)));
}

export function parseSample(value: unknown): Sample {
  const source = object(value, 'sample');
  const control = object(source['control'], 'control');
  const restaurant = object(source['restaurant'], 'restaurant');
  const next = source['next'] === null ? null : object(source['next'], 'next');
  const orderId = nullable(source, 'order_id', string);
  return {
    now: number(source, 'now'),
    expires: number(source, 'expires'),
    control: { role: nullable(control, 'role', (s, k) => oneOf(s, k, ROLES)), assist: boolean(control, 'assist') },
    orderId,
    status: source['status'] === null ? null : status(source),
    paid: boolean(source, 'paid'),
    riderId: nullable(source, 'rider_id', string),
    next: next && {
      action: nullable(next, 'action', (s, k) => oneOf(s, k, ACTIONS)),
      role: oneOf(next, 'role', [...ROLES, 'dispatch']),
      by: oneOf(next, 'by', ['auto', 'you', 'nobody', 'dispatch']),
      at: nullable(next, 'at', number),
    },
    restaurant: { id: string(restaurant, 'id'), name: string(restaurant, 'name'), location: point(restaurant, 'restaurant') },
    customer: point(source['customer'], 'customer'),
    riders: list(source, 'riders', (rider) => ({
      id: string(rider, 'id'),
      name: string(rider, 'name'),
      location: point(rider, 'rider'),
      seenMs: number(rider, 'seen_ms'),
      sending: boolean(rider, 'sending'),
      online: boolean(rider, 'online'),
    })),
    offers: list(source, 'offers', (offer) => ({
      id: string(offer, 'id'),
      riderId: string(offer, 'rider_id'),
      state: oneOf(offer, 'state', ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED']),
      createdMs: number(offer, 'created_ms'),
      expiresMs: number(offer, 'expires_ms'),
      radiusM: number(offer, 'radius_m'),
    })),
    events: list(source, 'events', (event) => ({
      id: number(event, 'id'),
      orderId: orderId ?? '',
      type: oneOf(event, 'type', EVENT_TYPES),
      at: number(event, 'at'),
      riderId: nullable(event, 'rider_id', string),
      offerId: nullable(event, 'offer_id', string),
    })),
    delay: source['delay'] === null ? null : parseAssessment(object(source['delay'], 'delay')),
    searchEnded: boolean(source, 'search_ended'),
  };
}

export class SampleClient {
  constructor(
    readonly baseUrl: string,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  private send(method: 'GET' | 'POST', path: string, key: string | null, body: unknown, signal: AbortSignal): Promise<unknown> {
    return gatewayRequest(this.fetcher, this.baseUrl + path, { method, key, body, signal });
  }

  async start(control: Control, signal: AbortSignal): Promise<{ key: string; sample: Sample }> {
    const answer = object(await this.send('POST', '/sessions', null, control, signal), 'sample');
    return { key: string(answer, 'key'), sample: parseSample(answer) };
  }
  async read(key: string, signal: AbortSignal): Promise<Sample> {
    return parseSample(await this.send('GET', '/session', key, undefined, signal));
  }
  async steer(key: string, control: Control, signal: AbortSignal): Promise<Sample> {
    return parseSample(await this.send('POST', '/session/control', key, control, signal));
  }
  async act(key: string, action: SampleAction, payload: Record<string, string>, signal: AbortSignal): Promise<Sample> {
    return parseSample(await this.send('POST', '/session/actions', key, { ...payload, action }, signal));
  }
  /** Works while the page is closing. If it is lost, the runner closes the unwatched sample itself. */
  async end(key: string): Promise<void> {
    await this.fetcher(`${this.baseUrl}/session`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}` },
      credentials: 'omit',
      keepalive: true,
    }).catch(() => undefined);
  }
}
