import type { DelayAssessment, Stage } from '../domain/delays';
import {
  ORDER_STATUSES,
  type OrderItem,
  type OrderSnapshot,
  type OrderStatus,
  type RiderLocation,
} from '../domain/order';
import type { LatLng } from '../domain/geo';
import type { SupportAnswer } from '../domain/support';

// The network is untrusted input. Every response is checked field by field before
// it becomes a typed value, so a proxy error page cannot crash a component.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export class InvalidResponseError extends Error {
  constructor(what: string) {
    super(`The server sent an unexpected response (${what}).`);
    this.name = 'InvalidResponseError';
  }
}

export type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function object(value: unknown, what: string): Json {
  if (!isObject(value)) throw new InvalidResponseError(what);
  return value;
}
export function string(source: Json, key: string): string {
  const value = source[key];
  if (typeof value !== 'string') throw new InvalidResponseError(key);
  return value;
}
export function number(source: Json, key: string): number {
  const value = source[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new InvalidResponseError(key);
  return value;
}
export function boolean(source: Json, key: string): boolean {
  const value = source[key];
  if (typeof value !== 'boolean') throw new InvalidResponseError(key);
  return value;
}
export const nullable = <T>(source: Json, key: string, read: (s: Json, k: string) => T): T | null =>
  source[key] === null || source[key] === undefined ? null : read(source, key);

function isoDate(source: Json, key: string): string {
  const value = string(source, key);
  if (Number.isNaN(Date.parse(value))) throw new InvalidResponseError(key);
  return value;
}
export function point(value: unknown, what: string): LatLng {
  const source = object(value, what);
  const lat = number(source, 'lat');
  const lng = number(source, 'lng');
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new InvalidResponseError(what);
  return { lat, lng };
}
export function status(source: Json): OrderStatus {
  const value = string(source, 'status');
  const known = ORDER_STATUSES.find((candidate) => candidate === value);
  if (!known) throw new InvalidResponseError('status');
  return known;
}
function location(value: unknown): RiderLocation | null {
  if (value === null || value === undefined) return null;
  const source = object(value, 'rider location');
  return {
    ...point(source, 'rider location'),
    seen_ms: number(source, 'seen_ms'),
    online: boolean(source, 'online'),
  };
}
/** The backend stores items as the customer sent them, so accept its documented aliases. */
function item(value: unknown): OrderItem {
  const source = object(value, 'item');
  const label = [source['name'], source['item_id'], source['id'], source['menu_item_id'], source['sku']].find(
    (candidate) => typeof candidate === 'string',
  );
  const quantity = source['quantity'] ?? source['qty'];
  const price = source['price'] ?? source['unit_price'];
  return {
    name: label ?? 'Unnamed item',
    quantity: typeof quantity === 'number' ? quantity : 1,
    price: typeof price === 'number' ? price : null,
  };
}

export function parseOrder(value: unknown): OrderSnapshot {
  const source = object(value, 'order');
  const items = source['items'];
  return {
    id: string(source, 'id'),
    status: status(source),
    total: number(source, 'total'),
    paid: boolean(source, 'paid'),
    customer_id: string(source, 'customer_id'),
    restaurant_id: string(source, 'restaurant_id'),
    rider_id: nullable(source, 'rider_id', string),
    // Only an explicit null means hidden. A missing one is a broken answer.
    delivery_location: source['delivery_location'] === null ? null : point(source['delivery_location'], 'delivery_location'),
    items: Array.isArray(items) ? items.map(item) : [],
    created_at: isoDate(source, 'created_at'),
    updated_at: isoDate(source, 'updated_at'),
    rider_location: location(source['rider_location']),
    eta_seconds: nullable(source, 'eta_seconds', number),
    // Evaluation orders do not have these two.
    search_ended: nullable(source, 'search_ended', boolean) ?? false,
    search_retries_left: nullable(source, 'search_retries_left', number) ?? 0,
  };
}

export function parseAssessment(source: Json): DelayAssessment {
  return {
    // Unknown stages still render: labels fall back to the raw value.
    stage: string(source, 'stage') as Stage,
    delay_reason: string(source, 'delay_reason') as DelayAssessment['delay_reason'],
    order_age_seconds: nullable(source, 'order_age_seconds', number),
    stage_age_seconds: nullable(source, 'stage_age_seconds', number),
    food_ready_seconds: nullable(source, 'food_ready_seconds', number),
    assignment_wait_seconds: nullable(source, 'assignment_wait_seconds', number),
    last_ping_age_seconds: nullable(source, 'last_ping_age_seconds', number),
    expired_offers: number(source, 'expired_offers'),
    threshold_seconds: nullable(source, 'threshold_seconds', number),
    is_delayed: nullable(source, 'is_delayed', boolean),
    delay_category: string(source, 'delay_category'),
    verified_root_cause: null,
  };
}

export function parseSupport(value: unknown): SupportAnswer {
  const source = object(value, 'support answer');
  const provider = string(source, 'source');
  if (provider !== 'gemini' && provider !== 'local') throw new InvalidResponseError('source');
  const calls = source['tool_calls'];
  return {
    order_id: string(source, 'order_id'),
    intent: string(source, 'intent'),
    status: status(source),
    ...parseAssessment(source),
    eta_seconds: nullable(source, 'eta_seconds', number),
    location: location(source['location']),
    tool_calls: Array.isArray(calls) ? calls.filter((call) => typeof call === 'string') : [],
    selected_tool: string(source, 'selected_tool'),
    source: provider,
    answer: string(source, 'answer'),
  };
}

export interface Health {
  ok: boolean;
  queued: number | null;
}
export function parseHealth(value: unknown): Health {
  const source = object(value, 'health');
  return { ok: boolean(source, 'ok'), queued: nullable(source, 'queued', number) };
}

const MESSAGES: Record<number, string> = {
  401: 'The token is missing, invalid or expired.',
  403: 'This token does not own that order.',
  404: 'No order has that ID.',
  429: 'Too many requests. Try again in a minute.',
  503: 'The backend is not ready.',
};

export async function toApiError(response: Response): Promise<ApiError> {
  let code = `HTTP_${response.status}`;
  try {
    const body: unknown = await response.json();
    const error = isObject(body) ? body['error'] : null;
    if (isObject(error) && typeof error['code'] === 'string') code = error['code'];
  } catch {
    // A proxy may answer with HTML. The status code is enough.
  }
  const retryAfter = Number(response.headers.get('retry-after') ?? NaN);
  return new ApiError(
    response.status,
    code,
    MESSAGES[response.status] ?? `The request failed (HTTP ${response.status}).`,
    Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : null,
  );
}

export class ApiClient {
  constructor(
    readonly baseUrl: string,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async json(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    timeoutMs: number,
    alsoAccept?: number,
  ): Promise<unknown> {
    const response = await this.fetcher(this.baseUrl + path, {
      credentials: 'omit',
      ...init,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok && response.status !== alsoAccept) throw await toApiError(response);
    try {
      return (await response.json()) as unknown;
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError')) throw error;
      throw new InvalidResponseError('not JSON');
    }
  }

  /** A 503 with a health body means "running, but dispatch is stalled", not "unreachable". */
  async health(signal: AbortSignal): Promise<Health> {
    return parseHealth(await this.json('/health', {}, signal, 8_000, 503));
  }

  /** The backend's own Gemini budget tops out at 8 s, so allow a little longer. */
  async askSupport(token: string | null, orderId: string, question: string, signal: AbortSignal): Promise<SupportAnswer> {
    const body = JSON.stringify({ order_id: orderId, question });
    const headers = { ...(token === null ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' };
    const credentials = token === null ? 'same-origin' : 'omit';
    return parseSupport(await this.json('/api/support/ask', { method: 'POST', headers, body, credentials }, signal, 12_000));
  }
}
