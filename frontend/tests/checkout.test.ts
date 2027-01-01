// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonical, OpenCheckouts, type Checkout } from '../src/account/checkout';

const HOUR = 3_600_000;
const NAME = 'trayce-checkout-asha';
const lines = canonical([{ dishId: 'tea', quantity: 1 }, { dishId: 'rice', quantity: 2 }]);
const checkout = (changes: Partial<Checkout> = {}): Checkout => ({
  key: '3f0c9a52-1111-4222-8333-444455556666', shopId: 'kitchen', lines, total: 250, startedMs: Date.now(), orderId: null, ...changes,
});
const other = 'aaaaaaaa-1111-4222-8333-444455556666';

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('unsettled checkouts', () => {
  it('finds the same cart, in whatever order the menu listed it, but no other', () => {
    new OpenCheckouts().keep('asha', checkout());
    // A new object is what a reload leaves.
    const open = new OpenCheckouts();
    expect(open.find('asha', 'kitchen', canonical([...lines].reverse()))).toEqual(checkout({ startedMs: expect.any(Number) as number }));
    expect(open.find('asha', 'kitchen', lines.slice(1))).toBeUndefined();
    expect(open.find('asha', 'kitchen', lines.map((line) => ({ ...line, quantity: 3 })))).toBeUndefined();
    expect(open.find('asha', 'cafe', lines)).toBeUndefined();
    expect(open.find('bina', 'kitchen', lines)).toBeUndefined();
  });

  it('keeps several, and leaves nothing behind when the last one is settled', () => {
    const open = new OpenCheckouts();
    open.keep('asha', checkout());
    open.keep('asha', checkout({ key: other, shopId: 'cafe' }));
    // Again with the order's ID, which is how a payment from the list finds it.
    open.keep('asha', checkout({ key: other, shopId: 'cafe', orderId: 'o1' }));
    expect(JSON.parse(localStorage.getItem(NAME) ?? '')).toHaveLength(2);
    open.settle('asha', 'someone-elses-order');
    open.settle('asha', 'o1');
    expect(open.find('asha', 'cafe', lines)).toBeUndefined();
    expect(open.find('asha', 'kitchen', lines)).toBeDefined();
    open.settle('asha', checkout().key);
    expect(localStorage).toHaveLength(0);
  });

  it('sees what another tab kept or settled', () => {
    const [one, two] = [new OpenCheckouts(), new OpenCheckouts()];
    one.keep('asha', checkout());
    expect(two.find('asha', 'kitchen', lines)?.key).toBe(checkout().key);
    two.settle('asha', checkout().key);
    expect(one.find('asha', 'kitchen', lines)).toBeUndefined();
  });

  it('forgets one after a day, or when its date cannot be right', () => {
    vi.useFakeTimers();
    const open = new OpenCheckouts();
    open.keep('asha', checkout());
    vi.advanceTimersByTime(24 * HOUR - 1);
    expect(open.find('asha', 'kitchen', lines)).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(open.find('asha', 'kitchen', lines)).toBeUndefined();
    open.keep('asha', checkout({ startedMs: Date.now() + 48 * HOUR }));
    expect(open.find('asha', 'kitchen', lines)).toBeUndefined();
  });

  it.each([
    ['no JSON', '{"key":'],
    ['not a list', '{"key":"x"}'],
    ['null', 'null'],
    ['records of something else', JSON.stringify([null, 7, 'x', [], {}])],
    ['a key that is none', JSON.stringify([checkout({ key: 'x\r\ncookie: a' })])],
    ['lines that are none', JSON.stringify([{ ...checkout(), lines: 'rice' }, { ...checkout(), lines: [{ dishId: 'rice' }] }])],
    ['a total that is none', JSON.stringify([{ ...checkout(), total: '250' }])],
  ])('ignores stored data that is broken: %s', (_, text) => {
    localStorage.setItem(NAME, text);
    const open = new OpenCheckouts();
    expect(open.find('asha', 'kitchen', lines)).toBeUndefined();
    // And it still works afterwards.
    expect(open.keep('asha', checkout())).toBe(true);
    expect(open.find('asha', 'kitchen', lines)).toBeDefined();
  });

  it('keeps the good record next to a broken one', () => {
    localStorage.setItem(NAME, JSON.stringify([{ key: 'broken' }, checkout()]));
    expect(new OpenCheckouts().find('asha', 'kitchen', lines)?.total).toBe(250);
  });

  it.each(['full', 'blocked'])('remembers within the page when storage is %s, and says that a reload will not', (kind) => {
    const refuse = () => { throw new DOMException('no', kind === 'full' ? 'QuotaExceededError' : 'SecurityError'); };
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    if (kind === 'blocked') {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(refuse);
    }
    const open = new OpenCheckouts();
    expect(open.keep('asha', checkout())).toBe(false);
    expect(open.find('asha', 'kitchen', lines)?.key).toBe(checkout().key);
    expect(new OpenCheckouts().find('asha', 'kitchen', lines)).toBeUndefined();
    open.settle('asha', checkout().key);
    expect(open.find('asha', 'kitchen', lines)).toBeUndefined();
    set.mockRestore();
    // Once there is room again, it is stored like any other.
    if (kind === 'full') {
      expect(open.keep('asha', checkout())).toBe(true);
      expect(new OpenCheckouts().find('asha', 'kitchen', lines)).toBeDefined();
    }
  });
});
