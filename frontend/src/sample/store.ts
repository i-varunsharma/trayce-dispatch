import { ApiClient } from '../live/api';
import { GatewayError } from '../live/gateway';
import { LiveSession, liveOrderDetail, type LiveState } from '../live/session';
import type { OrderDetail } from '../state/detail';
import { WATCH, type Control, type Sample, type SampleAction, type SampleClient } from './client';

export type SampleState =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | {
      kind: 'running';
      sample: Sample;
      /** False while the runner does not answer. The last known state stays on screen. */
      reachable: boolean;
      pending: SampleAction | 'control' | null;
      /** A role choice the runner has not confirmed yet. */
      wanted: Control | null;
      problem: string | null;
    }
  | { kind: 'failed'; code: string; message: string };

const POLL_MS = 1_000;
const LOST_POLL_MS = 3_000;
const GONE = new Set(['DEMO_ENDED', 'UNAUTHORIZED']);

/** What a refused click means, in the visitor's words. The rule itself is the backend's. */
const REFUSED: Record<string, string> = {
  OFFER_EXPIRED: 'That offer expired. Dispatch is offering the order again.',
  OFFER_CONFLICT: 'The backend refused: the offer is no longer active, or the rider is offline.',
  NO_OFFER: 'There is no open offer right now.',
  NO_RIDER: 'The order has no assigned rider.',
  PAYMENT_REQUIRED: 'The backend refused: the order is not paid yet.',
  PAYMENT_CONFLICT: 'The backend refused: this order is already paid.',
  INVALID_TRANSITION: 'The backend refused: the order has already moved on, or this step is not allowed yet.',
  STATE_CONFLICT: 'The backend refused: the order changed a moment earlier.',
  UNREACHABLE: 'The demo server did not answer. Check the current step before trying again.',
};

/**
 * One visitor's sample order. The key lives in this object's memory only. The order
 * itself arrives through the same LiveSession that manual tracking uses. The runner
 * adds what the public API does not show: the next step, offers and recorded events.
 */
export class SampleStore {
  readonly live: LiveSession;
  private state: SampleState = { kind: 'idle' };
  private readonly listeners = new Set<() => void>();
  private key: string | null = null;
  private abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading = false;
  private again = false;
  private followed: string | null = null;
  private moment = '';

  constructor(private readonly client: SampleClient) {
    this.live = new LiveSession(new ApiClient(client.baseUrl));
    // The stream is usually first with news. Fetch the matching next step at once.
    this.live.subscribe(() => {
      const { order } = this.live.getState();
      const moment = order ? `${order.status} ${String(order.paid)} ${order.rider_id ?? ''}` : '';
      if (moment === this.moment) return;
      this.moment = moment;
      if (moment) void this.read();
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): SampleState => this.state;

  /** Ignored while a sample is starting or running, so a double click starts one. */
  start(control: Control = WATCH): void {
    if (this.state.kind === 'starting' || this.state.kind === 'running') return;
    void this.begin(control, Promise.resolve());
  }
  /** Ends the current sample first, so its slot and data are free before the next one. */
  restart(control: Control = WATCH): void {
    if (this.state.kind === 'starting') return;
    void this.begin(control, this.release());
  }
  stop(): void {
    void this.release();
    this.set({ kind: 'idle' });
  }

  private async begin(control: Control, before: Promise<void>): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    this.set({ kind: 'starting' });
    const cancelled = () => abort.signal.aborted;
    await before;
    if (cancelled()) return;
    try {
      const { key, sample } = await this.client.start(control, abort.signal);
      this.key = key;
      this.receive(sample);
      this.schedule(POLL_MS);
    } catch (error) {
      if (!cancelled()) this.fail(error);
    }
  }

  private release(): Promise<void> {
    this.abort.abort();
    clearTimeout(this.timer);
    this.live.disconnect();
    this.followed = null;
    this.reading = false;
    const { key } = this;
    this.key = null;
    return key ? this.client.end(key) : Promise.resolve();
  }
  private fail(error: unknown): void {
    void this.release();
    const known = error instanceof GatewayError ? error : new GatewayError('UNEXPECTED', error instanceof Error ? error.message : '');
    this.set({ kind: 'failed', code: known.code, message: known.message });
  }

  /** Reads now instead of at the next tick, and reopens a stream that is waiting to retry. */
  retry(): void {
    if (this.live.getState().stream?.kind === 'reconnecting') this.live.resume();
    void this.read();
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.read(), ms);
  }
  private async read(): Promise<void> {
    const { key, abort } = this;
    if (!key) return;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    this.again = false;
    const askedAgain = () => this.again;
    try {
      this.receive(await this.client.read(key, abort.signal));
      // The order moved while this answer was on its way.
      this.schedule(askedAgain() ? 0 : POLL_MS);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof GatewayError && GONE.has(error.code)) {
        this.fail(error);
        return;
      }
      this.update({ reachable: false });
      this.schedule(LOST_POLL_MS);
    } finally {
      if (!abort.signal.aborted) this.reading = false;
    }
  }

  private receive(sample: Sample): void {
    const { state, key } = this;
    // An older answer can overtake a newer one. Never step back.
    if (state.kind === 'running' && sample.now < state.sample.now) return;
    this.set(
      state.kind === 'running'
        ? { ...state, sample, reachable: true }
        : { kind: 'running', sample, reachable: true, pending: null, wanted: null, problem: null },
    );
    if (key && sample.orderId && this.followed !== sample.orderId) {
      this.followed = sample.orderId;
      this.live.connect(sample.orderId, key);
    }
  }

  act(action: SampleAction, payload: Record<string, string> = {}): void {
    void this.change(action, (key, signal) => this.client.act(key, action, payload, signal));
  }
  /** The choice shows at once. If a step is still on its way, the choice is sent after it. */
  steer(control: Control): void {
    this.update({ wanted: control });
    this.sendControl();
  }
  private sendControl(): void {
    const wanted = this.state.kind === 'running' ? this.state.wanted : null;
    if (wanted) void this.change('control', (key, signal) => this.client.steer(key, wanted, signal), wanted);
  }
  /** One change at a time. The runner and the backend check it again. */
  private async change(
    pending: SampleAction | 'control',
    run: (key: string, signal: AbortSignal) => Promise<Sample>,
    sent: Control | null = null,
  ): Promise<void> {
    const { state, key, abort } = this;
    if (!key || state.kind !== 'running' || state.pending) return;
    this.update({ pending, problem: null });
    try {
      this.receive(await run(key, abort.signal));
      this.settle(sent, null);
    } catch (error) {
      if (abort.signal.aborted) return;
      const code = error instanceof GatewayError ? error.code : '';
      if (GONE.has(code)) {
        this.fail(error);
        return;
      }
      this.settle(sent, REFUSED[code] ?? 'That step did not go through. Check the current step and try again.');
      void this.read();
    }
  }
  /** Drops the choice that was just answered, but keeps one made since then. */
  private settle(sent: Control | null, problem: string | null): void {
    if (this.state.kind !== 'running') return;
    const { wanted } = this.state;
    this.update({ pending: null, problem, wanted: wanted === sent ? null : wanted });
    this.sendControl();
  }

  private update(changes: Partial<Extract<SampleState, { kind: 'running' }>>): void {
    if (this.state.kind === 'running') this.set({ ...this.state, ...changes });
  }
  private set(state: SampleState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

/** The streamed order, plus the facts the runner is allowed to show about this sample. */
export function sampleOrderDetail(live: LiveState, sample: Sample, now: number): OrderDetail | null {
  const detail = liveOrderDetail(live, now);
  return (
    detail && {
      ...detail,
      restaurant: sample.restaurant,
      timeline: sample.events,
      timelineComplete: true,
      timelineRecorded: true,
      offers: sample.offers,
      delay: sample.delay,
      delayCheckedMs: null,
    }
  );
}
