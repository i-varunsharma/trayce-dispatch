import { InvalidResponseError, nullable, number, object, string } from '../live/api';
import type { CartLine } from './client';

/** An order that was sent and is not settled yet: nobody has confirmed both the order and its payment. */
export interface Checkout {
  /** The idempotency key. The server never creates two orders for one key. */
  key: string;
  shopId: string;
  /** In `canonical` order, so that a repeated request is exactly the same. */
  lines: CartLine[];
  /** Rupees on the button when the customer first pressed it. */
  total: number;
  startedMs: number;
  /** Set once the order is known to exist. Then only the payment is open. */
  orderId: string | null;
}

const KEEP_MS = 24 * 3_600_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const canonical = (lines: CartLine[]): CartLine[] =>
  lines.map(({ dishId, quantity }) => ({ dishId, quantity })).sort((a, b) => (a.dishId < b.dishId ? -1 : 1));

/** Anything can be in browser storage: an older version, another script, half a write. */
function parse(value: unknown): Checkout {
  const source = object(value, 'checkout');
  const lines = source['lines'];
  const key = string(source, 'key');
  if (!UUID.test(key) || !Array.isArray(lines)) throw new InvalidResponseError('checkout');
  return {
    key,
    shopId: string(source, 'shopId'),
    lines: lines.map((value: unknown) => {
      const line = object(value, 'line');
      return { dishId: string(line, 'dishId'), quantity: number(line, 'quantity') };
    }),
    total: number(source, 'total'),
    startedMs: number(source, 'startedMs'),
    orderId: nullable(source, 'orderId', string),
  };
}

/**
 * Unsettled orders in this browser, separately for each account. They survive a reload and a logout, so the same
 * cart still finds the order it may already have created. A record holds IDs, quantities and the total. It holds no
 * name, address or login, and nothing in it gives access to the order.
 */
export class OpenCheckouts {
  /** Lists the browser refused to store. While there is one, it counts instead of the stored one. */
  private readonly unsaved = new Map<string, Checkout[]>();

  find(accountId: string, shopId: string, lines: CartLine[]): Checkout | undefined {
    const cart = JSON.stringify(lines);
    return this.read(accountId).find((known) => known.shopId === shopId && JSON.stringify(known.lines) === cart);
  }
  /** Adds or replaces one. False means that a reload would forget it. */
  keep(accountId: string, checkout: Checkout): boolean {
    return this.write(accountId, [...this.read(accountId).filter(({ key }) => key !== checkout.key), checkout]);
  }
  /** Takes the key or the order's ID. */
  settle(accountId: string, id: string): void {
    const open = this.read(accountId);
    const rest = open.filter(({ key, orderId }) => key !== id && orderId !== id);
    if (rest.length < open.length) this.write(accountId, rest);
  }

  /** Always from storage, because another tab may have changed it. */
  private read(accountId: string): Checkout[] {
    let found: unknown = this.unsaved.get(accountId);
    if (!found) {
      try {
        found = JSON.parse(localStorage.getItem(storageKey(accountId)) ?? '[]');
      } catch {
        return [];
      }
    }
    if (!Array.isArray(found)) return [];
    return found.flatMap((value: unknown) => {
      try {
        const checkout = parse(value);
        return Math.abs(Date.now() - checkout.startedMs) < KEEP_MS ? [checkout] : [];
      } catch {
        return [];
      }
    });
  }
  private write(accountId: string, list: Checkout[]): boolean {
    try {
      if (list.length) localStorage.setItem(storageKey(accountId), JSON.stringify(list));
      else localStorage.removeItem(storageKey(accountId));
      this.unsaved.delete(accountId);
      return true;
    } catch {
      // Blocked or full. The page itself can still remember.
      this.unsaved.set(accountId, list);
      return false;
    }
  }
}
const storageKey = (accountId: string): string => `trayce-checkout-${accountId}`;
