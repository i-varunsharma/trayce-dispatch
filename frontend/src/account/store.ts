import type { OrderStatus } from '../domain/order';
import { ApiClient } from '../live/api';
import { GatewayError } from '../live/gateway';
import { LiveSession } from '../live/session';
import type { Account, AccountClient, AccountOrder, NewAccount, RiderOffer, StaffRole } from './client';

export type AccountState =
  /** Asking the server whether this browser is already logged in. */
  | { kind: 'checking' }
  | { kind: 'logged-out'; busy: boolean; problem: string | null }
  | {
      kind: 'logged-in';
      account: Account;
      /** Null until the first answer. */
      orders: AccountOrder[] | null;
      offers: RiderOffer[];
      /** Rider only: whether this page keeps the rider online. */
      sharing: boolean;
      reachable: boolean;
      pending: string | null;
      problem: string | null;
    };
type LoggedIn = Extract<AccountState, { kind: 'logged-in' }>;

const POLL_MS = 2_000;
const PING_MS = 10_000;

const MESSAGES: Record<string, string> = {
  INVALID_LOGIN: 'Wrong email or password.',
  RATE_LIMITED: 'Too many attempts. Wait a minute, then try again.',
  EMAIL_TAKEN: 'That email already has an account. Log in instead.',
  INVALID_INPUT: 'The server did not accept these details. Check each field and try again.',
  UNREACHABLE: 'The Trayce server did not answer. Try again in a moment. On your own computer, start it with npm start.',
  TEST_PAYMENTS_OFF: 'This server takes no test payments, so the order stays unpaid.',
  FORBIDDEN: 'The backend refused: this account may not do that.',
  OFFER_EXPIRED: 'That offer expired. Dispatch is offering the order again.',
  OFFER_CONFLICT: 'The backend refused: the offer is no longer active, or you are offline.',
  PAYMENT_REQUIRED: 'The backend refused: the order is not paid yet.',
  INVALID_TRANSITION: 'The backend refused: the order has already moved on.',
  STATE_CONFLICT: 'The backend refused: the order changed a moment earlier.',
};
const codeOf = (error: unknown): string => (error instanceof GatewayError ? error.code : '');
const explain = (error: unknown): string =>
  MESSAGES[codeOf(error)] ?? 'That did not go through. Check the current state and try again.';

/**
 * The logged-in account. The server decides who that is on every request. This object
 * holds only what is on screen, and drops all of it when the session ends.
 */
export class AccountStore {
  readonly live: LiveSession;
  private state: AccountState = { kind: 'checking' };
  private readonly listeners = new Set<() => void>();
  /** Replaced whenever the account changes, so a late answer cannot land in the next session. */
  private scope = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pinged = 0;
  /** Kept until the order exists, so a retry cannot place a second one. */
  private orderKey: string | null = null;
  /** The last answer about this browser's login, for the header of the other views. */
  private member = false;

  constructor(private readonly client: AccountClient) {
    this.live = new LiveSession(new ApiClient(client.baseUrl));
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): AccountState => this.state;
  readonly isMember = (): boolean => this.member;

  /** Opening the account view. The cookie may still belong to an open session. */
  async enter(): Promise<void> {
    const signal = this.reset({ kind: 'checking' });
    try {
      this.open(await this.client.me(signal));
    } catch (error) {
      if (signal.aborted) return;
      this.reset({ kind: 'logged-out', busy: false, problem: codeOf(error) === 'UNAUTHORIZED' ? null : explain(error) });
    }
  }
  /** Leaving the view stops all requests, but stays logged in, like any other site. */
  leave(): void {
    this.reset({ kind: 'checking' });
  }

  logIn(email: string, password: string): Promise<void> {
    return this.come((signal) => this.client.logIn(email, password, signal));
  }
  /** A new customer is logged in at once. */
  signUp(person: NewAccount): Promise<void> {
    return this.come((signal) => this.client.signUp(person, signal));
  }
  private async come(enter: (signal: AbortSignal) => Promise<Account>): Promise<void> {
    if (this.state.kind !== 'logged-out' || this.state.busy) return;
    const signal = this.reset({ kind: 'logged-out', busy: true, problem: null });
    try {
      this.open(await enter(signal));
    } catch (error) {
      if (!signal.aborted) this.reset({ kind: 'logged-out', busy: false, problem: explain(error) });
    }
  }
  /** Switching between the two forms. */
  forgetProblem(): void {
    if (this.state.kind === 'logged-out') this.set({ ...this.state, problem: null });
  }
  /** Only the server can end a session, so a failed request must not look like a logout. */
  async logOut(): Promise<void> {
    await this.run('log-out', async (signal) => {
      await this.client.logOut(signal);
      if (!signal.aborted) this.reset({ kind: 'logged-out', busy: false, problem: null });
    });
  }

  place(restaurantId: string): Promise<void> {
    this.orderKey ??= crypto.randomUUID();
    const key = this.orderKey;
    return this.run('place', async (signal) => {
      const id = await this.client.place(restaurantId, key, signal);
      this.orderKey = null;
      await this.client.pay(id, signal);
    });
  }
  /** For an order whose payment did not go through the first time. */
  pay(orderId: string): Promise<void> {
    return this.run(orderId, (signal) => this.client.pay(orderId, signal));
  }
  /** Resolves to true once the restaurant or rider can log in. */
  async addStaff(role: StaffRole, person: NewAccount): Promise<boolean> {
    let added = false;
    await this.run('add-staff', async (signal) => {
      await this.client.addStaff(role, person, signal);
      added = true;
    });
    return added;
  }
  setStatus(orderId: string, status: OrderStatus): Promise<void> {
    return this.run(orderId, (signal) => this.client.setStatus(orderId, status, signal));
  }
  accept(offer: RiderOffer): Promise<void> {
    return this.run(offer.id, (signal) => this.client.accept(this.loggedIn().account.id, offer.id, signal));
  }
  share(sharing: boolean): void {
    this.pinged = 0;
    this.update({ sharing });
    if (sharing) void this.read();
  }
  follow(orderId: string): void {
    this.live.connect(orderId, null);
  }
  unfollow(): void {
    this.live.disconnect();
  }

  private loggedIn(): LoggedIn {
    if (this.state.kind !== 'logged-in') throw new Error('Not logged in');
    return this.state;
  }
  private reset(state: AccountState): AbortSignal {
    this.scope.abort();
    this.scope = new AbortController();
    clearTimeout(this.timer);
    this.live.disconnect();
    this.pinged = 0;
    this.orderKey = null;
    this.set(state);
    return this.scope.signal;
  }
  private open(account: Account): void {
    this.set({ kind: 'logged-in', account, orders: null, offers: [], sharing: false, reachable: true, pending: null, problem: null });
    void this.read();
  }
  /** True when the session is over, in which case the screen already says so. */
  private ended(error: unknown): boolean {
    if (codeOf(error) !== 'UNAUTHORIZED') return false;
    this.reset({ kind: 'logged-out', busy: false, problem: 'Your login has ended. Log in again.' });
    return true;
  }

  private async read(): Promise<void> {
    clearTimeout(this.timer);
    const { signal } = this.scope;
    if (this.state.kind !== 'logged-in') return;
    const { account, sharing } = this.state;
    try {
      if (sharing && account.location && Date.now() - this.pinged >= PING_MS) {
        await this.client.sendLocation(account.id, account.location, signal);
        this.pinged = Date.now();
      }
      const [orders, offers, current] = await Promise.all([
        this.client.orders(signal),
        account.role === 'rider' ? this.client.offers(account.id, signal) : [],
        // Until the admin adds the first restaurant, a customer is waiting for one to appear.
        account.role === 'customer' && !account.restaurants.length ? this.client.me(signal) : account,
      ]);
      if (signal.aborted) return;
      this.update({ orders, offers, account: current, reachable: true });
    } catch (error) {
      if (signal.aborted || this.ended(error)) return;
      this.update({ reachable: false });
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.read(), POLL_MS);
  }

  /** One change at a time. The backend checks each one again. */
  private async run(pending: string, change: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.state.kind !== 'logged-in' || this.state.pending) return;
    const { signal } = this.scope;
    this.update({ pending, problem: null });
    let problem: string | null = null;
    try {
      await change(signal);
    } catch (error) {
      if (signal.aborted || this.ended(error)) return;
      problem = explain(error);
    }
    if (signal.aborted) return;
    this.update({ pending: null, problem });
    await this.read();
  }

  private update(changes: Partial<LoggedIn>): void {
    if (this.state.kind === 'logged-in') this.set({ ...this.state, ...changes });
  }
  private set(state: AccountState): void {
    this.state = state;
    if (state.kind !== 'checking') this.member = state.kind === 'logged-in';
    for (const listener of this.listeners) listener();
  }
}
