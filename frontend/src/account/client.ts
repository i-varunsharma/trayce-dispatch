import type { DelayAssessment } from '../domain/delays';
import type { LatLng } from '../domain/geo';
import type { OrderSnapshot, OrderStatus } from '../domain/order';
import { boolean, InvalidResponseError, number, object, parseAssessment, parseOrder, point, string, type Json } from '../live/api';
import { gatewayRequest } from '../live/gateway';

// The backend's account routes. See backend/api/accounts.js.
// The login is an HttpOnly cookie, so nothing in this file can read or leak it.

export const ACCOUNT_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export interface Account {
  /** The same id as in the account's orders. */
  id: string;
  email: string;
  name: string;
  role: AccountRole;
  /** When this login ends. */
  expiresMs: number;
  /** Customers only: where they can order, and whether the server offers its test payment. */
  restaurants: { id: string; name: string }[];
  testPayments: boolean;
  /** Riders only: the last position the backend knows. */
  location: LatLng | null;
}
/** What a person fills in for a new account. */
export interface NewAccount {
  name: string;
  email: string;
  password: string;
  location: LatLng;
}
export type StaffRole = 'restaurant' | 'rider';
export interface AccountOrder {
  order: OrderSnapshot;
  /** Operations only. */
  delay: DelayAssessment | null;
}
export interface RiderOffer {
  id: string;
  orderId: string;
  expiresMs: number;
}

const items = (source: Json, key: string): Json[] => {
  const value = source[key];
  if (!Array.isArray(value)) throw new InvalidResponseError(key);
  return value.map((item) => object(item, key));
};

export function parseAccount(value: unknown): Account {
  const source = object(value, 'account');
  const name = string(source, 'role');
  const role = ACCOUNT_ROLES.find((known) => known === name);
  if (!role) throw new InvalidResponseError('role');
  return {
    email: string(source, 'email'),
    name: string(source, 'name'),
    role,
    id: string(source, 'id'),
    expiresMs: number(source, 'expires_ms'),
    restaurants: role === 'customer' ? items(source, 'restaurants').map((shop) => ({ id: string(shop, 'id'), name: string(shop, 'name') })) : [],
    testPayments: role === 'customer' && boolean(source, 'test_payments'),
    location: source['location'] ? point(source['location'], 'location') : null,
  };
}

export class AccountClient {
  constructor(
    readonly baseUrl: string,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  private send(
    method: 'GET' | 'POST',
    path: string,
    signal: AbortSignal,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    return gatewayRequest(this.fetcher, this.baseUrl + path, { method, signal, body, headers });
  }

  async me(signal: AbortSignal): Promise<Account> {
    return parseAccount(await this.send('GET', '/api/auth/me', signal));
  }
  async signUp(person: NewAccount, signal: AbortSignal): Promise<Account> {
    return parseAccount(await this.send('POST', '/api/auth/signup', signal, person));
  }
  async logIn(email: string, password: string, signal: AbortSignal): Promise<Account> {
    return parseAccount(await this.send('POST', '/api/auth/login', signal, { email, password }));
  }
  async logOut(signal: AbortSignal): Promise<void> {
    await this.send('POST', '/api/auth/logout', signal, {});
  }
  /** Admin only. The new restaurant or rider logs in with this email and password. */
  async addStaff(role: StaffRole, person: NewAccount, signal: AbortSignal): Promise<void> {
    await this.send('POST', '/api/accounts', signal, { role, ...person });
  }
  async orders(signal: AbortSignal): Promise<AccountOrder[]> {
    const source = object(await this.send('GET', '/api/orders', signal), 'orders');
    return items(source, 'orders').map((item) => ({
      order: parseOrder(item),
      delay: item['delay'] == null ? null : parseAssessment(object(item['delay'], 'delay')),
    }));
  }
  /** The same key always means the same order, so a repeated request is harmless. */
  async place(restaurantId: string, key: string, signal: AbortSignal): Promise<string> {
    const body = { restaurant_id: restaurantId, items: [{ name: 'Veg thali', quantity: 1, price: 180 }] };
    return parseOrder(await this.send('POST', '/api/orders', signal, body, { 'idempotency-key': key })).id;
  }
  async pay(orderId: string, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/orders/${encodeURIComponent(orderId)}/pay`, signal, {});
  }
  async setStatus(orderId: string, status: OrderStatus, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/orders/${encodeURIComponent(orderId)}/status`, signal, { status });
  }
  async offers(riderId: string, signal: AbortSignal): Promise<RiderOffer[]> {
    const source = object(await this.send('GET', `/api/riders/${encodeURIComponent(riderId)}/offers`, signal), 'offers');
    return items(source, 'offers').map((offer) => ({
      id: string(offer, 'offer_id'),
      orderId: string(offer, 'order_id'),
      expiresMs: number(offer, 'expires_ms'),
    }));
  }
  async accept(riderId: string, offerId: string, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/riders/${encodeURIComponent(riderId)}/offers/${encodeURIComponent(offerId)}/accept`, signal, {});
  }
  async sendLocation(riderId: string, location: LatLng, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/riders/${encodeURIComponent(riderId)}/location`, signal, { lat: location.lat, lng: location.lng });
  }
}
