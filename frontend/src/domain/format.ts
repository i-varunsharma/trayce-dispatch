const rupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const clock = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Kolkata',
});

export const formatMoney = (amount: number): string => rupees.format(amount);
export const formatClock = (ms: number): string => clock.format(ms);

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const formatEta = (seconds: number | null): string =>
  seconds === null ? '–' : seconds < 60 ? '<1 min' : `${Math.ceil(seconds / 60)} min`;

export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 2 ? 'now' : `${formatDuration(s < 60 ? s : s - (s % 60))} ago`;
}

export const formatDistance = (m: number): string =>
  m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;

/** Backend IDs are UUIDs. Show enough to recognise one, and offer the rest on copy. */
export const shortId = (id: string): string => (id.length > 12 ? id.slice(0, 8) : id);
