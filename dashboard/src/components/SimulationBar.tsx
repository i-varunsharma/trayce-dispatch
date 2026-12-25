import { Hourglass, Layers, Pause, Play, RotateCcw, WifiOff } from 'lucide-react';
import { formatClock } from '../domain/format';
import type { ScenarioKind } from '../sim/engine';
import { BURST_SIZE, OPEN_ORDER_LIMIT } from '../sim/engine';
import { SCENARIO_INFO } from '../sim/scenarios';
import { SPEEDS, type Speed } from '../sim/store';
import { Segmented } from './ui';

const SCENARIOS = [
  { kind: 'timeout', Icon: Hourglass },
  { kind: 'capacity', Icon: Layers },
  { kind: 'offline', Icon: WifiOff },
] as const;
const SPEED_OPTIONS = SPEEDS.map((speed) => ({ value: speed, label: `${speed}×` }));

export function SimulationBar(props: {
  running: boolean;
  speed: Speed;
  now: number;
  openOrders: number;
  onToggle: () => void;
  onReset: () => void;
  onSpeed: (speed: Speed) => void;
  onScenario: (kind: ScenarioKind) => void;
}) {
  return (
    <section
      aria-label="Simulation controls"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2 wide:px-5"
    >
      <div className="flex items-center gap-2">
        <button type="button" className="btn btn-primary min-w-24" onClick={props.onToggle}>
          {props.running ? <Pause size={14} fill="currentColor" aria-hidden="true" /> : <Play size={14} fill="currentColor" aria-hidden="true" />}
          {props.running ? 'Pause' : 'Start'}
          <span className="sr-only"> simulation</span>
        </button>
        <button type="button" className="btn btn-icon" onClick={props.onReset} title="Reset simulation">
          <RotateCcw size={14} aria-hidden="true" />
          <span className="sr-only">Reset simulation</span>
        </button>
      </div>
      <Segmented legend="Simulation speed" value={props.speed} options={SPEED_OPTIONS} onChange={props.onSpeed} />
      <span className="num text-sm text-ink-2">Sim time {formatClock(props.now)}</span>
      <div className="flex flex-wrap items-center gap-2 wide:ml-auto">
        <span className="text-sm text-ink-2">Try</span>
        {SCENARIOS.map(({ kind, Icon }) => (
          <button
            key={kind}
            type="button"
            className="btn"
            title={SCENARIO_INFO[kind].hint}
            disabled={props.openOrders + (kind === 'capacity' ? BURST_SIZE : 1) > OPEN_ORDER_LIMIT + BURST_SIZE}
            onClick={() => {
              props.onScenario(kind);
            }}
          >
            <Icon size={14} aria-hidden="true" />
            {SCENARIO_INFO[kind].title}
          </button>
        ))}
      </div>
    </section>
  );
}
