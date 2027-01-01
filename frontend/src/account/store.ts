import { isTerminal, type OrderSnapshot, type OrderStatus } from '../domain/order';
import { ApiClient } from '../live/api';
import { GatewayError } from '../live/gateway';
import { LiveSession } from '../live/session';
import { canonical, OpenCheckouts } from './checkout';
import type { Account, AccountClient, AccountOrder, CartLine, Dish, NewAccount, RiderOffer, StaffRole } from './client';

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
      /** A customer's chosen restaurant, or the restaurant itself. Its dishes are null until the first answer. */
      shopId: string | null;
      menu: Dish[] | null;
      /** Rider only, and always the server's answer. While true, this page keeps sending the position. */
      online: boolean;
      reachable: boolean;
      pending: string | null;
      problem: string | null;
    };
type LoggedIn = Extract<AccountState, { kind: 'logged-in' }>;

const POLL_MS = 2_000;
const PING_MS = 10_000;

const MESSAGES: Record<string, string> = {
  INVALID_LOGIN: 'Wrong email or password.',
  // Only an older backend, without these routes, asks for a token here.
  UNAUTHORIZED: 'This Trayce server does not have accounts yet. The other views still work.',
  RATE_LIMITED: 'Too many attempts. Wait a minute, then try again.',
  EMAIL_TAKEN: 'That email already has an account. Log in instead.',
  INVALID_INPUT: 'The server did not accept these details. Check each field and try again.',
  ORDER_UNKNOWN: 'The server did not answer, so it is not clear whether your order arrived. Order the same dishes again to finish it. This browser remembers the first try for a day, also after a reload, so it does not become a second order.',
  ORDER_UNKNOWN_UNSAVED: 'The server did not answer, so it is not clear whether your order arrived. Press Order again before you reload or close this page. This browser does not let the page save your first try, so after that only your order list shows whether it arrived.',
  PAYMENT_UNKNOWN: 'Your order arrived, but the server did not confirm the payment. You do not need to order again. If the order in your list still has a Pay button, press that.',
  DELIVERY_UNKNOWN: 'The server did not answer, so it is not clear whether the delivery was recorded. The address stays hidden until the server answers again. If the order is still on its way then, press Deliver again.',
  ORDER_EXISTS: 'Your earlier try had arrived after all. That order is in your list. Order again only if you want another one.',
  UNREACHABLE: 'The Trayce server did not answer. Try again in a moment. On your own computer, start it with npm start.',
  TEST_PAYMENTS_OFF: 'This server takes no test payments, so the order stays unpaid.',
  FORBIDDEN: 'The backend refused: this account may not do that.',
  OFFER_EXPIRED: 'That offer expired. Dispatch is offering the order again.',
  OFFER_CONFLICT: 'The backend refused: the offer is no longer active, or you are offline.',
  PAYMENT_REQUIRED: 'The backend refused: the order is not paid yet.',
  INVALID_TRANSITION: 'The backend refused: the order has already moved on.',
  STATE_CONFLICT: 'The backend refused: the order changed a moment earlier.',
  PRICE_CHANGED: 'A price on this menu has just changed. Check the new total, then order again.',
  ITEM_UNAVAILABLE: 'A dish you chose has just left the menu. Check your order, then order again.',
  ITEM_EXISTS: 'That dish is already on your menu. Change its price there.',
  MENU_FULL: 'Your menu is full. It can have 100 dishes.',
  SEARCH_ACTIVE: 'The search for a rider is already running.',
  NOT_WAITING: 'This order is no longer waiting for a rider.',
  RETRY_LIMIT: 'This search was already repeated three times. You can still cancel the order.',
};
const codeOf = (error: unknown): string => (error instanceof GatewayError ? error.code : '');
/** After these the change may or may not have happened. An answer that makes no sense has no code. */
const unclear = (error: unknown): boolean => ['', 'UNREACHABLE', 'INTERNAL', 'WRITE_FAILED', 'WRITE_INTERRUPTED'].includes(codeOf(error));
/** The server gives these answers only after it has looked for the order, so there is none. */
const NO_ORDER = ['PRICE_CHANGED', 'ITEM_UNAVAILABLE', 'INVALID_INPUT'];
/** The server refuses with these before it looks at the order, so nothing has changed. */
const UNTOUCHED = ['RATE_LIMITED', 'BUSY'];
const explain = (error: unknown): string =>
  MESSAGES[codeOf(error)] ?? 'That did not go through. Check the current state and try again.';

const notPickedUp = ({ status }: OrderSnapshot): boolean => status === 'READY';
/** Whose menu this person needs: the restaurant's own, or the one a customer can order from. */
const firstShop = ({ role, id, testPayments, restaurants }: Account): string | null =>
  role === 'restaurant' ? id : role === 'customer' && testPayments ? (restaurants[0]?.id ?? null) : null;

/**
 * The logged-in account. The server decides who that is on every request. This object
 * holds what is on screen, and drops all of it when the session ends. Only `checkouts` stays.
 */
export class AccountStore {
  readonly live: LiveSession;
  private state: AccountState = { kind: 'checking' };
  private readonly listeners = new Set<() => void>();
  /** Replaced whenever the account changes, so a late answer cannot land in the next session. */
  private scope = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pinged = 0;
  private reads = 0;
  /**
   * Trying an unsettled order again repeats its request exactly, so the server answers with the order it already
   * has. Any other cart, restaurant or person gets its own key.
   */
  private readonly checkouts = new OpenCheckouts();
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
      await this.givingUp(this.client.logOut(signal), notPickedUp);
      if (!signal.aborted) this.reset({ kind: 'logged-out', busy: false, problem: null });
    });
  }

  /** Resolves to true once the order exists, so the page can empty the cart. */
  async place(restaurantId: string, lines: CartLine[], total: number): Promise<boolean> {
    let placed = false;
    await this.run('place', async (signal) => {
      const { id } = this.loggedIn().account;
      const cart = canonical(lines);
      const attempt = this.checkouts.find(id, restaurantId, cart)
        ?? { key: crypto.randomUUID(), shopId: restaurantId, lines: cart, total, startedMs: Date.now(), orderId: null };
      // Before the request leaves. After that a crash, a reload or a lost answer may come at any moment.
      const saved = this.checkouts.keep(id, attempt);
      const order = await this.client.place(restaurantId, cart, attempt.total, attempt.key, signal).catch((error: unknown) => {
        const code = codeOf(error);
        if (NO_ORDER.includes(code) || code === 'KEY_CONFLICT') this.checkouts.settle(id, attempt.key);
        // An older version of this page sent the same key with other details. So its order exists.
        if (code === 'KEY_CONFLICT') throw new GatewayError('ORDER_EXISTS', '');
        throw unclear(error) ? new GatewayError(saved ? 'ORDER_UNKNOWN' : 'ORDER_UNKNOWN_UNSAVED', '') : error;
      });
      // An earlier try had arrived, and has moved on or costs something else than the button said. Say so and stop.
      if (order.status !== 'PLACED' || order.paid || order.total !== total) {
        this.checkouts.settle(id, attempt.key);
        throw new GatewayError('ORDER_EXISTS', '');
      }
      placed = true;
      this.checkouts.keep(id, { ...attempt, orderId: order.id });
      await this.client.pay(order.id, signal).catch((error: unknown) => {
        throw unclear(error) ? new GatewayError('PAYMENT_UNKNOWN', '') : error;
      });
      this.checkouts.settle(id, attempt.key);
    });
    return placed;
  }
  choose(shopId: string): void {
    this.update({ shopId, menu: null });
    void this.read();
  }
  /** Resolves to true once the dish is on the menu. */
  async addDish(name: string, price: number): Promise<boolean> {
    let added = false;
    await this.run('menu', async (signal) => {
      await this.client.addDish(this.loggedIn().account.id, name, price, signal);
      added = true;
    });
    return added;
  }
  changeDish(dishId: string, changes: Partial<Pick<Dish, 'price' | 'available'>>): Promise<void> {
    return this.run(dishId, (signal) => this.client.changeDish(this.loggedIn().account.id, dishId, changes, signal));
  }
  /** For an order whose payment did not go through the first time. */
  pay(orderId: string): Promise<void> {
    return this.run(orderId, async (signal) => {
      const { id } = this.loggedIn().account;
      await this.client.pay(orderId, signal);
      this.checkouts.settle(id, orderId);
    });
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
    return this.run(orderId, async (signal) => {
      const sent = this.client.setStatus(orderId, status, signal);
      if (!isTerminal(status)) return sent;
      await this.givingUp(sent, ({ id }) => id === orderId).catch((error: unknown) => {
        throw status === 'DELIVERED' && unclear(error) ? new GatewayError('DELIVERY_UNKNOWN', '') : error;
      });
    });
  }
  searchAgain(orderId: string): Promise<void> {
    return this.run(orderId, (signal) => this.client.searchAgain(orderId, signal));
  }
  accept(offer: RiderOffer): Promise<void> {
    return this.run(offer.id, (signal) => this.client.accept(this.loggedIn().account.id, offer.id, signal));
  }
  /** The page shows the choice at once. If the server does not confirm it, the switch goes back. */
  goOnline(online: boolean): Promise<void> {
    return this.run(online ? 'go-online' : 'go-offline', async (signal) => {
      const { id, location } = this.loggedIn().account;
      const sent = this.client.setAvailable(id, online, signal);
      await (online ? sent : this.givingUp(sent, notPickedUp));
      if (online && location) await this.client.sendLocation(id, location, signal);
      this.pinged = Date.now();
      this.update({ online, offers: [] });
    });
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
    this.set(state);
    return this.scope.signal;
  }
  private open(account: Account): void {
    this.set({
      kind: 'logged-in', account, orders: null, offers: [], shopId: firstShop(account), menu: null,
      online: account.online, reachable: true, pending: null, problem: null,
    });
    void this.read();
  }
  /** True when the session is over, in which case the screen already says so. */
  private ended(error: unknown): boolean {
    if (codeOf(error) !== 'UNAUTHORIZED') return false;
    this.reset({ kind: 'logged-out', busy: false, problem: 'Your login has ended. Log in again.' });
    return true;
  }

  /** Only the newest read counts. An older one may still say what was true before the last change. */
  private async read(): Promise<void> {
    clearTimeout(this.timer);
    const { signal } = this.scope;
    const turn = ++this.reads;
    if (this.state.kind !== 'logged-in') return;
    const { account, online, orders: known, shopId } = this.state;
    // Food that is on its way keeps moving on the customer's map, also after the rider went offline.
    const moving = online || known?.some(({ order }) => account.role === 'rider' && order.status === 'PICKED_UP');
    try {
      if (moving && account.location && Date.now() - this.pinged >= PING_MS) {
        await this.client.sendLocation(account.id, account.location, signal);
        this.pinged = Date.now();
      }
      const [orders, work, menu, current] = await Promise.all([
        this.client.orders(signal),
        account.role === 'rider' ? this.client.work(account.id, signal) : { online: false, offers: [] },
        shopId === null ? null : this.client.menu(shopId, signal),
        // Until the admin adds the first restaurant, a customer is waiting for one to appear.
        account.role === 'customer' && !account.restaurants.length ? this.client.me(signal) : account,
      ]);
      if (signal.aborted || turn !== this.reads) return;
      this.update({ orders, ...work, account: current, reachable: true, menu, shopId: shopId ?? firstShop(current) });
    } catch (error) {
      if (signal.aborted || this.ended(error) || turn !== this.reads) return;
      this.update({ reachable: false });
      // These may be cancelled or with another rider by now. Food on the bike still has to get there.
      this.hideDestinations(notPickedUp);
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

  /**
   * For a change after which these orders are no longer the rider's. Without a clear answer it may have happened,
   * so the destinations go as well. The status stays, because only the server can say that it changed.
   */
  private async givingUp(change: Promise<void>, which: (order: OrderSnapshot) => boolean): Promise<void> {
    await change.catch((error: unknown) => {
      if (!UNTOUCHED.includes(codeOf(error))) this.hideDestinations(which);
      throw error;
    });
    this.hideDestinations(which);
  }
  /**
   * The server tells a rider the exact destination only while they have the order. This page keeps it no longer.
   * A list that is still on its way was asked for before this, so it does not count any more.
   */
  private hideDestinations(which: (order: OrderSnapshot) => boolean): void {
    if (this.state.kind !== 'logged-in' || this.state.account.role !== 'rider' || !this.state.orders) return;
    this.reads++;
    this.update({
      orders: this.state.orders.map((item) => (which(item.order) ? { ...item, order: { ...item.order, delivery_location: null } } : item)),
    });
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
