import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// The real backend modules, imported read-only. If a rule changes there, these
// tests fail here, so demo mode cannot quietly drift away from the product.
import { meters as backendMeters, travelSeconds as backendTravel } from '../../backend/api/common.js';
import { classifyDelay as backendClassify } from '../../backend/api/delays.js';
import { ask as backendAsk } from '../../ai/support.js';
import { classifyDelay, type DelayRow } from '../src/domain/delays';
import { meters, travelSeconds } from '../src/domain/geo';
import { OFFER_LIFETIME_MS, OFFLINE_AFTER_MS, ORDER_STATUSES, RETRY_MS, type EventType } from '../src/domain/order';
import { buildSupportAnswer } from '../src/domain/support';
import { NORMAL_RADIUS_M, SURGE_RADIUS_M } from '../src/sim/engine';
import { seededRandom } from '../src/sim/world';

type Loose = (...args: unknown[]) => unknown;
const random = seededRandom(42);
const between = (low: number, high: number) => low + random() * (high - low);
const maybe = <T>(value: T, chance = 0.75): T | null => (random() < chance ? value : null);

function randomRow(): DelayRow {
  const now = 1_800_000_000_000;
  const ago = (limit = 2_000_000) => Math.floor(now - between(0, limit));
  return {
    now_ms: now,
    status: ORDER_STATUSES[Math.floor(random() * ORDER_STATUSES.length)] ?? 'PLACED',
    payment_id: maybe('pay'),
    rider_id: maybe('rider', 0.6),
    seen_ms: ago(120_000),
    created_ms: ago(),
    ready_ms: maybe(ago()),
    paid_ms: maybe(ago()),
    accepted_ms: maybe(ago()),
    ready_event_ms: maybe(ago()),
    assigned_ms: maybe(ago()),
    revoked_ms: maybe(ago(), 0.3),
    pickup_ms: maybe(ago()),
    delivered_ms: maybe(ago()),
    cancelled_ms: maybe(ago()),
    pickup_estimate_seconds: maybe(Math.floor(between(60, 900))),
    expired_offers: Math.floor(between(0, 4)),
  };
}

/** These numbers sit inside SQL and are not exported, so they are read from the source. */
function backendNumber(file: string, pattern: RegExp): number {
  const found = pattern.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'))?.[1];
  if (!found) throw new Error(`${file} no longer matches ${String(pattern)}`);
  return Number(found);
}

describe('parity with the backend', () => {
  it('uses the same dispatch timings and radii', () => {
    const dispatch = 'backend/api/dispatch.js';
    expect(OFFER_LIFETIME_MS).toBe(backendNumber(dispatch, /'PENDING',\$\{NOW\},\$\{NOW\}\+(\d+)/));
    expect(OFFLINE_AFTER_MS).toBe(backendNumber(dispatch, /offlineCutoff=`\$\{NOW\}-(\d+)`/));
    expect(RETRY_MS).toBe(backendNumber(dispatch, /state='PENDING'\),\$\{NOW\}\+(\d+)\)/));
    expect(NORMAL_RADIUS_M).toBe(backendNumber(dispatch, /RADIUS_M\|\|(\d+)/));
    expect(SURGE_RADIUS_M).toBe(backendNumber('.env.example', /^SURGE_RADIUS_M=(\d+)$/m));
  });

  it('computes the same distance and travel time', () => {
    for (let i = 0; i < 500; i++) {
      const a = { lat: between(-90, 90), lng: between(-180, 180) };
      const b = { lat: between(-90, 90), lng: between(-180, 180) };
      const distance = meters(a, b);
      expect(distance).toBeCloseTo((backendMeters as Loose)(a, b) as number, 3);
      expect(travelSeconds(distance)).toBe((backendTravel as Loose)(distance));
    }
  });

  it('classifies 3,000 random orders the same way', () => {
    for (let i = 0; i < 3000; i++) {
      const row = randomRow();
      expect(classifyDelay(row)).toEqual((backendClassify as Loose)(row));
    }
  });

  it('gives the same support answers as the backend without a Gemini key', async () => {
    const questions = [
      'Where is my order?',
      'Why is it late?',
      'Has my rider picked up the order?',
      'Mera order kahan hai?',
      'der kyun ho rahi hai',
      'मेरा ऑर्डर कहाँ है?',
      'ऑर्डर लेट क्यों है',
      'what happened so far',
      'hello',
    ];
    const recent: EventType[] = ['RIDER_ASSIGNED', 'OFFER_CREATED', 'FOOD_READY'];
    const shop = { lat: 28.47, lng: 77.06 };
    const drop = { lat: 28.48, lng: 77.07 };
    const rider = { lat: 28.465, lng: 77.055 };
    for (let i = 0; i < 400; i++) {
      const row = randomRow();
      const question = questions[i % questions.length] as string;
      const stored = {
        ...row, id: 'o1', customer_id: 'c1', restaurant_id: 'r1', total: 18000, items: '[]',
        updated_ms: row.now_ms, lat: drop.lat, lng: drop.lng, shop_lat: shop.lat, shop_lng: shop.lng,
        rider_lat: rider.lat, rider_lng: rider.lng, recent_events: JSON.stringify(recent),
      };
      const statement = { bind: () => statement, first: () => Promise.resolve(stored) };
      const theirs = (await (backendAsk as Loose)(
        { prepare: () => statement },
        { role: 'customer', sub: 'c1' },
        { order_id: 'o1', question },
      )) as { location: unknown; eta_seconds: number | null };

      const closed = row.status === 'DELIVERED' || row.status === 'CANCELLED';
      const seen = row.seen_ms ?? 0;
      const location = row.rider_id && !closed
        ? { ...rider, seen_ms: seen, online: seen > row.now_ms - 60_000 } : null;
      const ours = buildSupportAnswer({
        orderId: 'o1', question, status: row.status, assessment: classifyDelay(row),
        etaSeconds: theirs.eta_seconds, location, recentEvents: recent,
      });
      expect({ ...ours, source: 'local' }).toEqual(theirs);
    }
  });
});
