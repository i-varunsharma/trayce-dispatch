// Ports of backend/api/common.js. tests/parity.test.ts compares them with the backend.

export interface LatLng {
  lat: number;
  lng: number;
}

type Vector = [number, number, number];

function toUnitVector({ lat, lng }: LatLng): Vector {
  const a = (lat * Math.PI) / 180;
  const b = (lng * Math.PI) / 180;
  return [Math.cos(a) * Math.cos(b), Math.cos(a) * Math.sin(b), Math.sin(a)];
}

/** Great-circle distance in metres. */
export function meters(from: LatLng, to: LatLng): number {
  const u = toUnitVector(from);
  const v = toUnitVector(to);
  const chord = Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
  return 12742000 * Math.asin(Math.min(1, chord / 2));
}

const ROAD_FACTOR = 1.25;
const RIDER_SPEED = 5.56;

/** The backend's travel estimate: straight line, a road multiplier and a fixed speed. */
export const travelSeconds = (distance: number): number =>
  Math.ceil((distance * ROAD_FACTOR) / RIDER_SPEED);

/** Straight-line speed that makes a simulated rider arrive exactly on that estimate. */
export const STRAIGHT_LINE_SPEED = RIDER_SPEED / ROAD_FACTOR;

/** Accurate enough inside one city, and cheap enough to run on every animation frame. */
export function interpolate(from: LatLng, to: LatLng, t: number): LatLng {
  return { lat: from.lat + (to.lat - from.lat) * t, lng: from.lng + (to.lng - from.lng) * t };
}
