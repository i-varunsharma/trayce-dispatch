// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAccount } from '../src/account/client';
import { App } from '../src/App';
import { InvalidResponseError } from '../src/live/api';
import { frame, order, socket, supportBody } from './helpers';

vi.mock('../src/map/DispatchMap', () => ({ default: () => <div data-testid="map" /> }));
vi.mock('../src/components/SupplyChart', () => ({ default: () => null }));

const PASSWORD = 'a long test password';
const profile = (role = 'customer', changes: Record<string, unknown> = {}) => ({
  id: 'actor-1', email: `${role}@trayce.test`, name: 'Asha', role, expires_ms: Date.now() + 3_600_000,
  ...(role === 'customer' ? { test_payments: true, restaurants: [{ id: 'shop-1', name: 'Corner Kitchen' }] } : {}),
  ...(role === 'rider' ? { location: { lat: 28.46, lng: 77.06 } } : {}),
  ...changes,
});
const fail = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });

/** A backend with one possible user. `session` is what the login cookie would say. */
function server(role = 'customer', loggedIn = false) {
  const state = {
    session: loggedIn, orders: [] as unknown[], offers: [] as unknown[], me: profile(role),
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
      if (path === '/api/orders' && init.method === 'GET') return Response.json({ now: 1, orders: state.orders });
      if (path === '/api/orders') return Response.json(order({ status: 'PLACED', paid: false }), { status: 201 });
      if (path.endsWith('/offers')) return Response.json({ offers: state.offers });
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
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
});
afterEach(() => {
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
    const button = await screen.findByRole('button', { name: /^Order a veg thali/ });
    const placed = () => calls.filter(({ path, init }) => path === '/api/orders' && init.method === 'POST');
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
    await waitFor(() => { expect(button.getAttribute('aria-disabled')).toBe('false'); });
    await userEvent.click(button);
    await waitFor(() => { expect(placed()).toHaveLength(3); });
    expect(key(2)).not.toBe(key(0));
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
    expect(await screen.findByRole('button', { name: /^Order a veg thali/ }, { timeout: 4000 })).toBeTruthy();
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
    state.offers = [{ offer_id: 'offer-1', order_id: order().id, expires_ms: Date.now() + 30_000, radius_m: 1000 }];
    open();
    const accept = await screen.findByRole('button', { name: 'Accept' });
    expect(changes()).toEqual([]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Go online' }));
    await waitFor(() => { expect(changes()).toEqual(['/api/riders/actor-1/location']); });
    await userEvent.click(accept);
    await waitFor(() => { expect(changes()).toContain('/api/riders/actor-1/offers/offer-1/accept'); });
    expect(screen.queryByRole('button', { name: /decline/i })).toBeNull();
  });

  it.each([
    ['customer', order({ status: 'PLACED' }), null],
    ['customer', order({ status: 'PLACED', paid: false }), /^Pay/],
    ['restaurant', order({ status: 'PLACED', paid: false }), null],
    ['restaurant', order({ status: 'PLACED' }), /^Accept order/],
    ['rider', order({ status: 'PICKED_UP', rider_id: 'actor-1' }), /^Deliver/],
    ['admin', order({ status: 'ACCEPTED' }), null],
  ])('offers a %s only its own next step', async (role, current, step) => {
    const { state } = server(role, true);
    state.orders = [{ ...current, delay: null }];
    open();
    const row = within((await screen.findAllByRole('row'))[1] as HTMLElement);
    const names = row.queryAllByRole('button').map((button) => button.textContent);
    expect(names.filter((name) => !name.startsWith('Track'))).toEqual(step ? [expect.stringMatching(step)] : []);
  });
});
