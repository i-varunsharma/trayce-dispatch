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
  /** Riders only: the last position the backend knows, and whether dispatch counts them as online. */
  location: LatLng | null;
  online: boolean;
}
/** What a person fills in for a new account. */
export interface NewAccount {
  name: string;
  email: string;
  password: string;
  location: LatLng;
}
export type StaffRole = 'restaurant' | 'rider';
export interface Shop {
  name: string;
  location: LatLng;
}
export interface AccountOrder {
  order: OrderSnapshot;
  shop: Shop;
  /** Operations only. */
  delay: DelayAssessment | null;
}
export interface Dish {
  id: string;
  name: string;
  /** Rupees. Only the restaurant sets it, and only the server charges it. */
  price: number;
  available: boolean;
}
export interface CartLine {
  dishId: string;
  quantity: number;
}
export interface RiderOffer {
  id: string;
  orderId: string;
  expiresMs: number;
  shop: Shop;
  pickupMeters: number;
  /** Rounded by the server to about a kilometre. The exact place comes with the assignment. */
  deliveryArea: LatLng;
  deliveryMeters: number;
}
export interface RiderWork {
  /** What dispatch thinks, which is what counts. */
  online: boolean;
  offers: RiderOffer[];
}

const items = (source: Json, key: string): Json[] => {
  const value = source[key];
  if (!Array.isArray(value)) throw new InvalidResponseError(key);
  return value.map((item) => object(item, key));
};

function shop(source: Json): Shop {
  const restaurant = object(source['restaurant'], 'restaurant');
  return { name: string(restaurant, 'name'), location: point(restaurant['location'], 'restaurant') };
}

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
    online: role === 'rider' && boolean(source, 'online'),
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
      shop: shop(item),
      delay: item['delay'] == null ? null : parseAssessment(object(item['delay'], 'delay')),
    }));
  }
  /** Customers get the dishes they can order now, a restaurant its whole menu. */
  async menu(restaurantId: string, signal: AbortSignal): Promise<Dish[]> {
    const source = object(await this.send('GET', `/api/restaurants/${encodeURIComponent(restaurantId)}/menu`, signal), 'menu');
    return items(source, 'items').map((dish) => ({
      id: string(dish, 'id'),
      name: string(dish, 'name'),
      price: number(dish, 'price'),
      available: boolean(dish, 'available'),
    }));
  }
  async addDish(restaurantId: string, name: string, price: number, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/restaurants/${encodeURIComponent(restaurantId)}/menu`, signal, { name, price });
  }
  async changeDish(restaurantId: string, dishId: string, changes: Partial<Pick<Dish, 'price' | 'available'>>, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/restaurants/${encodeURIComponent(restaurantId)}/menu/${encodeURIComponent(dishId)}`, signal, changes);
  }
  /**
   * The same key always means the same order. A repeated request gets the order as it is now.
   * `total` is what the customer saw. The server refuses the order if its own total differs.
   */
  async place(restaurantId: string, lines: CartLine[], total: number, key: string, signal: AbortSignal): Promise<OrderSnapshot> {
    const body = {
      restaurant_id: restaurantId,
      items: lines.map(({ dishId, quantity }) => ({ menu_item_id: dishId, quantity })),
      total,
    };
    return parseOrder(await this.send('POST', '/api/orders', signal, body, { 'idempotency-key': key }));
  }
  async pay(orderId: string, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/orders/${encodeURIComponent(orderId)}/pay`, signal, {});
  }
  async setStatus(orderId: string, status: OrderStatus, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/orders/${encodeURIComponent(orderId)}/status`, signal, { status });
  }
  /** The restaurant or an admin, after the search for a rider has ended. */
  async searchAgain(orderId: string, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/orders/${encodeURIComponent(orderId)}/search`, signal, {});
  }
  async work(riderId: string, signal: AbortSignal): Promise<RiderWork> {
    const source = object(await this.send('GET', `/api/riders/${encodeURIComponent(riderId)}/offers`, signal), 'offers');
    return {
      online: boolean(source, 'online'),
      offers: items(source, 'offers').map((offer) => ({
        id: string(offer, 'offer_id'),
        orderId: string(offer, 'order_id'),
        expiresMs: number(offer, 'expires_ms'),
        shop: shop(offer),
        pickupMeters: number(offer, 'pickup_distance_m'),
        deliveryArea: point(offer['delivery_area'], 'delivery_area'),
        deliveryMeters: number(offer, 'delivery_distance_m'),
      })),
    };
  }
  /** Only this call takes a rider offline at once. Without it, the backend waits for 60 silent seconds. */
  async setAvailable(riderId: string, available: boolean, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/riders/${encodeURIComponent(riderId)}/availability`, signal, { available });
  }
  async accept(riderId: string, offerId: string, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/riders/${encodeURIComponent(riderId)}/offers/${encodeURIComponent(offerId)}/accept`, signal, {});
  }
  async sendLocation(riderId: string, location: LatLng, signal: AbortSignal): Promise<void> {
    await this.send('POST', `/api/riders/${encodeURIComponent(riderId)}/location`, signal, { lat: location.lat, lng: location.lng });
  }
}
