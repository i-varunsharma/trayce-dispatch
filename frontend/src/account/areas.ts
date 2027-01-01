import { meters, type LatLng } from '../domain/geo';

/**
 * Where people can say they are. All within 5 km of each other, the distance the backend
 * searches for a rider, so any restaurant can find any rider who is online.
 */
export const AREAS: readonly { name: string; location: LatLng }[] = [
  { name: 'Sector 29', location: { lat: 28.4691, lng: 77.0636 } },
  { name: 'MG Road', location: { lat: 28.4797, lng: 77.0801 } },
  { name: 'Cyber City', location: { lat: 28.4951, lng: 77.0878 } },
  { name: 'Galleria Market', location: { lat: 28.4672, lng: 77.0818 } },
  { name: 'Sector 14', location: { lat: 28.4738, lng: 77.0442 } },
];

/** The named area around a place, or its coordinates when none is near. */
export function areaName(place: LatLng): string {
  const near = AREAS.map(({ name, location }) => ({ name, away: meters(place, location) })).sort((a, b) => a.away - b.away)[0];
  return near && near.away < 2_000 ? near.name : `${place.lat.toFixed(2)}, ${place.lng.toFixed(2)}`;
}
