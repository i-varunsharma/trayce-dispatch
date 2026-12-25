import { describe, expect, it } from 'vitest';
import { NEXT_STATUS, OFFER_LIFETIME_MS, OFFLINE_AFTER_MS, type OrderStatus } from '../src/domain/order';
import {
  BURST_SIZE,
  CLOSED_ORDER_LIMIT,
  EVENT_LIMIT,
  median,
  OPEN_ORDER_LIMIT,
  SAMPLE_LIMIT,
  type ScenarioKind,
  SimEngine,
  type SimOrder,
  slotsInUse,
  STEP_MS,
  WARMUP_MS,
  type WorldState,
} from '../src/sim/engine';
import { scenarioProgress } from '../src/sim/scenarios';
import { etaSeconds } from '../src/sim/selectors';

const quiet = () => new SimEngine(7, { arrivals: false });
const MINUTE = 60_000;

function only(world: WorldState, id: string): SimOrder {
  const order = world.orders.get(id);
  if (!order) throw new Error(`missing ${id}`);
  return order;
}
/** Steps until the condition holds, so tests assert on exact simulated times. */
function until(engine: SimEngine, test: (world: WorldState) => boolean, limitMs = 40 * MINUTE): WorldState {
  for (let t = 0; t < limitMs; t += STEP_MS) {
    const world = engine.snapshot();
    if (test(world)) return world;
    engine.advance(STEP_MS);
  }
  throw new Error('condition never held');
}
function triggered(engine: SimEngine, kind: ScenarioKind): string {
  const id = engine.trigger(kind)?.orderIds[0];
  if (!id) throw new Error('scenario refused');
  return id;
}
const types = (order: SimOrder) => order.events.map((event) => event.type);
const statusOf: Partial<Record<string, OrderStatus>> = {
  ORDER_PLACED: 'PLACED',
  RESTAURANT_ACCEPTED: 'ACCEPTED',
  FOOD_READY: 'READY',
  ORDER_PICKED_UP: 'PICKED_UP',
  ORDER_DELIVERED: 'DELIVERED',
  ORDER_CANCELLED: 'CANCELLED',
};

describe('order lifecycle', () => {
  it('only makes transitions the backend allows, across a busy hour', () => {
    const engine = new SimEngine(3);
    const seen = new Map<string, SimOrder>();
    for (let i = 0; i < 60; i++) {
      engine.advance(MINUTE);
      if (i === 10) engine.trigger('capacity');
      if (i === 25) engine.trigger('offline');
      if (i === 40) engine.trigger('timeout');
      for (const [id, order] of engine.snapshot().orders) seen.set(id, order);
    }
    const final = new Set<OrderStatus>();
    for (const order of seen.values()) {
      const path = order.events.flatMap((event) => statusOf[event.type] ?? []);
      expect(path[0]).toBe('PLACED');
      for (let i = 1; i < path.length; i++) {
        const from = path[i - 1] as OrderStatus;
        const to = path[i] as OrderStatus;
        const allowed = to === 'CANCELLED' ? ['PLACED', 'ACCEPTED'].includes(from) : NEXT_STATUS[from] === to;
        expect(allowed, `${from} to ${to}`).toBe(true);
      }
      expect(path.at(-1)).toBe(order.status);
      if (!['PLACED', 'CANCELLED'].includes(order.status)) expect(types(order)).toContain('PAYMENT_CONFIRMED');
      final.add(order.status);
    }
    expect(seen.size).toBeGreaterThan(60);
    expect(final).toContain('DELIVERED');
    expect(final).toContain('CANCELLED');
  });

  it('replays identically for one seed, whatever the tick size', () => {
    const coarse = new SimEngine(11);
    const fine = new SimEngine(11);
    coarse.advance(20 * MINUTE);
    for (let i = 0; i < 240; i++) fine.advance(5_000);
    expect(fine.snapshot()).toEqual(coarse.snapshot());
    const other = new SimEngine(12);
    other.advance(20 * MINUTE);
    expect(other.snapshot().events).not.toEqual(coarse.snapshot().events);
  });

  it('keeps earlier snapshots unchanged', () => {
    const engine = new SimEngine(5);
    engine.advance(5 * MINUTE);
    const before = engine.snapshot();
    const copy = structuredClone(before);
    engine.advance(5 * MINUTE);
    expect(before).toEqual(copy);
  });

  it('bounds memory over four simulated hours', () => {
    const engine = new SimEngine(9);
    engine.advance(4 * 60 * MINUTE);
    const world = engine.snapshot();
    expect(world.metrics.delivered).toBeGreaterThan(200);
    expect(world.events).toHaveLength(EVENT_LIMIT);
    expect(world.samples).toHaveLength(SAMPLE_LIMIT);
    expect(world.orders.size).toBeLessThanOrEqual(CLOSED_ORDER_LIMIT + world.metrics.active);
    // Demand stays below what the fleet can deliver, so no backlog builds up.
    expect(world.metrics.active).toBeLessThan(30);
  });

  it('refuses to stack rushes without limit', () => {
    const engine = new SimEngine(7);
    for (let i = 0; i < 20; i++) engine.trigger('capacity');
    expect(engine.snapshot().metrics.active).toBeLessThanOrEqual(OPEN_ORDER_LIMIT + BURST_SIZE);
    expect(engine.trigger('capacity')).toBeNull();
  });
});

describe('rider capacity', () => {
  it('never exceeds two slots, or opens two offers for one order, during a rush', () => {
    const engine = new SimEngine(7);
    engine.advance(10 * MINUTE);
    engine.trigger('capacity');
    let sawFullRider = false;
    let sawWaiting = false;
    for (let t = 0; t < 15 * MINUTE; t += STEP_MS) {
      engine.advance(STEP_MS);
      const world = engine.snapshot();
      for (const rider of world.riders.values()) {
        expect(slotsInUse(rider)).toBeLessThanOrEqual(rider.capacity);
        sawFullRider ||= slotsInUse(rider) === rider.capacity;
      }
      sawWaiting ||= world.metrics.waiting > 0;
      for (const order of world.orders.values()) {
        const open = order.offers.filter((offer) => offer.state === 'PENDING');
        const won = order.offers.filter((offer) => offer.state === 'ACCEPTED');
        expect(open.length + won.length).toBeLessThanOrEqual(1);
        expect(won.length === 1).toBe(order.riderId !== null);
      }
    }
    expect(sawFullRider && sawWaiting).toBe(true);
  });

  it('keeps rider slot lists in step with the orders themselves', () => {
    const engine = new SimEngine(21);
    for (let i = 0; i < 30; i++) {
      engine.advance(MINUTE);
      const world = engine.snapshot();
      for (const rider of world.riders.values()) {
        const owned = [...world.orders.values()]
          .filter((o) => o.riderId === rider.id && (o.status === 'READY' || o.status === 'PICKED_UP'))
          .map((o) => o.id);
        expect([...rider.orders].sort()).toEqual(owned.sort());
      }
    }
  });

  it('assigns every order in the rush once slots free up', () => {
    const engine = quiet();
    engine.trigger('capacity');
    until(engine, (world) => scenarioProgress(world)?.finished === true);
    const done = until(engine, (world) => world.metrics.active === 0);
    expect(done.metrics.delivered).toBe(BURST_SIZE);
  });
});

describe('offer expiry and reassignment', () => {
  it('expires an ignored offer after exactly 30 s and offers a different rider', () => {
    const engine = quiet();
    const id = triggered(engine, 'timeout');
    const world = until(engine, (w) => only(w, id).riderId !== null);
    const { events, offers, riderId } = only(world, id);
    expect(offers.map((offer) => offer.state)).toEqual(['EXPIRED', 'ACCEPTED']);
    expect(offers[0]?.riderId).not.toBe(offers[1]?.riderId);
    expect(riderId).toBe(offers[1]?.riderId);
    const created = events.find((e) => e.type === 'OFFER_CREATED');
    const expired = events.find((e) => e.type === 'OFFER_EXPIRED');
    expect((expired?.at ?? 0) - (created?.at ?? 0)).toBe(OFFER_LIFETIME_MS);
    expect(scenarioProgress(world)?.finished).toBe(true);
  });

  it('rejects a late acceptance and a duplicate acceptance', () => {
    const engine = quiet();
    const id = triggered(engine, 'timeout');
    const offered = only(until(engine, (w) => only(w, id).offers.length === 1), id).offers[0];
    if (!offered) throw new Error('no offer');
    engine.advance(OFFER_LIFETIME_MS);
    expect(engine.accept(offered.riderId, offered.id)).toBe(false);
    const assigned = only(until(engine, (w) => only(w, id).riderId !== null), id);
    const winner = assigned.offers.at(-1);
    if (!winner) throw new Error('no winner');
    expect(engine.accept(winner.riderId, winner.id)).toBe(false);
    expect(only(engine.snapshot(), id).riderId).toBe(winner.riderId);
  });

  it('revokes an assignment after 60 s of silence and reassigns the order', () => {
    const engine = quiet();
    const id = triggered(engine, 'offline');
    const first = only(until(engine, (w) => only(w, id).riderId !== null), id).riderId;
    const revoked = until(engine, (w) => types(only(w, id)).includes('RIDER_ASSIGNMENT_REVOKED'));
    const silent = revoked.riders.get(first ?? '');
    expect(revoked.now - (silent?.seenMs ?? 0)).toBe(OFFLINE_AFTER_MS);
    expect(silent?.orders).toEqual([]);
    const again = only(until(engine, (w) => only(w, id).riderId !== null), id);
    expect(again.riderId).not.toBe(first);
    until(engine, (w) => only(w, id).status === 'DELIVERED');
  });

  it('times out a real offer even if the first rider had just gone silent', () => {
    for (let start = 0; start < 20; start++) {
      const engine = new SimEngine(7);
      engine.advance(WARMUP_MS + start * 20_000);
      engine.trigger('offline');
      engine.advance(45_000);
      engine.trigger('timeout');
      engine.advance(15 * MINUTE);
      const progress = scenarioProgress(engine.snapshot());
      expect(progress?.steps.filter((step) => !step.done), `start ${start}`).toEqual([]);
    }
  });

  it('keeps a finished rush finished while its orders leave memory', () => {
    const engine = new SimEngine(7);
    engine.advance(WARMUP_MS);
    engine.trigger('capacity');
    let finished = false;
    for (let i = 0; i < 90; i++) {
      engine.advance(MINUTE);
      const progress = scenarioProgress(engine.snapshot());
      if (finished && progress) expect(progress.finished, `minute ${i}`).toBe(true);
      finished ||= progress?.finished === true;
    }
    expect(finished).toBe(true);
  });

  it('counts held slots in utilization, so every panel agrees', () => {
    const engine = new SimEngine(7);
    engine.advance(WARMUP_MS);
    engine.trigger('capacity');
    let held = 0;
    for (let i = 0; i < 60; i++) {
      engine.advance(STEP_MS);
      const { riders, metrics, now } = engine.snapshot();
      let free = 0;
      for (const rider of riders.values()) {
        held += rider.held.length;
        if (rider.seenMs > now - OFFLINE_AFTER_MS) free += rider.capacity - slotsInUse(rider);
      }
      expect(metrics.slotsTotal - metrics.slotsUsed).toBe(free);
    }
    expect(held).toBeGreaterThan(0);
  });

  it('widens the radius once per batch, not halfway through it', () => {
    // Twelve orders against more than twelve free slots: ample supply, so no surge.
    const engine = new SimEngine(4);
    engine.advance(WARMUP_MS + 300_000);
    const ids = engine.trigger('capacity')?.orderIds ?? [];
    until(engine, (world) => ids.some((id) => (world.orders.get(id)?.offers.length ?? 0) > 0));
    const offers = ids.flatMap((id) => engine.snapshot().orders.get(id)?.offers ?? []);
    expect(offers.length).toBe(12);
    expect(new Set(offers.map((offer) => offer.radiusM)).size).toBe(1);
  });

  it('gives no ETA without a fresh rider, matching the API', () => {
    const engine = quiet();
    const id = triggered(engine, 'timeout');
    const waiting = until(engine, (w) => only(w, id).status === 'READY');
    expect(etaSeconds(waiting, only(waiting, id))).toBeNull();
    const assigned = until(engine, (w) => only(w, id).riderId !== null);
    expect(etaSeconds(assigned, only(assigned, id))).toBeGreaterThan(120);
    const done = until(engine, (w) => only(w, id).status === 'DELIVERED');
    expect(etaSeconds(done, only(done, id))).toBe(0);
  });
});

describe('median', () => {
  it('handles empty, odd and even samples', () => {
    expect(median([])).toBeNull();
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });
});
