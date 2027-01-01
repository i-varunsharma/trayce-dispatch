// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAccount, type AccountClient, type Dish } from '../src/account/client';
import { AccountStore } from '../src/account/store';
import { App } from '../src/App';
import type { OrderSnapshot } from '../src/domain/order';
import { InvalidResponseError } from '../src/live/api';
import { GatewayError } from '../src/live/gateway';
import { frame, order, socket, supportBody } from './helpers';

vi.mock('../src/map/DispatchMap', () => ({ default: () => <div data-testid="map" /> }));
vi.mock('../src/components/SupplyChart', () => ({ default: () => null }));

const PASSWORD = 'a long test password';
const profile = (role = 'customer', changes: Record<string, unknown> = {}) => ({
  id: 'actor-1', email: `${role}@trayce.test`, name: 'Asha', role, expires_ms: Date.now() + 3_600_000,
  ...(role === 'customer' ? { test_payments: true, restaurants: [{ id: 'shop-1', name: 'Corner Kitchen' }] } : {}),
  ...(role === 'rider' ? { location: { lat: 28.46, lng: 77.06 }, online: false } : {}),
  ...changes,
});
const thali: Dish = { id: 'dish-1', name: 'Veg thali', price: 180, available: true };
const kitchen = { id: 'shop-1', name: 'Corner Kitchen', location: { lat: 28.4691, lng: 77.0636 } };
const offer = (changes: Record<string, unknown> = {}) => ({
  offer_id: 'offer-1', order_id: order().id, expires_ms: Date.now() + 30_000, radius_m: 5000, restaurant: kitchen,
  pickup_distance_m: 1204, delivery_area: { lat: 28.5, lng: 77.09 }, delivery_distance_m: 4285, ...changes,
});
const fail = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });

/** A backend with one possible user. `session` is what the login cookie would say. */
function server(role = 'customer', loggedIn = false) {
  const state = {
    session: loggedIn, orders: [] as object[], offers: [] as unknown[], me: profile(role),
    /** As the real server keeps them: by idempotency key, with the exact request. */
    placed: new Map<string, { request: string; order: OrderSnapshot }>(),
    /** The request arrives, but its answer is lost. */
    lost: false, payLost: false, online: false,
    menus: { 'shop-1': [thali], 'shop-2': [], 'actor-1': [thali] } as Record<string, Dish[]>,
    fault: null as ((path: string) => Response | null) | null,
  };
  const calls: { path: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const link = socket();
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    if (url === '/backend/health') return Promise.resolve(Response.json({ ok: true, queued: 0 }));
    const path = url.slice('/backend'.length);
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    calls.push({ path, init, body });
    const answer = (): Response => {
      const fault = state.fault?.(path);
      if (fault) return fault;
      if (path === '/api/auth/login') {
        state.session = body['password'] === PASSWORD;
        return state.session ? Response.json(state.me) : fail(401, 'INVALID_LOGIN');
      }
      if (path === '/api/auth/signup') {
        state.session = true;
        return Response.json(state.me, { status: 201 });
      }
      if (path === '/api/auth/logout') state.session = false;
      else if (!state.session) return fail(401, 'UNAUTHORIZED');
      if (path === '/api/auth/me') return Response.json(state.me);
      if (path === '/api/orders' && init.method === 'GET')
        return Response.json({ orders: state.orders.map((item) => ({ restaurant: kitchen, ...item })) });
      if (path === '/api/orders') {
        const key = new Headers(init.headers).get('idempotency-key') ?? '';
        const request = init.body as string;
        const entry = state.placed.get(key) ?? {
          request, order: order({ id: crypto.randomUUID(), status: 'PLACED', paid: false, total: body['total'] as number }),
        };
        if (entry.request !== request) return fail(409, 'KEY_CONFLICT');
        const status = state.placed.has(key) ? 200 : 201;
        state.placed.set(key, entry);
        return state.lost ? new Response('', { status: 502 }) : Response.json(entry.order, { status });
      }
      const paying = [...state.placed.values()].find((entry) => path === `/api/orders/${entry.order.id}/pay`);
      if (paying) {
        if (paying.order.status !== 'PLACED') return fail(409, 'PAYMENT_CONFLICT');
        paying.order = { ...paying.order, paid: true };
        return state.payLost ? new Response('', { status: 502 }) : Response.json(paying.order);
      }
      const shop = /^\/api\/restaurants\/([^/]+)\/menu/.exec(path)?.[1];
      if (shop && init.method === 'GET') return Response.json({ restaurant_id: shop, items: state.menus[shop] ?? [] });
      if (path.endsWith('/availability')) state.online = body['available'] as boolean;
      if (path.endsWith('/offers')) return Response.json({ online: state.online, offers: state.online ? state.offers : [] });
      if (path.endsWith('/track')) return link.open(init.signal as AbortSignal);
      return Response.json({ ok: true });
    };
    return Promise.resolve(answer());
  });
  const changes = () => calls.filter(({ init }) => init.method === 'POST').map(({ path }) => path);
  return { state, calls, changes, link };
}
const open = () => {
  location.hash = '#account';
  render(<App />);
};
async function logIn(password = PASSWORD) {
  await userEvent.type(await screen.findByLabelText('Email'), 'customer@trayce.test');
  await userEvent.type(screen.getByLabelText('Password'), `${password}{Enter}`);
}
const label = () => screen.getByRole('region', { name: 'Data source' }).textContent;

beforeEach(() => {
  location.hash = '';
  localStorage.clear();
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

describe('account answers', () => {
  it('accepts only roles it knows', () => {
    expect(parseAccount(profile('admin'))).toMatchObject({ role: 'admin', restaurants: [], testPayments: false });
    expect(() => parseAccount(profile('superuser'))).toThrow(InvalidResponseError);
  });
});

describe('logging in', () => {
  it('sends no account request until the visitor asks for it', async () => {
    const { calls } = server();
    render(<App />);
    expect(calls).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Log in to Trayce' })).toBe(document.activeElement);
    expect(label()).toContain('Not logged in');
  });

  it('gives password managers and browsers what they need', async () => {
    server();
    open();
    const email = await screen.findByLabelText<HTMLInputElement>('Email');
    const password = screen.getByLabelText<HTMLInputElement>('Password');
    expect([email.type, email.autocomplete, email.required, email.getAttribute('spellcheck')]).toEqual(['email', 'username', true, 'false']);
    expect([password.type, password.autocomplete, password.required]).toEqual(['password', 'current-password', true]);
    // A form without a method would put the password in the address if scripts failed.
    expect(password.form?.method).toBe('post');
    await userEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(password.type).toBe('text');
  });

  it('explains a refusal, keeps the email, then opens the account by its own role', async () => {
    const { calls } = server('restaurant');
    open();
    await logIn('wrong password');
    expect((await screen.findByRole('alert')).textContent).toBe('Wrong email or password.');
    expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe('customer@trayce.test');
    await userEvent.clear(screen.getByLabelText('Password'));
    await userEvent.type(screen.getByLabelText('Password'), `${PASSWORD}{Enter}`);
    // The role is the server's answer. The page never sent one.
    expect(await screen.findByRole('heading', { name: 'Asha, Restaurant' })).toBe(document.activeElement);
    expect(label()).toContain('Live backend · Account');
    for (const { path, init, body } of calls) {
      expect(path).not.toContain(PASSWORD);
      expect(body).not.toHaveProperty('role');
      expect(init.credentials).toBe('same-origin');
      expect(init.headers).not.toHaveProperty('authorization');
    }
    expect(document.body.innerHTML).not.toContain(PASSWORD);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('says when the server is an older one without accounts', async () => {
    server().state.fault = () => fail(401, 'UNAUTHORIZED');
    open();
    expect(screen.queryByRole('alert')).toBeNull();
    await logIn();
    expect((await screen.findByRole('alert')).textContent).toContain('does not have accounts yet');
  });

  it('says when the server is not running', async () => {
    server().state.fault = () => new Response('', { status: 502 });
    open();
    expect((await screen.findByRole('alert')).textContent).toContain('npm start');
  });
});

describe('signing up', () => {
  const openForm = async () => {
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Create an account' }));
  };
  const fill = async (password = PASSWORD) => {
    await userEvent.type(screen.getByLabelText('Name'), 'Asha');
    await userEvent.type(screen.getByLabelText('Email'), 'asha@trayce.test');
    await userEvent.type(screen.getByLabelText('Password'), password);
  };

  it('creates the account and opens it, without asking for a role', async () => {
    const { calls } = server();
    await openForm();
    expect(screen.getByRole('heading', { name: 'Create your account' })).toBe(document.activeElement);
    const password = screen.getByLabelText<HTMLInputElement>('Password');
    expect([password.autocomplete, password.minLength, screen.getByLabelText<HTMLInputElement>('Name').autocomplete]).toEqual(['new-password', 8, 'name']);
    await fill();
    await userEvent.selectOptions(screen.getByLabelText('Delivery area'), 'Cyber City');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('heading', { name: 'Asha, Customer' })).toBeTruthy();
    const sent = calls.find(({ path }) => path === '/api/auth/signup');
    expect(sent?.body).toEqual({ name: 'Asha', email: 'asha@trayce.test', password: PASSWORD, location: { lat: 28.4951, lng: 77.0878 } });
    expect(document.body.innerHTML).not.toContain(PASSWORD);
  });

  it('explains a used email, and drops the message on the other form', async () => {
    const { state } = server();
    state.fault = (path) => (path === '/api/auth/signup' ? fail(409, 'EMAIL_TAKEN') : null);
    await openForm();
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That email already has an account. Log in instead.');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(screen.getByRole('heading', { name: 'Log in to Trayce' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('logged in', () => {
  it('resumes an open login, and logs out on the server', async () => {
    const { changes } = server('customer', true);
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Log out' }));
    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(changes()).toEqual(['/api/auth/logout']);
  });

  it('offers the account, not a login, from the other views', async () => {
    server('customer', true);
    open();
    await screen.findByRole('button', { name: 'Log out' });
    await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
    await userEvent.click(await screen.findByRole('button', { name: 'My account' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Log out' }));
    await screen.findByLabelText('Email');
    await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
    expect(await screen.findByRole('button', { name: 'Log in' })).toBeTruthy();
  });

  it('does not pretend to log out when the server is unreachable', async () => {
    const { state } = server('customer', true);
    open();
    const button = await screen.findByRole('button', { name: 'Log out' });
    state.fault = (path) => (path === '/api/auth/logout' ? new Response('', { status: 502 }) : null);
    await userEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toContain('did not answer');
    expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy();
  });

  it('returns to the form when the login ends elsewhere', async () => {
    const { state } = server('restaurant', true);
    state.orders = [{ ...order({ status: 'ACCEPTED' }), delay: null }];
    open();
    const ready = await screen.findByRole('button', { name: /^Mark food ready/ });
    state.session = false;
    await userEvent.click(ready);
    expect((await screen.findByRole('alert')).textContent).toBe('Your login has ended. Log in again.');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('places one order for a double click, and reuses its key after a lost answer', async () => {
    const { state, calls, changes } = server('customer', true);
    open();
    const add = await screen.findByRole('button', { name: 'Add one Veg thali' });
    const button = screen.getByRole('button', { name: 'Order' });
    await userEvent.click(button);
    await userEvent.click(add);
    const placed = () => calls.filter(({ path, init }) => path === '/api/orders' && init.method === 'POST');
    // An empty order was not sent.
    expect(placed()).toHaveLength(0);
    state.fault = (path) => (path === '/api/orders' ? new Response('', { status: 502 }) : null);
    await userEvent.dblClick(button);
    await waitFor(() => { expect(button.getAttribute('aria-disabled')).toBe('false'); });
    expect(placed()).toHaveLength(1);
    state.fault = null;
    await userEvent.click(button);
    await waitFor(() => { expect(placed()).toHaveLength(2); });
    const key = (index: number) => new Headers(placed()[index]?.init.headers).get('idempotency-key');
    expect(key(1)).toBe(key(0));
    expect(key(0)).toMatch(/^[0-9a-f-]{36}$/);
    // Paid right after the order exists.
    expect(changes().filter((path) => path.endsWith('/pay'))).toHaveLength(1);
    // The order exists, so the page starts an empty one. The same dish again is a new order.
    expect(await screen.findByText('Choose at least one dish.')).toBeTruthy();
    await userEvent.click(add);
    await waitFor(() => { expect(button.getAttribute('aria-disabled')).toBe('false'); });
    await userEvent.click(button);
    await waitFor(() => { expect(placed()).toHaveLength(3); });
    expect(key(2)).not.toBe(key(0));
  });

  describe('when the answer to an order is lost', () => {
    const two = [{ id: 'shop-1', name: 'Corner Kitchen' }, { id: 'shop-2', name: 'New Place' }];
    async function shopping() {
      const all = server('customer', true);
      all.state.me = profile('customer', { restaurants: two });
      all.state.menus['shop-2'] = [{ ...thali, id: 'dish-9', name: 'Lassi', price: 60 }];
      open();
      /** Chooses one dish at a restaurant and orders it. */
      const order = async (shop: string, dish: string) => {
        await userEvent.selectOptions(screen.getByLabelText('Restaurant'), shop);
        await userEvent.click(await screen.findByRole('button', { name: `Add one ${dish}` }));
        await userEvent.click(screen.getByRole('button', { name: /^Order for/ }));
      };
      await screen.findByLabelText('Restaurant');
      const done = () => screen.findByText('Choose at least one dish.');
      const paid = () => all.changes().filter((path) => path.endsWith('/pay'));
      return { ...all, order, done, paid };
    }

    it('says so, and a second try gets the same order', async () => {
      const { state, order, done, paid } = await shopping();
      state.lost = true;
      await order('Corner Kitchen', 'Veg thali');
      expect((await screen.findByRole('alert')).textContent).toContain('not clear whether your order arrived');
      state.lost = false;
      await userEvent.click(screen.getByRole('button', { name: 'Order for ₹180' }));
      await done();
      expect(state.placed.size).toBe(1);
      expect(paid()).toHaveLength(1);
    });

    it('lets another restaurant take an order, and still does not repeat the first one', async () => {
      const { state, order, done, paid } = await shopping();
      state.lost = true;
      await order('Corner Kitchen', 'Veg thali');
      await screen.findByRole('alert');
      state.lost = false;
      await order('New Place', 'Lassi');
      await done();
      // A new order with its own key. The old key would have been refused with KEY_CONFLICT.
      expect(screen.queryByRole('alert')).toBeNull();
      expect([...state.placed.values()].map((entry) => entry.order.total)).toEqual([180, 60]);
      await order('Corner Kitchen', 'Veg thali');
      await done();
      expect(state.placed.size).toBe(2);
      expect(paid()).toHaveLength(2);
      // The first order is settled now, so the same dish again is a third one.
      await order('Corner Kitchen', 'Veg thali');
      await waitFor(() => { expect(state.placed.size).toBe(3); });
    });

    it('remembers it after a visit to another view', async () => {
      const { state, order, done } = await shopping();
      state.lost = true;
      await order('Corner Kitchen', 'Veg thali');
      await screen.findByRole('alert');
      state.lost = false;
      await userEvent.click(screen.getByRole('radio', { name: 'Browser simulation' }));
      await userEvent.click(await screen.findByRole('button', { name: 'My account' }));
      await screen.findByLabelText('Restaurant');
      await order('Corner Kitchen', 'Veg thali');
      await done();
      expect(state.placed.size).toBe(1);
    });

    it.each([
      ['was paid from the list', { paid: true }, 180],
      ['was cancelled', { status: 'CANCELLED' }, 180],
      ['cost more than the menu does now', {}, 150],
    ] as const)('does not pay or repeat an order that %s', async (_, change, price) => {
      const { state, order, paid } = await shopping();
      state.lost = true;
      await order('Corner Kitchen', 'Veg thali');
      await screen.findByRole('alert');
      state.lost = false;
      for (const entry of state.placed.values()) entry.order = { ...entry.order, ...change };
      state.menus['shop-1'] = [{ ...thali, price }];
      await userEvent.click(await screen.findByRole('button', { name: `Order for ₹${price}` }, { timeout: 4000 }));
      await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('had arrived after all'); });
      expect(state.placed.size).toBe(1);
      expect(paid()).toHaveLength(0);
      // Pressing again is now a decision to order once more, at the price on the button.
      await userEvent.click(screen.getByRole('button', { name: `Order for ₹${price}` }));
      await waitFor(() => { expect(paid()).toHaveLength(1); });
      expect([...state.placed.values()].map((entry) => entry.order.total)).toEqual([180, price]);
    });
  });

  // A reload throws away everything the page holds. Only the browser's storage and the server stay.
  describe('when the page is reloaded before an order is settled', () => {
    const two = [{ id: 'shop-1', name: 'Corner Kitchen' }, { id: 'shop-2', name: 'New Place' }];
    async function shopping() {
      const all = server('customer', true);
      all.state.me = profile('customer', { restaurants: two });
      all.state.menus['shop-2'] = [{ ...thali, id: 'dish-9', name: 'Lassi', price: 60 }];
      const reload = async () => {
        cleanup();
        open();
        await screen.findByLabelText('Restaurant');
      };
      /** Builds the cart from nothing and presses the button. */
      const order = async (shop = 'Corner Kitchen', dish = 'Veg thali') => {
        await userEvent.selectOptions(screen.getByLabelText('Restaurant'), shop);
        await userEvent.click(await screen.findByRole('button', { name: `Add one ${dish}` }));
        await userEvent.click(screen.getByRole('button', { name: /^Order for/ }));
      };
      const done = () => screen.findByText('Choose at least one dish.');
      const says = async (text: string) => {
        await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain(text); });
      };
      const paid = () => all.changes().filter((path) => path.endsWith('/pay')).length;
      const sent = () => all.calls.filter(({ path, init }) => path === '/api/orders' && init.method === 'POST')
        .map(({ init, body }) => ({ key: new Headers(init.headers).get('idempotency-key') ?? '', total: body['total'] }));
      const lose = async () => {
        all.state.lost = true;
        await order();
        await says('not clear whether your order arrived');
        all.state.lost = false;
      };
      await reload();
      return { ...all, reload, order, done, says, paid, sent, lose };
    }

    it('gets the same order after a lost answer, and pays it once', async () => {
      const { state, reload, order, done, paid, sent, lose } = await shopping();
      await lose();
      expect(screen.getByRole('alert').textContent).toMatch(/same dishes.*also after a reload/);
      await reload();
      await order();
      await done();
      expect([state.placed.size, paid()]).toEqual([1, 1]);
      expect(sent()[1]).toEqual(sent()[0]);
      // Settled, so the same dishes are now a new order.
      expect(localStorage).toHaveLength(0);
      await reload();
      await order();
      await done();
      expect([state.placed.size, paid()]).toEqual([2, 2]);
    });

    it('has saved the attempt before the request leaves, and nothing personal with it', async () => {
      const { state, order, done } = await shopping();
      const everything = () => JSON.stringify(Object.keys(localStorage).map((name) => [name, localStorage.getItem(name)]));
      const stored: string[] = [];
      state.fault = (path) => {
        if (path === '/api/orders') stored.push(everything());
        return null;
      };
      state.lost = true;
      await order();
      await screen.findByRole('alert');
      const key = [...state.placed.keys()][0] ?? 'none';
      const saved = stored.find((text) => text.includes(key)) ?? '';
      expect(saved).toContain('dish-1');
      const records = JSON.parse(localStorage.getItem('trayce-checkout-actor-1') ?? '[]') as object[];
      expect(records.map((record) => Object.keys(record).sort())).toEqual([['key', 'lines', 'orderId', 'shopId', 'startedMs', 'total']]);
      expect(everything()).not.toMatch(/@|Asha|token|password|Corner|thali/i);
      expect(sessionStorage).toHaveLength(0);
      state.lost = false;
      await userEvent.click(screen.getByRole('button', { name: 'Order for ₹180' }));
      await done();
    });

    it.each([['arrived', true], ['never arrived', false]])('does not order twice when a payment whose answer was lost %s', async (_, arrives) => {
      const { state, reload, order, done, says, paid } = await shopping();
      state.payLost = arrives;
      state.fault = (path) => (!arrives && path.endsWith('/pay') ? new Response('', { status: 502 }) : null);
      await order();
      await says('did not confirm the payment');
      expect(screen.getByRole('alert').textContent).toContain('You do not need to order again');
      state.payLost = false;
      state.fault = null;
      await reload();
      await order();
      if (arrives) await says('had arrived after all');
      else await done();
      expect(state.placed.size).toBe(1);
      expect(paid()).toBe(arrives ? 1 : 2);
      expect([...state.placed.values()][0]?.order.paid).toBe(true);
    });

    it('treats the dishes as a new order once the customer has paid from the list', async () => {
      const { state, reload, order, done, says } = await shopping();
      state.fault = (path) => (path.endsWith('/pay') ? new Response('', { status: 502 }) : null);
      await order();
      await says('did not confirm the payment');
      state.fault = null;
      state.orders = [...state.placed.values()].map((entry) => entry.order);
      await reload();
      await userEvent.click(await screen.findByRole('button', { name: /^Pay ₹180/ }));
      await waitFor(() => { expect(localStorage).toHaveLength(0); });
      await waitFor(() => { expect(screen.getByRole('button', { name: 'Order' }).getAttribute('aria-disabled')).toBe('true'); });
      await order();
      await done();
      expect(state.placed.size).toBe(2);
    });

    it('still knows cart A after cart B and a reload', async () => {
      const { state, reload, order, done, paid, sent, lose } = await shopping();
      await lose();
      await order('New Place', 'Lassi');
      await done();
      await reload();
      await order();
      await done();
      expect([state.placed.size, paid()]).toEqual([2, 2]);
      const [a, b, again] = sent();
      expect([again, a?.key === b?.key]).toEqual([a, false]);
    });

    it.each([
      ['was paid from the list', { paid: true }, 180],
      ['was cancelled', { status: 'CANCELLED' }, 180],
      ['cost less than the menu asks now', {}, 220],
    ] as const)('neither pays nor repeats an order that %s', async (_, change, price) => {
      const { state, reload, order, says, paid, sent, lose } = await shopping();
      await lose();
      for (const entry of state.placed.values()) entry.order = { ...entry.order, ...change };
      state.menus['shop-1'] = [{ ...thali, price }];
      await reload();
      await order();
      await says('had arrived after all');
      expect([state.placed.size, paid()]).toEqual([1, 0]);
      expect(sent()[1]?.total).toBe(180);
      // The customer knows now. Pressing again is a decision for another one.
      await userEvent.click(screen.getByRole('button', { name: `Order for ₹${price}` }));
      await waitFor(() => { expect([state.placed.size, paid()]).toEqual([2, 1]); });
    });

    it('asks again when the price changed and the first try never arrived', async () => {
      const { state, calls, reload, order, done, says, paid, sent } = await shopping();
      const ordering = () => calls.at(-1)?.path === '/api/orders' && calls.at(-1)?.init.method === 'POST';
      state.fault = () => (ordering() ? new Response('', { status: 502 }) : null);
      await order();
      await says('not clear whether your order arrived');
      state.menus['shop-1'] = [{ ...thali, price: 220 }];
      state.fault = () => (ordering() ? fail(409, 'PRICE_CHANGED') : null);
      await reload();
      await order();
      await says('A price on this menu has just changed');
      expect(paid()).toBe(0);
      state.fault = null;
      await userEvent.click(screen.getByRole('button', { name: 'Order for ₹220' }));
      await done();
      expect(sent().map(({ total }) => total)).toEqual([180, 180, 220]);
      expect(sent()[2]?.key).not.toBe(sent()[0]?.key);
    });

    it('never uses the attempt of another customer, and keeps it for its owner', async () => {
      const { state, reload, order, done, sent, lose } = await shopping();
      await lose();
      const owner = state.me;
      await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
      await screen.findByLabelText('Email');
      state.me = profile('customer', { id: 'actor-2', name: 'Bina', restaurants: two });
      await logIn();
      await screen.findByRole('heading', { name: 'Bina, Customer' });
      await order();
      await done();
      expect(state.placed.size).toBe(2);
      state.me = owner;
      await reload();
      await order();
      await done();
      expect(state.placed.size).toBe(2);
      const [first, other, again] = sent();
      expect([again, first?.key === other?.key]).toEqual([first, false]);
    });

    it.each(['{', 'null', '[1,null,{}]', '[{"key":"x","shopId":"shop-1","lines":[{"dishId":"dish-1","quantity":1}],"total":1,"startedMs":1,"orderId":null}]'])(
      'orders normally when the stored text is %s', async (text) => {
        localStorage.setItem('trayce-checkout-actor-1', text);
        const { state, order, done, sent } = await shopping();
        await order();
        await done();
        expect([state.placed.size, sent()[0]?.total]).toEqual([1, 180]);
        expect(sent()[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
      });

    it('does not get stuck on a key that the server knows with other details', async () => {
      const { state, reload, order, done, says, paid, lose } = await shopping();
      await lose();
      // As if another version of this page had sent the dishes in another form.
      for (const entry of state.placed.values()) entry.request = '{}';
      await reload();
      await order();
      await says('had arrived after all');
      expect([state.placed.size, paid()]).toEqual([1, 0]);
      await userEvent.click(screen.getByRole('button', { name: 'Order for ₹180' }));
      await done();
      expect([state.placed.size, paid()]).toEqual([2, 1]);
    });

    it('works without browser storage, and then promises less', async () => {
      const closed = () => { throw new DOMException('denied', 'SecurityError'); };
      vi.stubGlobal('localStorage', { getItem: closed, setItem: closed, removeItem: closed });
      const { state, order, done, paid } = await shopping();
      state.lost = true;
      await order();
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(/before you reload/);
      expect(alert.textContent).not.toMatch(/also after a reload/);
      state.lost = false;
      await userEvent.click(screen.getByRole('button', { name: 'Order for ₹180' }));
      await done();
      expect([state.placed.size, paid()]).toEqual([1, 1]);
    });
  });

  it('sends dishes and quantities, never prices, with the total on screen', async () => {
    const { state, calls } = server('customer', true);
    state.menus['shop-1'] = [thali, { id: 'dish-2', name: 'Lassi', price: 59.99, available: true }];
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add one Veg thali' }));
    for (let i = 0; i < 4; i++) await userEvent.click(screen.getByRole('button', { name: 'Add one Lassi' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove one Lassi' }));
    await userEvent.click(screen.getByRole('button', { name: 'Order for ₹359.97' }));
    await waitFor(() => {
      expect(calls.find(({ path, init }) => path === '/api/orders' && init.method === 'POST')?.body).toEqual({
        restaurant_id: 'shop-1', total: 359.97,
        items: [{ menu_item_id: 'dish-1', quantity: 1 }, { menu_item_id: 'dish-2', quantity: 3 }],
      });
    });
  });

  it('shows the new price after a refusal, and sends it as a new order', async () => {
    const { state, calls } = server('customer', true);
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add one Veg thali' }));
    state.menus['shop-1'] = [{ ...thali, price: 200 }];
    state.fault = (path) => (path === '/api/orders' && calls.at(-1)?.init.method === 'POST' ? fail(409, 'PRICE_CHANGED') : null);
    await userEvent.click(screen.getByRole('button', { name: 'Order for ₹180' }));
    expect((await screen.findByRole('alert')).textContent).toContain('A price on this menu has just changed');
    // The dish stays chosen. Nothing was ordered at a price the customer had not seen.
    const again = await screen.findByRole('button', { name: 'Order for ₹200' });
    state.fault = null;
    await userEvent.click(again);
    await screen.findByText('Choose at least one dish.');
    const sent = calls.filter(({ path, init }) => path === '/api/orders' && init.method === 'POST');
    expect(sent.map(({ body }) => body['total'])).toEqual([180, 200]);
    const keys = sent.map(({ init }) => new Headers(init.headers).get('idempotency-key'));
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('switches to another restaurant with an empty order', async () => {
    const { state } = server('customer', true);
    state.me = profile('customer', { restaurants: [{ id: 'shop-1', name: 'Corner Kitchen' }, { id: 'shop-2', name: 'New Place' }] });
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add one Veg thali' }));
    await userEvent.selectOptions(screen.getByLabelText('Restaurant'), 'New Place');
    expect(await screen.findByText('This restaurant has no dishes on its menu right now.')).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText('Restaurant'), 'Corner Kitchen');
    await screen.findByRole('button', { name: 'Add one Veg thali' });
    expect(screen.getByRole('button', { name: 'Order' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('lets a restaurant add a dish, change a price and switch a dish off', async () => {
    const { state, calls } = server('restaurant', true);
    open();
    await userEvent.click(await screen.findByText('Edit your menu'));
    await userEvent.type(screen.getByLabelText('New dish'), 'Lassi');
    await userEvent.type(screen.getByLabelText('Price in ₹'), '59.99');
    state.fault = (path) => (path.endsWith('/menu') && calls.at(-1)?.init.method === 'POST' ? fail(409, 'ITEM_EXISTS') : null);
    await userEvent.click(screen.getByRole('button', { name: 'Add dish' }));
    expect((await screen.findByRole('alert')).textContent).toContain('already on your menu');
    expect(screen.getByLabelText<HTMLInputElement>('New dish').value).toBe('Lassi');
    state.fault = null;
    await userEvent.click(screen.getByRole('button', { name: 'Add dish' }));
    expect(await screen.findByText('Lassi is on your menu.')).toBeTruthy();
    const row = within(screen.getByRole('form', { name: 'Veg thali' }));
    await userEvent.clear(row.getByLabelText('Price ₹'));
    await userEvent.type(row.getByLabelText('Price ₹'), '200{Enter}');
    await waitFor(() => { expect(calls.filter(({ path }) => path.endsWith('/menu/dish-1'))).toHaveLength(1); });
    await waitFor(() => { expect(row.getByRole('button').getAttribute('aria-disabled')).toBe('false'); });
    await userEvent.click(row.getByRole('checkbox', { name: 'On the menu' }));
    await waitFor(() => { expect(calls.filter(({ path }) => path.endsWith('/menu/dish-1'))).toHaveLength(2); });
    expect(calls.filter(({ init }) => init.method === 'POST').map(({ path, body }) => [path, body]).slice(1)).toEqual([
      ['/api/restaurants/actor-1/menu', { name: 'Lassi', price: 59.99 }],
      ['/api/restaurants/actor-1/menu/dish-1', { price: 200 }],
      ['/api/restaurants/actor-1/menu/dish-1', { available: false }],
    ]);
  });

  it.each(['restaurant', 'admin'])('shows a %s that no rider was found, and repeats the search', async (role) => {
    const { state, changes } = server(role, true);
    state.orders = [{ ...order({ search_ended: true, search_retries_left: 2 }), delay: null }];
    state.fault = (path) => {
      if (path.endsWith('/search')) state.orders = [{ ...order({ search_retries_left: 1 }), delay: null }];
      return null;
    };
    open();
    expect(await screen.findByText('No rider found')).toBeTruthy();
    await userEvent.dblClick(screen.getByRole('button', { name: /^Search again \(2 left\)/ }));
    expect(await screen.findByText('Needs rider')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Search again/ })).toBeNull();
    expect(changes()).toEqual([`/api/orders/${order().id}/search`]);
  });

  it('offers no fourth search, but still a way to cancel', async () => {
    const { state } = server('restaurant', true);
    state.orders = [{ ...order({ search_ended: true, search_retries_left: 0 }), delay: null }];
    open();
    expect(await screen.findByText('No rider found')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Search again/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Cancel/ })).toBeTruthy();
  });

  it('tells a customer that the search ended, without controls that are not theirs', async () => {
    const { state, link } = server('customer', true);
    state.orders = [order({ search_ended: true })];
    open();
    expect(await screen.findByText('No rider found')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Search again|Cancel)/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Track/ }));
    act(() => { link.send(frame(order())); });
    const panel = within(await screen.findByRole('complementary', { name: 'Order details' }));
    expect(panel.getByText(/Looking for the nearest rider/)).toBeTruthy();
    act(() => { link.send(frame(order({ search_ended: true }))); });
    expect(await panel.findByText(/the search has ended/)).toBeTruthy();
  });

  it('cancels only after a second, separate click', async () => {
    const { state, calls } = server('customer', true);
    state.orders = [order({ status: 'ACCEPTED' })];
    open();
    await userEvent.dblClick(await screen.findByRole('button', { name: /^Cancel/ }));
    const keep = screen.getByRole('button', { name: /^Keep order/ });
    expect(keep).toBe(document.activeElement);
    await userEvent.click(keep);
    const cancel = screen.getByRole('button', { name: /^Cancel/ });
    expect(cancel).toBe(document.activeElement);
    const sent = () => calls.filter(({ path }) => path.endsWith('/status')).map(({ body }) => body);
    expect(sent()).toEqual([]);
    await userEvent.click(cancel);
    await userEvent.click(screen.getByRole('button', { name: /^Cancel it/ }));
    await waitFor(() => { expect(sent()).toEqual([{ status: 'CANCELLED' }]); });
  });

  it('takes one step for a double click, even when the next button appears at once', async () => {
    const { state, changes } = server('restaurant', true);
    state.orders = [{ ...order({ status: 'PLACED' }), delay: null }];
    state.fault = (path) => {
      if (path.endsWith('/status')) state.orders = [{ ...order({ status: 'ACCEPTED' }), delay: null }];
      return null;
    };
    open();
    await userEvent.dblClick(await screen.findByRole('button', { name: /^Accept order/ }));
    expect(await screen.findByRole('button', { name: /^Mark food ready/ })).toBeTruthy();
    expect(changes()).toEqual([`/api/orders/${order().id}/status`]);
  });

  it('streams an order and asks support with the cookie alone', async () => {
    const { state, calls, link } = server('customer', true);
    state.orders = [{ ...order(), delay: null }];
    state.fault = (path) => (path === '/api/support/ask' ? Response.json(supportBody({ order_id: order().id })) : null);
    open();
    await userEvent.click(await screen.findByRole('button', { name: /^Track/ }));
    act(() => { link.send(frame(order())); });
    const panel = within(await screen.findByRole('complementary', { name: 'Order details' }));
    await userEvent.click(await panel.findByRole('tab', { name: 'Support' }));
    await userEvent.type(panel.getByRole('textbox'), 'Where is it?{Enter}');
    expect(await panel.findByText('Your food is ready.')).toBeTruthy();
    for (const { init } of calls) {
      expect(init.credentials).toBe('same-origin');
      expect(init.headers).not.toHaveProperty('authorization');
    }
    await userEvent.click(screen.getByRole('button', { name: 'All orders' }));
    expect(await screen.findByRole('table', { name: 'Your orders' })).toBeTruthy();
  });

  it('lets a customer pay an order whose payment did not go through', async () => {
    const { state, changes } = server('customer', true);
    state.orders = [order({ status: 'PLACED', paid: false })];
    open();
    await userEvent.click(await screen.findByRole('button', { name: /^Pay ₹180/ }));
    await waitFor(() => { expect(changes()).toEqual([`/api/orders/${order().id}/pay`]); });
  });

  it('shows the first restaurant to a customer who was already waiting', async () => {
    const { state } = server('customer', true);
    const restaurants = state.me['restaurants' as keyof typeof state.me];
    state.me = profile('customer', { restaurants: [] });
    open();
    expect(await screen.findByText(/No restaurant has joined yet/)).toBeTruthy();
    state.me = profile('customer', { restaurants });
    expect(await screen.findByRole('button', { name: 'Add one Veg thali' }, { timeout: 5000 })).toBeTruthy();
  });

  it('lets an admin add a rider, and says who can now log in', async () => {
    const { state, calls } = server('admin', true);
    open();
    await userEvent.click(await screen.findByText('Add a restaurant or rider'));
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'Rider');
    await userEvent.type(screen.getByLabelText('Name'), 'Ravi');
    await userEvent.type(screen.getByLabelText('Email'), 'ravi@trayce.test');
    await userEvent.type(screen.getByLabelText('Password'), PASSWORD);
    state.fault = (path) => (path === '/api/accounts' ? fail(409, 'EMAIL_TAKEN') : null);
    const add = screen.getByRole('button', { name: 'Add account' });
    await userEvent.click(add);
    expect((await screen.findByRole('alert')).textContent).toContain('already has an account');
    // A refusal keeps what was typed.
    expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe('ravi@trayce.test');
    state.fault = null;
    await userEvent.click(add);
    expect(await screen.findByText('Ravi can now log in as a rider with ravi@trayce.test.')).toBeTruthy();
    expect(calls.filter(({ path }) => path === '/api/accounts').at(-1)?.body).toEqual({
      role: 'rider', name: 'Ravi', email: 'ravi@trayce.test', password: PASSWORD, location: { lat: 28.4691, lng: 77.0636 },
    });
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('');
  });

  it('puts a rider online only on request, and accepts the offer shown', async () => {
    const { state, changes } = server('rider', true);
    state.offers = [offer()];
    open();
    const online = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Go online' });
    expect([online.checked, changes()]).toEqual([false, []]);
    await userEvent.click(online);
    const accept = await screen.findByRole('button', { name: 'Accept' });
    expect(online.checked).toBe(true);
    expect(changes()).toEqual(['/api/riders/actor-1/availability', '/api/riders/actor-1/location']);
    await userEvent.click(accept);
    await waitFor(() => { expect(changes()).toContain('/api/riders/actor-1/offers/offer-1/accept'); });
    expect(screen.queryByRole('button', { name: /decline/i })).toBeNull();
  });

  it('tells the server at once when a rider goes offline, and sends no more positions', async () => {
    const { state, calls, changes } = server('rider', true);
    state.me = profile('rider', { online: true });
    state.online = true;
    state.offers = [offer()];
    open();
    // Still online from before, for example after a reload, so the switch says so.
    const online = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Go online' });
    expect(online.checked).toBe(true);
    await screen.findByRole('button', { name: 'Accept' });
    await userEvent.click(online);
    await waitFor(() => { expect(online.checked).toBe(false); });
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(calls.find(({ path }) => path.endsWith('/availability'))?.body).toEqual({ available: false });
    const before = changes().length;
    const polls = () => calls.filter(({ path }) => path.endsWith('/offers')).length;
    const seen = polls();
    await waitFor(() => { expect(polls()).toBeGreaterThan(seen + 1); }, { timeout: 6000 });
    expect(changes()).toHaveLength(before);
  }, 10_000);

  it('shows the choice at once, and switches back when the server does not confirm it', async () => {
    const { state } = server('rider', true);
    state.me = profile('rider', { online: true });
    state.online = true;
    let answer = (): void => undefined;
    const real = fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/availability')) return real(url, init);
      await new Promise<void>((resolve) => { answer = resolve; });
      return new Response('', { status: 502 });
    });
    open();
    const online = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Go online' });
    await userEvent.click(online);
    expect(online.checked).toBe(false);
    expect(screen.getByText('Telling the server…')).toBeTruthy();
    answer();
    expect((await screen.findByRole('alert')).textContent).toContain('did not answer');
    expect(online.checked).toBe(true);
    // Another browser of the same rider went offline.
    state.online = false;
    await waitFor(() => { expect(online.checked).toBe(false); }, { timeout: 4000 });
  });

  it('keeps sending the position of an offline rider who still carries food', async () => {
    const { state, changes } = server('rider', true);
    state.orders = [order({ status: 'PICKED_UP', rider_id: 'actor-1' })];
    open();
    expect(await screen.findByText(/still shared until you deliver/)).toBeTruthy();
    await waitFor(() => { expect(changes()).toEqual(['/api/riders/actor-1/location']); }, { timeout: 4000 });
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Go online' }).checked).toBe(false);
  });

  it('shows a rider the trip before accepting, and the exact place only afterwards', async () => {
    const { state } = server('rider', true);
    state.online = true;
    state.offers = [offer()];
    open();
    const text = (await screen.findByText(/^Offer for/)).textContent;
    expect(text).toContain('Pick up at Corner Kitchen, Sector 29, 1.2 km from you. Then about 4.3 km to the Cyber City area.');
    expect(text).not.toMatch(/\d\d\.\d{2}/);
    state.offers = [];
    state.orders = [order({ rider_id: 'actor-1', delivery_location: { lat: 28.49512, lng: 77.08783 } })];
    const row = within(await screen.findByRole('row', { name: /Corner Kitchen/ }, { timeout: 4000 }));
    expect(row.getByText('Corner Kitchen, Sector 29')).toBeTruthy();
    expect(row.getByText('(28.4951, 77.0878)').parentElement?.textContent).toBe('Cyber City (28.4951, 77.0878)');
  });

  it('shows no destination once an order is delivered or cancelled', async () => {
    const { state } = server('rider', true);
    state.orders = ['DELIVERED', 'CANCELLED'].map((status, i) =>
      order({ id: `${i}f0c9a52-1111-4222-8333-444455556666`, status: status as 'DELIVERED', rider_id: 'actor-1', delivery_location: null }));
    open();
    const rows = await screen.findAllByRole('row', { name: /Corner Kitchen/ });
    expect(rows.map((row) => row.querySelector('[data-label="Deliver to"]')?.textContent)).toEqual(['–', '–']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('forgets a destination with the delivery, even if the server then stops answering', async () => {
    const { state } = server('rider', true);
    state.orders = [order({ status: 'PICKED_UP', rider_id: 'actor-1', delivery_location: { lat: 28.49512, lng: 77.08783 } })];
    open();
    await screen.findByText('(28.4951, 77.0878)');
    let delivered = false;
    state.fault = (path) => {
      if (delivered) return new Response('', { status: 502 });
      delivered = path.endsWith('/status');
      return null;
    };
    await userEvent.click(screen.getByRole('button', { name: /^Deliver/ }));
    await waitFor(() => { expect(screen.queryByText('(28.4951, 77.0878)')).toBeNull(); });
    expect(await screen.findByText(/Showing the last known orders/)).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('28.4951');
  });

  // The address leaves with the press on Deliver, whatever becomes of the answer. Only the server brings it back.
  describe('when nobody knows whether a delivery was recorded', () => {
    const EXACT = '(28.4951, 77.0878)';
    const OTHER = '(28.4672, 77.0818)';
    const first = order({ status: 'PICKED_UP', rider_id: 'actor-1', delivery_location: { lat: 28.49512, lng: 77.08783 } });
    const second = order({ id: '4f0c9a52-1111-4222-8333-444455556666', status: 'PICKED_UP', rider_id: 'actor-1', delivery_location: { lat: 28.4672, lng: 77.0818 } });
    const delivered = { ...first, status: 'DELIVERED' as const, delivery_location: null };
    const list = (...orders: OrderSnapshot[]) => Response.json({ orders: orders.map((item) => ({ restaurant: kitchen, ...item })) });
    const gone = () => new Response('', { status: 502 });

    /** A rider with two orders on the bike. The test itself answers each delivery and each list, in any order. */
    async function riding() {
      const { state } = server('rider', true);
      state.orders = [first, second];
      open();
      await screen.findByText(EXACT);
      const answering = fetch;
      const lists: ((answer: Response) => void)[] = [];
      const deliveries: ((answer: Response) => void)[] = [];
      vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
        const waiting = url.endsWith('/api/orders') ? lists : url.endsWith('/status') ? deliveries : null;
        return waiting ? new Promise<Response>((resolve) => waiting.push(resolve)) : answering(url, init);
      });
      const row = (id: string) => within(screen.getByRole('button', { name: new RegExp(`^Deliver\\s*${id.slice(0, 8)}`) }).closest('tr') as HTMLElement);
      return {
        lists, deliveries, row,
        deliver: async () => {
          await userEvent.click(row(first.id).getByRole('button'));
          await waitFor(() => { expect(deliveries).toHaveLength(1); });
        },
        /** Waits for the list request number `n`, then answers it. */
        answer: async (n: number, response: Response) => {
          await waitFor(() => { expect(lists.length).toBeGreaterThanOrEqual(n); }, { timeout: 4000 });
          await act(async () => {
            lists[n - 1]?.(response);
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
        },
        settle: (response: Response) => act(async () => {
          deliveries[0]?.(response);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }),
      };
    }

    it('hides that address and no other, while every refresh fails too', async () => {
      const { deliver, settle, answer, row } = await riding();
      await deliver();
      await settle(gone());
      // Before any refresh has answered, and after the first two have failed.
      for (const refresh of [0, 1, 2]) {
        if (refresh) await answer(refresh, gone());
        expect(screen.queryByText(EXACT)).toBeNull();
        expect(document.body.innerHTML).not.toMatch(/28\.4951|77\.0878/);
        expect(screen.getByText(OTHER)).toBeTruthy();
      }
      // Nothing was confirmed, so the page must not say that it was. The rider can press again.
      expect(screen.queryByText('Delivered')).toBeNull();
      expect(row(first.id).getByText('On the way')).toBeTruthy();
      expect(screen.getAllByRole('alert').map(({ textContent }) => textContent).join()).toContain('not clear whether the delivery was recorded');
      // It was. The next answer that does arrive says so, and has no address either.
      await answer(3, list(delivered, second));
      expect(await screen.findByText('Delivered')).toBeTruthy();
      expect(screen.queryByText(EXACT)).toBeNull();
      expect(screen.getByText(OTHER)).toBeTruthy();
    }, 12_000);

    it('shows it again once a list asked for afterwards says that the order is still on its way', async () => {
      const { deliver, settle, answer, row } = await riding();
      await deliver();
      await settle(gone());
      await answer(1, gone());
      expect(screen.queryByText(EXACT)).toBeNull();
      await answer(2, list(first, second));
      expect(row(first.id).getByText(EXACT)).toBeTruthy();
    }, 12_000);

    it('ignores a list that was asked for before the press, whenever it arrives', async () => {
      const { deliver, settle, answer, lists } = await riding();
      // The regular refresh is on its way when the rider presses Deliver.
      await waitFor(() => { expect(lists).toHaveLength(1); }, { timeout: 4000 });
      await deliver();
      await settle(gone());
      await answer(1, list(first, second));
      expect(screen.queryByText(EXACT)).toBeNull();
      await answer(2, gone());
      expect(screen.queryByText(EXACT)).toBeNull();
      expect(screen.getByText(OTHER)).toBeTruthy();
    }, 12_000);

    it.each([
      ['another browser delivered it before', 409, 'INVALID_TRANSITION', false],
      ['it is not theirs any more', 403, 'FORBIDDEN', false],
      ['the server failed half-way', 500, 'INTERNAL', false],
      // These two refuse before anybody looks at the order, so the food still has to get there.
      ['the limit was reached', 429, 'RATE_LIMITED', true],
      ['the server was too busy', 503, 'BUSY', true],
    ])('after a refusal because %s, trusts only an answer that leaves the order alone', async (_, status, code, stays) => {
      const { deliver, settle, answer } = await riding();
      await deliver();
      await settle(fail(status, code));
      await answer(1, gone());
      expect(screen.queryByText(EXACT) !== null).toBe(stays);
      expect(screen.getByText(OTHER)).toBeTruthy();
      expect(screen.queryByText('Delivered')).toBeNull();
    }, 12_000);

    it.each([
      ['going offline', 'checkbox', 'Go online', '/availability'],
      ['logging out', 'button', 'Log out', '/logout'],
    ])('treats a lost answer to %s the same way, for orders not picked up yet', async (_, role, name, path) => {
      const { state } = server('rider', true);
      state.me = profile('rider', { online: true });
      state.online = true;
      state.orders = [{ ...first, status: 'READY' }, second];
      open();
      await screen.findByText(EXACT);
      // The answer is lost, and the list never answers at all.
      const answering = fetch;
      vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) =>
        url.endsWith(path) ? Promise.resolve(gone()) : url.endsWith('/api/orders') ? new Promise<Response>(() => undefined) : answering(url, init));
      await userEvent.click(screen.getByRole(role, { name }));
      await waitFor(() => { expect(screen.queryByText(EXACT)).toBeNull(); });
      expect(screen.getByText(OTHER)).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Asha, Rider' })).toBeTruthy();
    });

    it('stays hidden at whatever step the older list arrives', async () => {
      vi.useFakeTimers();
      const later = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
      for (let step = 0; step < 20; step++) {
        const lists: { resolve: (items: unknown) => void; reject: (error: unknown) => void }[] = [];
        let lose: (error: unknown) => void = () => undefined;
        const client = {
          baseUrl: '/backend', me: () => Promise.resolve(parseAccount(profile('rider'))),
          work: () => Promise.resolve({ online: false, offers: [] }), sendLocation: () => Promise.resolve(),
          orders: () => new Promise((resolve, reject) => lists.push({ resolve, reject })),
          setStatus: () => new Promise((_, reject) => { lose = reject; }),
        };
        const store = new AccountStore(client as unknown as AccountClient);
        await store.enter();
        const items = [{ order: first, shop: kitchen, delay: null }];
        lists[0]?.resolve(items);
        await later(3000);
        expect(lists).toHaveLength(2);
        // The lost answer and the older list arrive in one instant, this many promises apart.
        const done = store.setStatus(first.id, 'DELIVERED');
        lose(new GatewayError('UNREACHABLE', ''));
        for (let i = 0; i < step; i++) await Promise.resolve();
        lists[1]?.resolve(items);
        await later();
        expect(lists).toHaveLength(3);
        lists[2]?.reject(new GatewayError('UNREACHABLE', ''));
        await done;
        const state = store.getState();
        expect(state.kind === 'logged-in' && state.orders?.map((item) => [item.order.status, item.order.delivery_location]), `step ${step}`)
          .toEqual([['PICKED_UP', null]]);
        store.leave();
      }
    });
  });

  it('hides where an order goes while it may have moved on, but not where carried food goes', async () => {
    const { state } = server('rider', true);
    state.me = profile('rider', { online: true });
    state.online = true;
    state.orders = [
      order({ status: 'READY', rider_id: 'actor-1', delivery_location: { lat: 28.49512, lng: 77.08783 } }),
      order({ id: '4f0c9a52-1111-4222-8333-444455556666', status: 'PICKED_UP', rider_id: 'actor-1', delivery_location: { lat: 28.4672, lng: 77.0818 } }),
    ];
    open();
    await screen.findByText('(28.4951, 77.0878)');
    // No answer, so the restaurant may have cancelled it or another rider may have it.
    state.fault = () => new Response('', { status: 502 });
    await waitFor(() => { expect(screen.queryByText('(28.4951, 77.0878)')).toBeNull(); }, { timeout: 4000 });
    expect(screen.getByText('(28.4672, 77.0818)')).toBeTruthy();
    state.fault = null;
    expect(await screen.findByText('(28.4951, 77.0878)', {}, { timeout: 4000 })).toBeTruthy();
    // Going offline hands it back. From here the list never answers, so the page has to know that by itself.
    const answering = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) =>
      url.endsWith('/api/orders') ? new Promise<Response>(() => undefined) : answering(url, init));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Go online' }));
    await waitFor(() => { expect(screen.queryByText('(28.4951, 77.0878)')).toBeNull(); });
    expect(screen.getByText('(28.4672, 77.0818)')).toBeTruthy();
  }, 10_000);

  it('does not bring a destination back with a list that was asked for before the delivery', async () => {
    const { state } = server('rider', true);
    const exact = order({ status: 'PICKED_UP', rider_id: 'actor-1', delivery_location: { lat: 28.49512, lng: 77.08783 } });
    state.orders = [exact];
    open();
    await screen.findByText('(28.4951, 77.0878)');
    // From here the lists wait, so the test decides which answer comes first.
    const lists: ((answer: Response) => void)[] = [];
    const answering = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) =>
      url.endsWith('/api/orders') ? new Promise<Response>((resolve) => lists.push(resolve)) : answering(url, init));
    const list = (item: OrderSnapshot) => Response.json({ orders: [{ restaurant: kitchen, ...item }] });
    await waitFor(() => { expect(lists).toHaveLength(1); }, { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: /^Deliver/ }));
    await waitFor(() => { expect(lists).toHaveLength(2); });
    lists[0]?.(list(exact));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByText('(28.4951, 77.0878)')).toBeNull();
    lists[1]?.(list({ ...exact, status: 'DELIVERED', delivery_location: null }));
    expect(await screen.findByText('Delivered')).toBeTruthy();
    expect(screen.queryByText('(28.4951, 77.0878)')).toBeNull();
  });

  // The last column is who may cancel, as in changeStatus() in backend/api/orders.js.
  it.each([
    ['customer', order({ status: 'PLACED' }), null, true],
    ['customer', order({ status: 'PLACED', paid: false }), /^Pay/, true],
    ['customer', order({ status: 'READY' }), null, false],
    ['restaurant', order({ status: 'PLACED', paid: false }), null, true],
    ['restaurant', order({ status: 'PLACED' }), /^Accept order/, true],
    ['restaurant', order({ status: 'READY' }), null, true],
    ['restaurant', order({ status: 'PICKED_UP' }), null, false],
    ['rider', order({ status: 'READY', rider_id: 'actor-1' }), /^Pick up/, false],
    ['rider', order({ status: 'PICKED_UP', rider_id: 'actor-1' }), /^Deliver/, false],
    ['admin', order({ status: 'ACCEPTED' }), null, true],
    ['admin', order({ status: 'READY' }), null, true],
    ['admin', order({ status: 'DELIVERED' }), null, false],
  ])('offers a %s only its own next step', async (role, current, step, cancels) => {
    const { state } = server(role, true);
    state.orders = [{ ...current, delay: null }];
    open();
    const row = within((await screen.findAllByRole('row'))[1] as HTMLElement);
    const names = row.queryAllByRole('button').map((button) => button.textContent);
    expect(names.filter((name) => !/^(Track|Cancel)/.test(name))).toEqual(step ? [expect.stringMatching(step)] : []);
    expect(names.some((name) => name.startsWith('Cancel'))).toBe(cancels);
  });
});
