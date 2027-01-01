import { ArrowLeft, Check, LogOut, RefreshCw } from 'lucide-react';
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { areaName } from '../account/areas';
import type { Account, AccountOrder, AccountRole, RiderOffer } from '../account/client';
import type { AccountState, AccountStore } from '../account/store';
import { formatAgo, formatDistance, formatMoney, shortId } from '../domain/format';
import { delayLabel, statusLabel } from '../domain/labels';
import { isTerminal, OFFER_LIFETIME_MS, type OrderSnapshot, type OrderStatus } from '../domain/order';
import { liveOrderDetail } from '../live/session';
import { liveMapModel } from '../map/model';
import { useClock, useFocusOnMount } from '../state/hooks';
import { AddStaff, EntryForms } from './AccountForms';
import type { Connection } from './Header';
import { liveConnection } from './LiveView';
import { MenuEditor, PlaceOrder } from './Menu';
import { OrderTracker } from './OrderTracker';
import { Empty, Notice, Status, StepButton } from './ui';

export const ACCOUNT_ROLE_NAMES: Record<AccountRole, string> = {
  customer: 'Customer',
  restaurant: 'Restaurant',
  rider: 'Rider',
  admin: 'Admin',
};

export function accountConnection(state: AccountState | null): Connection {
  if (state?.kind === 'checking') return { text: 'Checking your login', tone: 'busy' };
  if (state?.kind !== 'logged-in') return { text: 'Logged out', tone: 'off' };
  return state.reachable ? { text: 'Logged in', tone: 'good' } : { text: 'Reconnecting', tone: 'busy' };
}

type Step = OrderStatus | 'PAID' | 'SEARCH';

/** What this role may do next with one order. The backend checks it again. */
function nextStep(role: AccountRole, order: OrderSnapshot): { status: Step; label: string } | null {
  if ((role === 'restaurant' || role === 'admin') && order.search_ended && order.search_retries_left > 0)
    return { status: 'SEARCH', label: `Search again (${order.search_retries_left} left)` };
  if (role === 'customer' && order.status === 'PLACED' && !order.paid) return { status: 'PAID', label: `Pay ${formatMoney(order.total)}` };
  if (role === 'restaurant' && order.status === 'PLACED' && order.paid) return { status: 'ACCEPTED', label: 'Accept order' };
  if (role === 'restaurant' && order.status === 'ACCEPTED') return { status: 'READY', label: 'Mark food ready' };
  if (role === 'rider' && order.status === 'READY') return { status: 'PICKED_UP', label: 'Pick up' };
  if (role === 'rider' && order.status === 'PICKED_UP') return { status: 'DELIVERED', label: 'Deliver' };
  return null;
}

/** The backend's rule: a customer until the food is ready, the restaurant or an admin until pickup. */
function canCancel(role: AccountRole, { status }: OrderSnapshot): boolean {
  if (status === 'PLACED' || status === 'ACCEPTED') return role !== 'rider';
  return status === 'READY' && (role === 'restaurant' || role === 'admin');
}
/** Cancelling cannot be undone, so it takes two separate clicks. */
function CancelOrder(props: { id: string; busy: boolean; onCancel: () => void }) {
  const [asking, setAsking] = useState(false);
  const order = <span className="sr-only"> {shortId(props.id)}</span>;
  return (
    <>
      {/* One button asks and goes back, so it keeps the keyboard focus. */}
      <button
        type="button"
        className={`btn ${asking ? '' : 'btn-quiet'}`}
        onClick={(event) => {
          if (event.detail < 2) setAsking(!asking);
        }}
      >
        {asking ? 'Keep order' : 'Cancel'}
        {order}
      </button>
      {asking && (
        <StepButton className="btn-danger" busy={props.busy} onStep={props.onCancel}>
          Cancel it{order}
        </StepButton>
      )}
    </>
  );
}

function Orders(props: {
  role: AccountRole;
  orders: AccountOrder[];
  busy: boolean;
  onStep: (id: string, status: Step) => void;
  onTrack: (id: string) => void;
}) {
  const { role, orders, busy } = props;
  const now = useClock();
  const tracks = role === 'customer' || role === 'admin';
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="px-4 py-3 font-semibold wide:px-5">
        {role === 'admin' ? 'All orders' : 'Your orders'}
      </h3>
      <div className="orders overflow-x-auto border-t border-line">
        {orders.length ? (
          <table aria-labelledby={id} data-static>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Status</th>
                {role === 'admin' && <th scope="col">Delay check</th>}
                <th scope="col">Items</th>
                {role === 'rider' && <th scope="col">Pick up at</th>}
                {role === 'rider' && <th scope="col">Deliver to</th>}
                <th scope="col" className="right">Total</th>
                <th scope="col" className="right">Updated</th>
                <th scope="col">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map(({ order, delay, shop }) => {
                const step = nextStep(role, order);
                return (
                  <tr key={order.id}>
                    <th scope="row" className="font-mono font-medium">{shortId(order.id)}</th>
                    <td>
                      <Status label={statusLabel(order.status, order.paid, order.rider_id !== null, order.search_ended)} />
                    </td>
                    {role === 'admin' && (
                      <td data-label="Delay check">{delay && !isTerminal(order.status) ? <Status label={delayLabel(delay)} /> : '–'}</td>
                    )}
                    <td data-label="Items">{order.items.map((item) => `${item.quantity} × ${item.name}`).join(', ') || '–'}</td>
                    {role === 'rider' && <td data-label="Pick up at">{shop.name}, {areaName(shop.location)}</td>}
                    {role === 'rider' && (
                      <td data-label="Deliver to">
                        {order.delivery_location ? (
                          <>
                            {areaName(order.delivery_location)}{' '}
                            <span className="num text-ink-2">({order.delivery_location.lat.toFixed(4)}, {order.delivery_location.lng.toFixed(4)})</span>
                          </>
                        ) : (
                          '–'
                        )}
                      </td>
                    )}
                    <td data-label="Total" className="num right">{formatMoney(order.total)}</td>
                    <td data-label="Updated" className="num right">{formatAgo(now - Date.parse(order.updated_at))}</td>
                    <td>
                      <div className="actions flex flex-wrap gap-2">
                        {step && (
                          <StepButton
                            busy={busy}
                            onStep={() => {
                              props.onStep(order.id, step.status);
                            }}
                          >
                            {step.label}
                            <span className="sr-only"> {shortId(order.id)}</span>
                          </StepButton>
                        )}
                        {tracks && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => {
                              props.onTrack(order.id);
                            }}
                          >
                            Track
                            <span className="sr-only"> {shortId(order.id)}</span>
                          </button>
                        )}
                        {canCancel(role, order) && (
                          <CancelOrder
                            id={order.id}
                            busy={busy}
                            onCancel={() => {
                              props.onStep(order.id, 'CANCELLED');
                            }}
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <Empty title="No orders yet">
            {role === 'rider' ? 'Orders you accept appear here.' : 'New orders appear here on their own.'}
          </Empty>
        )}
      </div>
    </section>
  );
}

function RiderWork(props: {
  account: Account;
  offers: RiderOffer[];
  online: boolean;
  /** Food is on the bike, so the position is still sent. */
  carrying: boolean;
  /** What the rider has just chosen, until the server confirms it. */
  choice: boolean | null;
  busy: boolean;
  onSwitch: (online: boolean) => void;
  onAccept: (offer: RiderOffer) => void;
}) {
  const now = useClock(500);
  const open = props.offers.filter((offer) => offer.expiresMs > now);
  return (
    <div className="space-y-3">
      <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          className="size-4"
          checked={props.choice ?? props.online}
          disabled={!props.account.location}
          onChange={(event) => {
            props.onSwitch(event.target.checked);
          }}
        />
        Go online
      </label>
      <p className="max-w-prose text-sm text-ink-2">
        {props.choice !== null
          ? 'Telling the server…'
          : props.online
            ? 'You are online while this page is open. New offers appear here and last 30 seconds. Going offline passes on any order you have not picked up yet.'
            : props.carrying
              ? 'You are offline, so you get no new offers. Your position is still shared until you deliver the food you have.'
              : 'You are offline. Go online to get offers. Your position is the area on your account, not live GPS.'}
      </p>
      {open.map((offer) => {
        const left = Math.min(OFFER_LIFETIME_MS, offer.expiresMs - now);
        return (
          <div key={offer.id} className="flex max-w-xl flex-wrap items-center gap-3 rounded-md border border-warn/35 bg-warn/8 px-3 py-2 text-sm">
            <p className="w-full">
              Offer for <span className="font-mono">{shortId(offer.orderId)}</span>. Pick up at{' '}
              <strong>{offer.shop.name}</strong>, {areaName(offer.shop.location)}, {formatDistance(offer.pickupMeters)} from you. Then
              about {formatDistance(offer.deliveryMeters)} to the {areaName(offer.deliveryArea)} area.
            </p>
            <progress className="offer-time min-w-24" aria-label="Time left to accept" max={OFFER_LIFETIME_MS} value={left} />
            <span className="num whitespace-nowrap">{Math.ceil(left / 1000)}s left</span>
            <StepButton
              busy={props.busy}
              onStep={() => {
                props.onAccept(offer);
              }}
            >
              <Check size={14} aria-hidden="true" />
              Accept
            </StepButton>
          </div>
        );
      })}
    </div>
  );
}

/** One order over the account's own stream. Mounted per order, so its tab and conversation end with it. */
function Following({ store, onClose }: { store: AccountStore; onClose: () => void }) {
  const live = useSyncExternalStore(store.live.subscribe, store.live.getState);
  const now = useClock();
  const detail = liveOrderDetail(live, now);
  const model = useMemo(() => {
    const order = liveOrderDetail(live, 0);
    return order && liveMapModel(order);
  }, [live]);
  const refused = live.stream?.kind === 'closed' && !live.order ? live.stream.message : null;
  return (
    <OrderTracker
      detail={detail}
      model={model}
      events={live.events}
      ask={(question, signal) => store.live.ask(question, signal)}
      pingMs={10_000}
      showShops={false}
      top={
        <div className="flex min-h-12 flex-wrap items-center gap-3 border-b border-line px-4 py-2 text-sm wide:px-5">
          <button type="button" className="btn" onClick={onClose}>
            <ArrowLeft size={14} aria-hidden="true" />
            All orders
          </button>
          <p>{liveConnection(live).text}</p>
        </div>
      }
      waiting={<Empty title={refused ? 'This order cannot be shown' : 'Waiting for the first update'}>{refused}</Empty>}
    />
  );
}

function Workspace({ store, state }: { store: AccountStore; state: Extract<AccountState, { kind: 'logged-in' }> }) {
  const { account, orders, pending, problem } = state;
  const [tracked, setTracked] = useState<string | null>(null);
  const title = useFocusOnMount();
  const busy = pending !== null;
  return (
    <main>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3 wide:px-5">
        <div className="mr-auto min-w-0">
          <h2 ref={title} tabIndex={-1} className="font-semibold outline-none">
            {account.name}, {ACCOUNT_ROLE_NAMES[account.role]}
          </h2>
          <p className="num text-sm break-words text-ink-2">
            {account.email}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          aria-disabled={busy}
          onClick={() => {
            void store.logOut();
          }}
        >
          <LogOut size={14} aria-hidden="true" />
          Log out
        </button>
      </div>
      {!state.reachable && (
        <p role="alert" className="border-b border-warn/35 bg-warn/8 px-4 py-2 text-sm wide:px-5">
          <RefreshCw size={14} className="mr-2 inline text-warn" aria-hidden="true" />
          The server is not answering. {orders ? 'Showing the last known orders and trying again.' : 'Trying again.'}
        </p>
      )}
      {problem && (
        <div className="border-b border-line px-4 py-2 wide:px-5">
          <Notice>{problem}</Notice>
        </div>
      )}
      {tracked ? (
        <Following
          key={tracked}
          store={store}
          onClose={() => {
            store.unfollow();
            setTracked(null);
          }}
        />
      ) : (
        <>
          {account.role === 'customer' && (
            <div className="border-b border-line bg-panel px-4 py-4 wide:px-5">
              <PlaceOrder store={store} account={account} shopId={state.shopId} menu={state.menu} busy={busy} />
            </div>
          )}
          {account.role === 'restaurant' && (
            <div className="border-b border-line bg-panel px-4 py-4 wide:px-5">
              <MenuEditor store={store} menu={state.menu} busy={busy} />
            </div>
          )}
          {account.role === 'admin' && (
            <div className="border-b border-line bg-panel px-4 py-4 wide:px-5">
              <AddStaff store={store} busy={busy} />
            </div>
          )}
          {account.role === 'rider' && (
            <div className="border-b border-line bg-panel px-4 py-4 wide:px-5">
              <RiderWork
                account={account}
                offers={state.offers}
                online={state.online}
                carrying={!!orders?.some(({ order }) => order.status === 'PICKED_UP')}
                choice={pending === 'go-online' ? true : pending === 'go-offline' ? false : null}
                busy={busy}
                onSwitch={(online) => void store.goOnline(online)}
                onAccept={(offer) => void store.accept(offer)}
              />
            </div>
          )}
          {orders ? (
            <Orders
              role={account.role}
              orders={orders}
              busy={busy}
              onStep={(id, step) =>
                void (step === 'PAID' ? store.pay(id) : step === 'SEARCH' ? store.searchAgain(id) : store.setStatus(id, step))
              }
              onTrack={(id) => {
                store.follow(id);
                setTracked(id);
              }}
            />
          ) : (
            state.reachable && <p className="px-5 py-10 text-center text-sm text-ink-2">Loading your orders…</p>
          )}
        </>
      )}
    </main>
  );
}

export function AccountView({ store }: { store: AccountStore | null }) {
  if (!store)
    return (
      <main className="py-16">
        <Empty title="Accounts are off here">This page is not connected to a Trayce backend on its own address.</Empty>
      </main>
    );
  return <Entrance store={store} />;
}

function Entrance({ store }: { store: AccountStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => {
    void store.enter();
    return () => {
      store.leave();
    };
  }, [store]);
  switch (state.kind) {
    case 'checking':
      return (
        <main className="px-5 py-20 text-center">
          <p role="status">Checking your login…</p>
        </main>
      );
    case 'logged-out':
      return <EntryForms store={store} busy={state.busy} problem={state.problem} />;
    case 'logged-in':
      return <Workspace key={state.account.id} store={store} state={state} />;
  }
}
