import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulationStore } from '../src/sim/store';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const make = () => new SimulationStore(7, () => Date.now());

describe('simulation controls', () => {
  it('advances simulated time by real time multiplied by speed', () => {
    const store = make();
    const begin = store.getState().now;
    store.start();
    vi.advanceTimersByTime(2_000);
    expect(store.getState().now - begin).toBe(20_000);
    store.setSpeed(1);
    vi.advanceTimersByTime(2_000);
    expect(store.getState().now - begin).toBe(22_000);
  });

  it('pauses, resumes and leaves no timer behind', () => {
    const store = make();
    store.start();
    store.start();
    expect(vi.getTimerCount()).toBe(1);
    store.pause();
    expect(vi.getTimerCount()).toBe(0);
    const frozen = store.getState().now;
    vi.advanceTimersByTime(60_000);
    expect(store.getState().now).toBe(frozen);
    store.start();
    vi.advanceTimersByTime(1_000);
    expect(store.getState().now - frozen).toBe(10_000);
    store.pause();
  });

  it('resets to the same opening state and keeps the chosen speed', () => {
    const store = make();
    const { orders, events, now } = store.getState();
    store.setSpeed(30);
    store.start();
    store.trigger('capacity');
    vi.advanceTimersByTime(20_000);
    store.pause();
    store.reset();
    expect(store.getState()).toMatchObject({ now, speed: 30, running: false, scenario: null });
    expect(store.getState().orders).toEqual(orders);
    expect(store.getState().events).toEqual(events);
  });

  it('does not replay a long background gap', () => {
    let clock = 0;
    const store = new SimulationStore(7, () => clock);
    const begin = store.getState().now;
    store.start();
    clock = 600_000;
    vi.advanceTimersByTime(200);
    expect(store.getState().now - begin).toBe(10_000);
    store.pause();
  });

  it('remembers a pause while the demo tab is closed', () => {
    const store = make();
    store.show(true);
    expect(store.getState().running).toBe(true);
    store.hide();
    expect(vi.getTimerCount()).toBe(0);
    store.show(true);
    expect(store.getState().running).toBe(true);
    store.pause();
    store.hide();
    store.show(true);
    expect(store.getState().running).toBe(false);
  });

  it('waits for the user when motion is reduced', () => {
    const store = make();
    store.show(false);
    expect(store.getState().running).toBe(false);
    store.start();
    store.hide();
    store.show(false);
    expect(store.getState().running).toBe(true);
    store.pause();
  });

  it('stops notifying after unsubscribe', () => {
    const store = make();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.start();
    off();
    listener.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(listener).not.toHaveBeenCalled();
    store.pause();
  });
});
