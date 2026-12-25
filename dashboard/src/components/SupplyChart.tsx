import { useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatClock } from '../domain/format';
import type { Sample } from '../sim/engine';

const FREE = 'var(--color-rider)';
const WAITING = 'var(--color-shop)';
const tick = { fill: 'var(--color-ink-3)', fontSize: 11 };
const minute = (at: number) => formatClock(at).slice(0, 5);

function Readout({ active, payload }: { active?: boolean; payload?: readonly { payload?: Sample }[] }) {
  const sample = active ? payload?.[0]?.payload : undefined;
  if (!sample) return null;
  return (
    <div className="num rounded-md border border-line-strong bg-raised px-2.5 py-1.5 text-xs">
      <p className="text-ink-2">{formatClock(sample.at)}</p>
      <p className="flex items-center gap-1.5">
        <i className="h-0.5 w-3 bg-rider" /> <strong>{sample.freeSlots}</strong> free slots
      </p>
      <p className="flex items-center gap-1.5">
        <i className="h-0.5 w-3 bg-shop" /> <strong>{sample.waiting}</strong> orders waiting
      </p>
    </div>
  );
}

/** Both lines count the same thing, slots, so they can share one axis. */
export default function SupplyChart({ samples }: { samples: readonly Sample[] }) {
  const [table, setTable] = useState(false);
  return (
    <section aria-labelledby="supply-title" className="px-4 py-3.5 wide:px-5">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div>
          <h2 id="supply-title" className="font-semibold">
            Supply and demand
          </h2>
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-ink-2">
            <span className="flex items-center gap-1.5">
              <i className="h-0.5 w-3 bg-rider" /> Free rider slots
            </span>
            <span className="flex items-center gap-1.5">
              <i className="h-0.5 w-3 bg-shop" /> Orders waiting for a rider
            </span>
          </p>
        </div>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => {
            setTable(!table);
          }}
        >
          {table ? 'Show chart' : 'Show table'}
        </button>
      </div>
      <div className="mt-3 h-52">
        {table ? (
          <div className="h-full overflow-y-auto" tabIndex={0} role="region" aria-label="Supply and demand samples">
            <table className="num w-full text-sm">
              <thead className="sticky top-0 bg-page text-left text-xs text-ink-3">
                <tr>
                  <th scope="col" className="py-1 font-medium">Simulated time</th>
                  <th scope="col" className="text-right font-medium">Free slots</th>
                  <th scope="col" className="text-right font-medium">Waiting</th>
                </tr>
              </thead>
              <tbody>
                {samples.toReversed().map((sample) => (
                  <tr key={sample.at}>
                    <td className="py-0.5">{formatClock(sample.at)}</td>
                    <td className="text-right">{sample.freeSlots}</td>
                    <td className="text-right">{sample.waiting}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div
            role="img"
            aria-label="Line chart of free rider slots and orders waiting, simulated. Show table lists the values."
            className="h-full"
          >
            <ResponsiveContainer width="100%" height="100%">
              <LineChart accessibilityLayer={false} data={[...samples]} margin={{ top: 6, right: 6, bottom: 0, left: -24 }}>
                <CartesianGrid vertical={false} stroke="var(--color-line)" />
                <XAxis dataKey="at" tickFormatter={minute} tick={tick} tickLine={false} axisLine={{ stroke: 'var(--color-line-strong)' }} minTickGap={48} />
                <YAxis allowDecimals={false} tick={tick} tickLine={false} axisLine={false} width={52} />
                <Tooltip content={<Readout />} cursor={{ stroke: 'var(--color-line-strong)' }} isAnimationActive={false} />
                <Line dataKey="freeSlots" stroke={FREE} strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line dataKey="waiting" stroke={WAITING} strokeWidth={2} dot={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </section>
  );
}
