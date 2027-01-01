import { memo, type ReactNode } from 'react';
import { formatDuration } from '../domain/format';
import type { Metrics } from '../sim/engine';

function Metric(props: { label: string; value: ReactNode; note: ReactNode; alert?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5 bg-page px-4 py-3 wide:px-5">
      <dt className="text-xs text-ink-2">{props.label}</dt>
      <dd className={`text-2xl leading-8 font-semibold tracking-tight ${props.alert ? 'text-warn' : ''}`}>
        {props.value}
      </dd>
      <dd className="text-xs text-ink-3">{props.note}</dd>
    </div>
  );
}

export const MetricsStrip = memo(function MetricsStrip({ metrics: m }: { metrics: Metrics }) {
  const used = m.slotsTotal ? Math.round((m.slotsUsed / m.slotsTotal) * 100) : null;
  return (
    <section aria-label="Simulated operations metrics">
      <dl className="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-3 wide:grid-cols-6">
        <Metric label="Active orders" value={m.active} note="placed, not yet closed" />
        <Metric label="Available riders" value={m.ridersFree} note={`of ${m.ridersOnline} online`} />
        <Metric label="Pending assignments" value={m.waiting} note="food ready, no rider" alert={m.waiting > 2} />
        <Metric label="Completed deliveries" value={m.delivered} note={`${m.cancelled} cancelled`} />
        <Metric
          label="Time to assign"
          value={m.medianAssignSeconds === null ? '–' : formatDuration(Math.round(m.medianAssignSeconds))}
          note={m.assignSampleSize ? `median of last ${m.assignSampleSize}` : 'no assignments yet'}
        />
        <Metric
          label="Rider utilization"
          value={used === null ? '–' : `${used}%`}
          note={
            <span className="flex items-center gap-2 whitespace-nowrap">
              <span className="h-1 w-10 overflow-hidden rounded-full bg-rider/25" aria-hidden="true">
                <span className="block h-full rounded-full bg-rider" style={{ width: `${used ?? 0}%` }} />
              </span>
              {m.slotsUsed}/{m.slotsTotal} slots
            </span>
          }
        />
      </dl>
    </section>
  );
});
