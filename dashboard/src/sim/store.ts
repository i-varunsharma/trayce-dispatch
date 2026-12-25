import {
  SimEngine,
  STEP_MS,
  WARMUP_MS,
  type Scenario,
  type ScenarioKind,
  type WorldState,
} from './engine';

export const SPEEDS = [1, 5, 10, 30] as const;
export type Speed = (typeof SPEEDS)[number];
const PUBLISH_MS = 200;
/** A throttled background tab must not come back to minutes of catch-up work. */
const MAX_GAP_MS = 1_000;

export interface SimState extends WorldState {
  running: boolean;
  speed: Speed;
}

/** Owns the only timer. Components subscribe through useSyncExternalStore. */
export class SimulationStore {
  private engine: SimEngine;
  private state: SimState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private carry = 0;
  /** What the user last chose. Null until the demo is first shown. */
  private wanted: boolean | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly seed = 7,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.engine = this.freshEngine();
    this.state = { ...this.engine.snapshot(), running: false, speed: 10 };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): SimState => this.state;

  /** The demo tab opened. The first visit may start by itself, later ones resume the user's choice. */
  show(autoStart: boolean): void {
    this.wanted ??= autoStart;
    if (this.wanted) this.start();
  }

  /** The demo tab closed. The timer stops, but this is not the user pressing Pause. */
  hide(): void {
    this.stopTimer();
  }

  start(): void {
    this.wanted = true;
    if (this.timer !== null) return;
    this.lastTick = this.clock();
    this.timer = setInterval(() => {
      this.tick();
    }, PUBLISH_MS);
    this.publish({ running: true });
  }

  pause(): void {
    this.wanted = false;
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
    this.publish({ running: false });
  }

  reset(): void {
    this.engine = this.freshEngine();
    this.carry = 0;
    this.lastTick = this.clock();
    this.publish({});
  }

  setSpeed(speed: Speed): void {
    this.publish({ speed });
  }

  trigger(kind: ScenarioKind): Scenario | null {
    const scenario = this.engine.trigger(kind);
    this.publish({});
    return scenario;
  }

  private freshEngine(): SimEngine {
    const engine = new SimEngine(this.seed);
    engine.advance(WARMUP_MS);
    return engine;
  }

  private tick(): void {
    const now = this.clock();
    const gap = Math.min(now - this.lastTick, MAX_GAP_MS);
    this.lastTick = now;
    this.carry += gap * this.state.speed;
    const whole = Math.floor(this.carry / STEP_MS) * STEP_MS;
    if (whole === 0) return;
    this.carry -= whole;
    this.engine.advance(whole);
    this.publish({});
  }

  private publish(changes: Partial<Pick<SimState, 'running' | 'speed'>>): void {
    const { running, speed } = this.state;
    this.state = { ...this.engine.snapshot(), running, speed, ...changes };
    for (const listener of this.listeners) listener();
  }
}
