import { BookOpen, CircleUser, MapPin, Play } from 'lucide-react';
import { API_DOCS_URL, GITHUB_URL } from '../config';
import { formatClock } from '../domain/format';
import { CITY } from '../sim/world';
import { useClock } from '../state/hooks';
import { GitHubMark, TrayceMark } from './brand';
import { Segmented } from './ui';

export type Mode = 'demo' | 'live' | 'sample' | 'account';
export interface Connection {
  text: string;
  tone: 'good' | 'ready' | 'simulated' | 'busy' | 'off' | 'bad';
}
/** A simulation is never green, so it cannot be mistaken for a live connection. */
const COLOR = {
  good: 'text-accent',
  ready: 'text-accent',
  simulated: 'text-warn',
  busy: 'text-warn',
  off: 'text-ink-3',
  bad: 'text-bad',
};

function Clock() {
  const now = useClock();
  return (
    <span className="num hidden text-sm text-ink-2 md:inline">
      <span className="sr-only">Current time </span>
      {formatClock(now)} IST
    </span>
  );
}

/** Offered by their own buttons, so they join the selector only while they are open. */
const EXTRA: Partial<Record<Mode, string>> = { sample: 'Live demo', account: 'Account' };
const MODES: { value: Mode; label: string }[] = [
  { value: 'demo', label: 'Browser simulation' },
  { value: 'live', label: 'Live order' },
];

export function Header(props: {
  mode: Mode;
  connection: Connection;
  onMode: (mode: Mode) => void;
  /** Absent where no live demo runner can exist, such as the hosted page. */
  onTry: (() => void) | null;
  /** Absent where the page has no backend on its own address. */
  onAccount: (() => void) | null;
  /** Whether this browser was logged in when the account view was last open. */
  member: boolean;
}) {
  const { mode, connection } = props;
  const extra = EXTRA[mode];
  return (
    <header className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-page px-4 py-2 wide:px-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <TrayceMark />
        <div className="min-w-0 leading-tight">
          <p className="font-semibold tracking-tight">Trayce</p>
          <h1 className="hidden truncate text-xs text-ink-2 sm:block">Dispatch Control Center</h1>
        </div>
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2 max-sm:order-2 sm:ml-4">
        <Segmented
          legend="Data source"
          value={mode}
          onChange={props.onMode}
          options={extra ? [...MODES, { value: mode, label: extra }] : MODES}
        />
        {props.onTry && !extra && (
          <button type="button" className="btn btn-primary" onClick={props.onTry}>
            <Play size={13} fill="currentColor" aria-hidden="true" />
            Try live demo
          </button>
        )}
      </div>
      {/* Beside the logo on a phone, where it would otherwise take a row of its own. */}
      {props.onAccount && !extra && (
        <button type="button" className="btn max-sm:order-1 max-sm:ml-auto" onClick={props.onAccount}>
          <CircleUser size={14} aria-hidden="true" />
          {props.member ? 'My account' : 'Log in'}
        </button>
      )}
      <p className="flex items-center gap-2 text-sm max-sm:sr-only" role="status">
        <span className={`live-dot ${COLOR[connection.tone]}`} data-pulse={connection.tone === 'good' || connection.tone === 'simulated'} />
        <span>{connection.text}</span>
      </p>
      <div className="ml-auto hidden items-center gap-4 min-[42rem]:flex">
        {mode === 'demo' && (
          <span className="hidden items-center gap-1.5 text-sm text-ink-2 lg:flex">
            <MapPin size={14} aria-hidden="true" />
            {CITY.name}, {CITY.region}
          </span>
        )}
        <Clock />
        <nav aria-label="Project links" className="flex">
          <a className="btn btn-quiet" href={API_DOCS_URL} target="_blank" rel="noreferrer">
            <BookOpen size={15} aria-hidden="true" />
            <span className="hidden lg:inline">API docs</span>
            <span className="sr-only lg:hidden">API docs</span>
          </a>
          <a className="btn btn-quiet" href={GITHUB_URL} target="_blank" rel="noreferrer">
            <GitHubMark />
            <span className="hidden lg:inline">GitHub</span>
            <span className="sr-only lg:hidden">GitHub</span>
          </a>
        </nav>
      </div>
    </header>
  );
}
