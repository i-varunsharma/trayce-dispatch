import { CircleAlert, FlaskConical, Radio } from 'lucide-react';
import { Component, useId, type ReactNode } from 'react';
import type { StatusLabel, Tone } from '../domain/labels';

const DOT: Record<Tone, string> = {
  neutral: 'bg-ink-3',
  info: 'bg-drop',
  waiting: 'bg-warn',
  active: 'bg-accent',
  done: 'bg-ink-2',
  bad: 'bg-bad',
};
export function Dot({ tone }: { tone: Tone }) {
  return <span aria-hidden="true" className={`inline-block size-2 shrink-0 rounded-full ${DOT[tone]}`} />;
}

export function Status({ label }: { label: StatusLabel }) {
  return (
    <span className="inline-flex items-center gap-2">
      <Dot tone={label.tone} />
      {label.text}
    </span>
  );
}

/** A radio group that looks like one control, so arrow keys work without extra code. */
export function Segmented<T extends string | number>(props: {
  legend: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  stretch?: boolean;
}) {
  const name = useId();
  return (
    <fieldset
      className={`flex min-w-0 flex-wrap rounded-md border border-line-strong bg-page p-0.5 ${props.stretch ? 'w-full' : ''}`}
    >
      <legend className="sr-only">{props.legend}</legend>
      {props.options.map((option) => (
        <label
          key={option.value}
          className={`relative cursor-pointer rounded px-2.5 py-1 text-center text-xs font-medium whitespace-nowrap text-ink-2 transition-colors hover:text-ink has-checked:bg-hover has-checked:text-ink has-focus-visible:outline-2 has-focus-visible:outline-accent pointer-coarse:py-2 ${props.stretch ? 'grow px-1.5' : ''}`}
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={option.value === props.value}
            onChange={() => {
              props.onChange(option.value);
            }}
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * One click, one step. The next step's button appears in the same place, so the second
 * half of a double click must not press it.
 */
export function StepButton(props: { busy: boolean; onStep: () => void; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      className={`btn ${props.className ?? 'btn-primary'}`}
      aria-disabled={props.busy}
      onClick={(event) => {
        if (!props.busy && event.detail < 2) props.onStep();
      }}
    >
      {props.children}
    </button>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-10 text-center">
      <p className="font-medium">{title}</p>
      {children && <p className="max-w-72 text-sm text-ink-2">{children}</p>}
    </div>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="flex gap-2 rounded-md border border-bad/35 bg-bad/8 px-3 py-2 text-sm">
      <CircleAlert size={16} className="mt-0.5 shrink-0 text-bad" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

// How Chrome, Firefox, Safari and Vite word a chunk that did not download.
const DOWNLOAD_FAILED = /dynamically imported module|importing a module script|unable to preload/i;

/** Keeps one broken panel, or a chunk that failed to download, from taking down the page. */
export class ErrorBoundary extends Component<{ what: string; children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    // Browsers and React both remember a failed import, so only a reload can fetch it again.
    const reload = DOWNLOAD_FAILED.test(error.message);
    return (
      <div className="grid h-full place-content-center gap-3 p-6 text-center">
        <p className="font-medium">{this.props.what} could not be shown</p>
        {reload && <p className="text-sm text-ink-2">Part of the page did not finish downloading.</p>}
        <button
          type="button"
          className="btn mx-auto"
          onClick={() => {
            if (reload) location.reload();
            else this.setState({ error: null });
          }}
        >
          {reload ? 'Reload the page' : 'Try again'}
        </button>
      </div>
    );
  }
}

export type Source = 'simulated' | 'waiting' | 'real' | 'sample-waiting' | 'sample' | 'account-waiting' | 'account';
const SOURCES = {
  simulated: { Icon: FlaskConical, title: 'Browser simulation', brief: 'Simulated data, no backend.', tone: 'border-warn/30 text-warn' },
  waiting: { Icon: Radio, title: 'Real backend', brief: 'No order loaded yet.', tone: 'border-line text-ink-2' },
  real: { Icon: Radio, title: 'Real backend data', brief: 'One order from the API.', tone: 'border-accent/30 text-accent' },
  'sample-waiting': { Icon: Radio, title: 'Live backend · Sample order', brief: 'No order yet.', tone: 'border-line text-ink-2' },
  sample: { Icon: Radio, title: 'Live backend · Sample order', brief: 'Synthetic people and food.', tone: 'border-accent/30 text-accent' },
  'account-waiting': { Icon: Radio, title: 'Live backend · Account', brief: 'Not logged in.', tone: 'border-line text-ink-2' },
  account: { Icon: Radio, title: 'Live backend · Account', brief: 'Orders you may see.', tone: 'border-accent/30 text-accent' },
};
/**
 * Says where the numbers come from. Pinned under the header, because every screen
 * below it could pass for either. Green appears only when real data is on screen.
 */
export function DataSource({ source }: { source: Source }) {
  const { Icon, title, brief, tone } = SOURCES[source];
  return (
    <section
      aria-label="Data source"
      className={`data-source flex min-h-9 flex-wrap items-center gap-x-2 border-b px-4 py-1.5 text-xs wide:px-5 wide:text-sm ${tone}`}
    >
      <Icon size={15} aria-hidden="true" />
      <strong className="font-semibold">{title}</strong>
      <span className="text-ink-2 wide:hidden">{brief}</span>
      <span className="text-ink-2 max-wide:hidden">
        {source === 'simulated' && (
          <>
            Simulated data. Every order, rider and number below is generated in your browser.{' '}
            <a href="#live" className="text-ink underline underline-offset-4 hover:text-accent">
              Track an order on the real backend
            </a>
          </>
        )}
        {source === 'waiting' && 'No order loaded yet. Its live data appears here once you connect.'}
        {source === 'sample-waiting' && 'No order yet. It will run on a real Trayce server on this computer.'}
        {source === 'sample' &&
          'One synthetic order on a real Trayce server on this computer. Sample riders move faster than real ones.'}
        {source === 'account-waiting' && 'Not logged in. Your orders appear here once you do.'}
        {source === 'account' && 'Real orders on the Trayce backend that your account may see.'}
        {source === 'real' && 'One order, streamed from the running Trayce API. It may be a test order.'}
      </span>
    </section>
  );
}
