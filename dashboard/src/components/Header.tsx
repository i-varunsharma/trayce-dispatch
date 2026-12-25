import { BookOpen, MapPin } from 'lucide-react';
import { API_DOCS_URL, GITHUB_URL } from '../config';
import { formatClock } from '../domain/format';
import { CITY } from '../sim/world';
import { useClock } from '../state/hooks';
import { GitHubMark, TrayceMark } from './brand';
import { Segmented } from './ui';

export type Mode = 'demo' | 'live';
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

export function Header(props: { mode: Mode; connection: Connection; onMode: (mode: Mode) => void }) {
  const { mode, connection } = props;
  return (
    <header className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-page px-4 py-2 wide:px-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <TrayceMark />
        <div className="min-w-0 leading-tight">
          <p className="font-semibold tracking-tight">Trayce</p>
          <h1 className="hidden truncate text-xs text-ink-2 sm:block">Dispatch Control Center</h1>
        </div>
      </div>
      <div className="ml-auto sm:ml-4">
        <Segmented
          legend="Data source"
          value={mode}
          onChange={props.onMode}
          options={[
            { value: 'demo', label: 'Simulated demo' },
            { value: 'live', label: 'Live order' },
          ]}
        />
      </div>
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
