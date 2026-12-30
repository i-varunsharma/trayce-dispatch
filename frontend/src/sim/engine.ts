import {
  interpolate,
  meters,
  STRAIGHT_LINE_SPEED,
  travelSeconds,
  type LatLng,
} from '../domain/geo';
import {
  OFFER_LIFETIME_MS,
  OFFLINE_AFTER_MS,
  PING_INTERVAL_MS,
  RETRY_MS,
  type EventType,
  type Offer,
  type OfferState,
  type OrderEvent,
  type OrderItem,
  type OrderStatus,
} from '../domain/order';
import {
  offset,
  RESTAURANTS,
  RIDER_CAPACITY,
  RIDER_COUNT,
  seededRandom,
  type Restaurant,
} from './world';

// A browser-local model of the backend's order state machine and dispatcher.
// No network, no wall clock and no Math.random, so one seed always gives one run.
//
// Rules copied from the backend (backend/api/dispatch.js and backend/api/orders.js):
//   nearest eligible rider, riders already offered this order go last,
//   one open offer per order, 30 s offers, offers hold a capacity slot,
//   60 s of GPS silence means offline, 1.5 s retry, surge radius under pressure.
// Left out: pairing nearby drops, idempotency keys and signature checks.

export const STEP_MS = 500;
export const SIM_START_MS = Date.UTC(2026, 0, 1, 12, 30); // 18:00 in Gurugram
export const WARMUP_MS = 30 * 60_000;
export const NORMAL_RADIUS_M = 5_000;
export const SURGE_RADIUS_M = 8_000;
export const EVENT_LIMIT = 300;
export const CLOSED_ORDER_LIMIT = 60;
export const SAMPLE_LIMIT = 120;
const SAMPLE_EVERY_MS = 15_000;
const LATENCY_WINDOW = 50;
const DISPATCH_BATCH = 12;
export const BURST_SIZE = 20;
/** New arrivals and rushes stop here, so the backlog cannot grow without limit. */
export const OPEN_ORDER_LIMIT = 40;
const SILENCE_MS = 150_000;

export interface SimOrder {
  id: string;
  restaurantId: string;
  customerId: string;
  items: OrderItem[];
  total: number;
  location: LatLng;
  status: OrderStatus;
  paid: boolean;
  riderId: string | null;
  createdMs: number;
  updatedMs: number;
  readyMs: number | null;
  /** Mirrors orders.due_ms: when the dispatcher looks at this order next. */
  dueMs: number | null;
  pickupEstimateSeconds: number | null;
  offers: readonly Offer[];
  events: readonly OrderEvent[];
}

export interface SimRider {
  id: string;
  capacity: number;
  /** Last reported position. The rider's true position is private to the engine. */
  location: LatLng;
  seenMs: number;
  /** READY and PICKED_UP orders that occupy a slot. */
  orders: readonly string[];
  /** Orders whose pending offer reserves a slot. */
  held: readonly string[];
}

export interface Sample {
  at: number;
  waiting: number;
  freeSlots: number;
}

export interface Metrics {
  active: number;
  waiting: number;
  delivered: number;
  cancelled: number;
  ridersOnline: number;
  ridersFree: number;
  /** Assigned orders plus slots held by open offers, as the dispatcher counts them. */
  slotsUsed: number;
  slotsTotal: number;
  /** Median seconds from FOOD_READY to the first RIDER_ASSIGNED, in simulated time. */
  medianAssignSeconds: number | null;
  assignSampleSize: number;
}

export type ScenarioKind = 'timeout' | 'capacity' | 'offline';
export interface Scenario {
  kind: ScenarioKind;
  orderIds: readonly string[];
  startedMs: number;
}

export interface WorldState {
  now: number;
  orders: ReadonlyMap<string, SimOrder>;
  riders: ReadonlyMap<string, SimRider>;
  events: readonly OrderEvent[];
  samples: readonly Sample[];
  metrics: Metrics;
  scenario: Scenario | null;
}

/** What the simulated people will do. The dispatcher never reads this. */
interface Script {
  payAt: number;
  acceptDelay: number;
  prepTime: number;
  acceptAt: number;
  readyAt: number;
  cancelAt: number | null;
  /** Stays set until an offer really expires. One withdrawn early does not count. */
  ignoreNextOffer: boolean;
  silenceRider: boolean;
  /** Scenario orders skip the random "rider ignored it" chance. */
  scripted: boolean;
}

interface RiderBody {
  position: LatLng;
  target: { orderId: string; kind: 'pickup' | 'drop' } | null;
  waypoint: LatLng | null;
  dwellUntil: number | null;
  nextPingAt: number;
  silentUntil: number | null;
  /** Offer ID to the time the rider will tap accept, or null if they never will. */
  decisions: Map<string, number | null>;
}

const without = (list: readonly string[], id: string): string[] => list.filter((x) => x !== id);

export const isOnline = (rider: SimRider, now: number): boolean =>
  rider.seenMs > now - OFFLINE_AFTER_MS;
export const slotsInUse = (rider: SimRider): number => rider.orders.length + rider.held.length;

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

export class SimEngine {
  private now = SIM_START_MS;
  private readonly random: () => number;
  private readonly orders = new Map<string, SimOrder>();
  private readonly scripts = new Map<string, Script>();
  private readonly riders = new Map<string, SimRider>();
  private readonly bodies = new Map<string, RiderBody>();
  private readonly restaurants = new Map(RESTAURANTS.map((r) => [r.id, r]));
  /** Open orders only, so each step costs O(active) no matter how long it has run. */
  private readonly active = new Set<string>();
  private readonly closed: string[] = [];
  private events: OrderEvent[] = [];
  private samples: Sample[] = [];
  private readonly assignSeconds: number[] = [];
  private scenario: Scenario | null = null;
  private nextOrderAt: number;
  private nextSampleAt = SIM_START_MS;
  private orderSeq = 1000;
  private offerSeq = 0;
  private eventSeq = 0;
  private delivered = 0;
  private cancelled = 0;

  constructor(
    seed = 7,
    private readonly options: { arrivals: boolean } = { arrivals: true },
  ) {
    this.random = seededRandom(seed);
    this.nextOrderAt = this.now + 2_000;
    for (let i = 0; i < RIDER_COUNT; i++) {
      const id = `RDR-${String(i + 1).padStart(2, '0')}`;
      const home = this.pick(RESTAURANTS);
      const position = offset(home.location, 200 + this.random() * 1300, this.random() * 2 * Math.PI);
      this.riders.set(id, {
        id,
        capacity: RIDER_CAPACITY,
        location: position,
        seenMs: this.now,
        orders: [],
        held: [],
      });
      this.bodies.set(id, {
        position,
        target: null,
        waypoint: null,
        dwellUntil: null,
        // Staggered so fourteen pings do not land in the same step.
        nextPingAt: this.now + ((i * STEP_MS) % PING_INTERVAL_MS) + STEP_MS,
        silentUntil: null,
        decisions: new Map(),
      });
    }
  }

  advance(durationMs: number): void {
    for (let elapsed = 0; elapsed + STEP_MS <= durationMs; elapsed += STEP_MS) this.step();
  }

  private step(): void {
    this.now += STEP_MS;
    if (this.options.arrivals && this.now >= this.nextOrderAt) {
      if (this.active.size < OPEN_ORDER_LIMIT) this.placeOrder(this.pick(RESTAURANTS));
      this.nextOrderAt = this.now + 25_000 + this.random() * 55_000;
    }
    for (const id of [...this.active]) this.advanceOrder(id);
    for (const id of this.riders.keys()) {
      this.moveRider(id);
      this.reportLocation(id);
      this.answerOffers(id);
    }
    this.recoverOffline();
    this.dispatch();
    if (this.now >= this.nextSampleAt) this.sample();
  }

  // ---- Customers and restaurants ----

  placeOrder(restaurant: Restaurant, script: Partial<Script> = {}): string {
    const id = `ORD-${++this.orderSeq}`;
    const items: OrderItem[] = [];
    const lines = 1 + Math.floor(this.random() * 2);
    const first = Math.floor(this.random() * restaurant.menu.length);
    for (let i = 0; i < lines; i++) {
      const dish = restaurant.menu[(first + i) % restaurant.menu.length];
      if (dish) items.push({ ...dish, quantity: 1 + Math.floor(this.random() * 2) });
    }
    const location = offset(
      restaurant.location,
      500 + this.random() * 1300,
      this.random() * 2 * Math.PI,
    );
    const chance = this.random();
    this.scripts.set(id, {
      payAt: this.now + 2_000 + this.random() * 8_000,
      acceptDelay: 8_000 + this.random() * 40_000,
      prepTime: 90_000 + this.random() * 210_000,
      acceptAt: Infinity,
      readyAt: Infinity,
      cancelAt: chance < 0.05 ? this.now + 5_000 + this.random() * 90_000 : null,
      ignoreNextOffer: false,
      silenceRider: false,
      scripted: false,
      ...script,
    });
    this.orders.set(id, {
      id,
      restaurantId: restaurant.id,
      customerId: `CUS-${this.orderSeq}`,
      items,
      total: items.reduce((sum, item) => sum + (item.price ?? 0) * item.quantity, 0),
      location,
      status: 'PLACED',
      paid: false,
      riderId: null,
      createdMs: this.now,
      updatedMs: this.now,
      readyMs: null,
      dueMs: null,
      pickupEstimateSeconds: null,
      offers: [],
      events: [],
    });
    this.active.add(id);
    this.record(id, 'ORDER_PLACED');
    return id;
  }

  private advanceOrder(id: string): void {
    const order = this.order(id);
    const script = this.script(id);
    // A customer may cancel only while PLACED or ACCEPTED.
    if (
      script.cancelAt !== null &&
      this.now >= script.cancelAt &&
      (order.status === 'PLACED' || order.status === 'ACCEPTED')
    ) {
      this.patch(id, { status: 'CANCELLED', updatedMs: this.now });
      this.record(id, 'ORDER_CANCELLED');
      this.cancelled++;
      this.close(id);
    } else if (order.status === 'PLACED' && !order.paid && this.now >= script.payAt) {
      this.patch(id, { paid: true, updatedMs: this.now });
      this.record(id, 'PAYMENT_CONFIRMED');
      script.acceptAt = this.now + script.acceptDelay;
    } else if (order.status === 'PLACED' && order.paid && this.now >= script.acceptAt) {
      this.patch(id, { status: 'ACCEPTED', updatedMs: this.now });
      this.record(id, 'RESTAURANT_ACCEPTED');
      script.readyAt = this.now + script.prepTime;
    } else if (order.status === 'ACCEPTED' && this.now >= script.readyAt) {
      // READY and the dispatch deadline are one write, as in changeStatus().
      this.patch(id, { status: 'READY', readyMs: this.now, dueMs: this.now, updatedMs: this.now });
      this.record(id, 'FOOD_READY');
    }
  }

  // ---- Riders ----

  private moveRider(id: string): void {
    const rider = this.rider(id);
    const body = this.body(id);
    if (body.silentUntil !== null) return;
    if (body.target) {
      const order = this.orders.get(body.target.orderId);
      const wanted: OrderStatus = body.target.kind === 'pickup' ? 'READY' : 'PICKED_UP';
      if (order?.riderId !== id || order.status !== wanted) {
        body.target = null;
        body.dwellUntil = null;
      }
    }
    if (!body.target && rider.orders.length) {
      let nearest = Infinity;
      for (const orderId of rider.orders) {
        const order = this.order(orderId);
        const kind = order.status === 'READY' ? 'pickup' : 'drop';
        const distance = meters(body.position, this.stopLocation(order, kind));
        if (distance < nearest) {
          nearest = distance;
          body.target = { orderId, kind };
        }
      }
      body.waypoint = null;
    }
    if (body.target) {
      const target = body.target;
      const order = this.order(target.orderId);
      if (!this.travel(body, this.stopLocation(order, target.kind))) return;
      body.dwellUntil ??=
        this.now +
        (target.kind === 'pickup' ? 20_000 + this.random() * 30_000 : 15_000 + this.random() * 20_000);
      if (this.now < body.dwellUntil) return;
      body.dwellUntil = null;
      body.target = null;
      if (target.kind === 'pickup') this.pickUp(id, order.restaurantId);
      else this.deliver(id, order.id);
      return;
    }
    // Idle riders drift between restaurants to be close to the next pickup.
    body.waypoint ??= offset(
      this.pick(RESTAURANTS).location,
      150 + this.random() * 900,
      this.random() * 2 * Math.PI,
    );
    if (this.travel(body, body.waypoint)) body.waypoint = null;
  }

  private travel(body: RiderBody, destination: LatLng): boolean {
    const remaining = meters(body.position, destination);
    const stride = (STRAIGHT_LINE_SPEED * STEP_MS) / 1000;
    body.position =
      remaining <= stride ? destination : interpolate(body.position, destination, stride / remaining);
    return remaining <= stride;
  }

  private reportLocation(id: string): void {
    const body = this.body(id);
    if (body.silentUntil !== null) {
      if (this.now < body.silentUntil) return;
      body.silentUntil = null;
      body.nextPingAt = this.now;
    }
    if (this.now < body.nextPingAt) return;
    body.nextPingAt = this.now + PING_INTERVAL_MS;
    this.patchRider(id, { location: body.position, seenMs: this.now });
  }

  private answerOffers(id: string): void {
    const body = this.body(id);
    if (body.silentUntil !== null) return;
    for (const [offerId, at] of body.decisions) {
      if (at !== null && this.now >= at) this.accept(id, offerId);
    }
  }

  /** Returns false where the backend would answer 409. */
  accept(riderId: string, offerId: string): boolean {
    const rider = this.rider(riderId);
    const orderId = rider.held.find((held) =>
      this.order(held).offers.some((offer) => offer.id === offerId),
    );
    const order = orderId ? this.orders.get(orderId) : undefined;
    const offer = order?.offers.find((candidate) => candidate.id === offerId);
    this.body(riderId).decisions.delete(offerId);
    if (
      !order ||
      offer?.state !== 'PENDING' ||
      offer.expiresMs <= this.now ||
      order.status !== 'READY' ||
      order.riderId !== null ||
      !isOnline(rider, this.now) ||
      rider.orders.length >= rider.capacity
    )
      return false;
    const firstAssignment = !order.events.some((event) => event.type === 'RIDER_ASSIGNED');
    this.setOffer(order.id, offerId, 'ACCEPTED');
    this.patch(order.id, { riderId, dueMs: null, updatedMs: this.now });
    this.patchRider(riderId, { orders: [...rider.orders, order.id] });
    this.record(order.id, 'RIDER_ASSIGNED', riderId, offerId);
    if (firstAssignment && order.readyMs !== null) {
      this.assignSeconds.push((this.now - order.readyMs) / 1000);
      if (this.assignSeconds.length > LATENCY_WINDOW) this.assignSeconds.shift();
    }
    const script = this.script(order.id);
    if (script.silenceRider) {
      script.silenceRider = false;
      this.body(riderId).silentUntil = this.now + SILENCE_MS;
    }
    return true;
  }

  private pickUp(riderId: string, restaurantId: string): void {
    for (const orderId of this.rider(riderId).orders) {
      const order = this.order(orderId);
      if (order.status !== 'READY' || order.restaurantId !== restaurantId) continue;
      this.patch(orderId, {
        status: 'PICKED_UP',
        updatedMs: this.now,
        pickupEstimateSeconds: travelSeconds(meters(this.rider(riderId).location, order.location)),
      });
      this.record(orderId, 'ORDER_PICKED_UP', riderId, this.acceptedOffer(order));
    }
  }

  private deliver(riderId: string, orderId: string): void {
    const order = this.order(orderId);
    this.patch(orderId, { status: 'DELIVERED', updatedMs: this.now });
    this.patchRider(riderId, { orders: without(this.rider(riderId).orders, orderId) });
    this.record(orderId, 'ORDER_DELIVERED', riderId, this.acceptedOffer(order));
    this.delivered++;
    this.close(orderId);
  }

  // ---- Dispatcher ----

  /** A rider silent for 60 s loses pending offers and any order not yet picked up. */
  private recoverOffline(): void {
    for (const rider of this.riders.values()) {
      if (isOnline(rider, this.now)) continue;
      for (const orderId of rider.held) {
        const offer = this.pendingOffer(this.order(orderId));
        if (!offer) continue;
        this.setOffer(orderId, offer.id, 'CANCELLED');
        this.patch(orderId, { dueMs: this.now, updatedMs: this.now });
        this.record(orderId, 'OFFER_CANCELLED', rider.id, offer.id);
      }
      for (const orderId of rider.orders) {
        const order = this.order(orderId);
        if (order.status !== 'READY') continue; // Picked-up food stays with its rider.
        const offerId = this.acceptedOffer(order);
        if (offerId) this.setOffer(orderId, offerId, 'CANCELLED');
        this.patch(orderId, { riderId: null, dueMs: this.now, updatedMs: this.now });
        this.patchRider(rider.id, { orders: without(this.rider(rider.id).orders, orderId) });
        this.record(orderId, 'RIDER_ASSIGNMENT_REVOKED', rider.id, offerId);
      }
    }
  }

  private dispatch(): void {
    const due: SimOrder[] = [];
    const waitingByShop = new Map<string, number>();
    for (const id of this.active) {
      const order = this.order(id);
      if (order.dueMs === null) continue;
      if (order.dueMs <= this.now) due.push(order);
      const offer = this.pendingOffer(order);
      if (!offer || offer.expiresMs <= this.now)
        waitingByShop.set(order.restaurantId, (waitingByShop.get(order.restaurantId) ?? 0) + 1);
    }
    due.sort((a, b) => (a.dueMs ?? 0) - (b.dueMs ?? 0) || (a.id < b.id ? -1 : 1));
    const batch = due.slice(0, DISPATCH_BATCH);
    // Decided once per shop, before this batch takes any slots, as in surgeShops().
    const surging = new Set<string>();
    for (const shopId of new Set(batch.map((order) => order.restaurantId))) {
      if (this.isSurging(shopId, waitingByShop.get(shopId) ?? 0)) surging.add(shopId);
    }
    for (const { id } of batch) {
      const expired = this.pendingOffer(this.order(id));
      if (expired) {
        this.setOffer(id, expired.id, 'EXPIRED');
        this.record(id, 'OFFER_EXPIRED', expired.riderId, expired.id);
        this.script(id).ignoreNextOffer = false;
      }
      const order = this.order(id);
      const radius = surging.has(order.restaurantId) ? SURGE_RADIUS_M : NORMAL_RADIUS_M;
      const rider = this.chooseRider(order, radius);
      if (!rider) {
        this.patch(id, { dueMs: this.now + RETRY_MS });
        continue;
      }
      const offer: Offer = {
        id: `OFR-${++this.offerSeq}`,
        riderId: rider.id,
        state: 'PENDING',
        createdMs: this.now,
        expiresMs: this.now + OFFER_LIFETIME_MS,
        radiusM: radius,
      };
      this.patch(id, { offers: [...order.offers, offer], dueMs: offer.expiresMs });
      this.patchRider(rider.id, { held: [...rider.held, id] });
      this.record(id, 'OFFER_CREATED', rider.id, offer.id);
      this.planDecision(id, rider.id, offer.id);
    }
  }

  /** At least three orders waiting, and more of them than free slots within the normal radius. */
  private isSurging(shopId: string, waiting: number): boolean {
    if (waiting < 3) return false;
    const shop = this.restaurant(shopId).location;
    let slots = 0;
    for (const rider of this.riders.values()) {
      if (!isOnline(rider, this.now) || meters(rider.location, shop) > NORMAL_RADIUS_M) continue;
      const held = rider.held.filter((id) => (this.pendingOffer(this.order(id))?.expiresMs ?? 0) > this.now);
      slots += Math.max(0, rider.capacity - rider.orders.length - held.length);
    }
    return waiting > slots;
  }

  private chooseRider(order: SimOrder, radius: number): SimRider | null {
    const shop = this.restaurant(order.restaurantId).location;
    const lastOffered = new Map<string, number>();
    for (const offer of order.offers) lastOffered.set(offer.riderId, offer.createdMs);
    let best: { rider: SimRider; offered: number; distance: number } | null = null;
    for (const rider of this.riders.values()) {
      if (!isOnline(rider, this.now) || slotsInUse(rider) >= rider.capacity) continue;
      const distance = meters(rider.location, shop);
      if (distance > radius) continue;
      const offered = lastOffered.get(rider.id) ?? 0;
      // Riders iterate in ID order, so strict comparison leaves ties to the lower ID.
      if (
        !best ||
        offered < best.offered ||
        (offered === best.offered && distance < best.distance)
      )
        best = { rider, offered, distance };
    }
    return best?.rider ?? null;
  }

  private planDecision(orderId: string, riderId: string, offerId: string): void {
    const script = this.script(orderId);
    const ignores = script.ignoreNextOffer || (!script.scripted && this.random() < 0.05);
    this.body(riderId).decisions.set(
      offerId,
      ignores ? null : this.now + 2_000 + this.random() * 7_000,
    );
  }

  // ---- Guided scenarios ----

  /** Returns null when a rush would push the backlog past its limit. */
  trigger(kind: ScenarioKind): Scenario | null {
    const added = kind === 'capacity' ? BURST_SIZE : 1;
    if (this.active.size + added > OPEN_ORDER_LIMIT + BURST_SIZE) return null;
    const shop = this.busiestSupply();
    const soon = { payAt: this.now + 1_000, acceptDelay: 1_500, prepTime: 3_000, cancelAt: null, scripted: true };
    const orderIds: string[] = [];
    if (kind === 'capacity') {
      for (let i = 0; i < BURST_SIZE; i++) orderIds.push(this.placeOrder(shop, soon));
    } else {
      orderIds.push(
        this.placeOrder(shop, {
          ...soon,
          ignoreNextOffer: kind === 'timeout',
          silenceRider: kind === 'offline',
        }),
      );
    }
    this.scenario = { kind, orderIds, startedMs: this.now };
    return this.scenario;
  }

  /** The restaurant with most free riders nearby, so a scenario has someone to offer to. */
  private busiestSupply(): Restaurant {
    let best = RESTAURANTS[0] as Restaurant;
    let most = -1;
    for (const shop of RESTAURANTS) {
      let free = 0;
      for (const rider of this.riders.values()) {
        if (
          isOnline(rider, this.now) &&
          slotsInUse(rider) < rider.capacity &&
          meters(rider.location, shop.location) <= NORMAL_RADIUS_M
        )
          free++;
      }
      if (free > most) {
        most = free;
        best = shop;
      }
    }
    return best;
  }

  // ---- Reads ----

  snapshot(): WorldState {
    return {
      now: this.now,
      // Records are replaced, never mutated, so a shallow copy is a safe snapshot
      // and unchanged rows keep their identity for React.memo.
      orders: new Map(this.orders),
      riders: new Map(this.riders),
      events: this.events,
      samples: this.samples,
      metrics: this.metrics(),
      scenario: this.scenario,
    };
  }

  private metrics(): Metrics {
    let waiting = 0;
    let ridersOnline = 0;
    let ridersFree = 0;
    let slotsUsed = 0;
    let slotsTotal = 0;
    for (const id of this.active) {
      const order = this.order(id);
      if (order.status === 'READY' && order.riderId === null) waiting++;
    }
    for (const rider of this.riders.values()) {
      if (!isOnline(rider, this.now)) continue;
      ridersOnline++;
      slotsTotal += rider.capacity;
      slotsUsed += slotsInUse(rider);
      if (slotsInUse(rider) < rider.capacity) ridersFree++;
    }
    return {
      active: this.active.size,
      waiting,
      delivered: this.delivered,
      cancelled: this.cancelled,
      ridersOnline,
      ridersFree,
      slotsUsed,
      slotsTotal,
      medianAssignSeconds: median(this.assignSeconds),
      assignSampleSize: this.assignSeconds.length,
    };
  }

  private sample(): void {
    this.nextSampleAt = this.now + SAMPLE_EVERY_MS;
    const { waiting, slotsTotal, slotsUsed } = this.metrics();
    const point = { at: this.now, waiting, freeSlots: slotsTotal - slotsUsed };
    this.samples = [...this.samples, point].slice(-SAMPLE_LIMIT);
  }

  // ---- Small helpers ----

  private pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length)] as T;
  }
  private get<T>(map: Map<string, T>, id: string): T {
    const value = map.get(id);
    if (value === undefined) throw new Error(`Unknown simulation ID ${id}`);
    return value;
  }
  private order(id: string): SimOrder {
    return this.get(this.orders, id);
  }
  private script(id: string): Script {
    return this.get(this.scripts, id);
  }
  private rider(id: string): SimRider {
    return this.get(this.riders, id);
  }
  private body(id: string): RiderBody {
    return this.get(this.bodies, id);
  }
  private restaurant(id: string): Restaurant {
    return this.get(this.restaurants, id);
  }
  private stopLocation(order: SimOrder, kind: 'pickup' | 'drop'): LatLng {
    return kind === 'pickup' ? this.restaurant(order.restaurantId).location : order.location;
  }
  private pendingOffer(order: SimOrder): Offer | undefined {
    return order.offers.find((offer) => offer.state === 'PENDING');
  }
  private acceptedOffer(order: SimOrder): string | null {
    return order.offers.find((offer) => offer.state === 'ACCEPTED')?.id ?? null;
  }

  private patch(id: string, changes: Partial<SimOrder>): void {
    this.orders.set(id, { ...this.order(id), ...changes });
  }
  private patchRider(id: string, changes: Partial<SimRider>): void {
    this.riders.set(id, { ...this.rider(id), ...changes });
  }

  /** Moving an offer out of PENDING always frees the slot it was holding. */
  private setOffer(orderId: string, offerId: string, state: OfferState): void {
    const order = this.order(orderId);
    const offer = order.offers.find((candidate) => candidate.id === offerId);
    if (!offer) return;
    if (offer.state === 'PENDING') {
      this.patchRider(offer.riderId, { held: without(this.rider(offer.riderId).held, orderId) });
      this.body(offer.riderId).decisions.delete(offerId);
    }
    this.patch(orderId, {
      offers: order.offers.map((o) => (o.id === offerId ? { ...o, state } : o)),
    });
  }

  private record(
    orderId: string,
    type: EventType,
    riderId: string | null = null,
    offerId: string | null = null,
  ): void {
    const event: OrderEvent = { id: ++this.eventSeq, orderId, type, at: this.now, riderId, offerId };
    this.patch(orderId, { events: [...this.order(orderId).events, event] });
    this.events = [...this.events, event].slice(-EVENT_LIMIT);
  }

  /** Closed orders stay visible for a while, then leave memory entirely. */
  private close(id: string): void {
    this.active.delete(id);
    this.closed.push(id);
    if (this.closed.length > CLOSED_ORDER_LIMIT) {
      const oldest = this.closed.shift();
      if (oldest) {
        this.orders.delete(oldest);
        this.scripts.delete(oldest);
      }
    }
  }
}
