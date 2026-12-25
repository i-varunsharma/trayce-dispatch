import type { LatLng } from '../domain/geo';

// Synthetic fixtures. Places are plotted on real Gurugram coordinates, but the
// restaurants, riders and customers do not exist.

export const CITY = { name: 'Gurugram', region: 'Delhi NCR', center: { lat: 28.4755, lng: 77.0735 } };

export interface Restaurant {
  id: string;
  name: string;
  location: LatLng;
  menu: { name: string; price: number }[];
}

export const RESTAURANTS: readonly Restaurant[] = [
  {
    id: 'RST-1',
    name: 'Tandoor Lane',
    location: { lat: 28.4951, lng: 77.0878 },
    menu: [
      { name: 'Paneer tikka roll', price: 190 },
      { name: 'Dal makhani bowl', price: 230 },
      { name: 'Butter naan', price: 45 },
    ],
  },
  {
    id: 'RST-2',
    name: 'Dosa Works',
    location: { lat: 28.4691, lng: 77.0636 },
    menu: [
      { name: 'Masala dosa', price: 140 },
      { name: 'Idli plate', price: 95 },
      { name: 'Filter coffee', price: 60 },
    ],
  },
  {
    id: 'RST-3',
    name: 'Biryani Yard',
    location: { lat: 28.4603, lng: 77.0962 },
    menu: [
      { name: 'Hyderabadi biryani', price: 320 },
      { name: 'Veg biryani', price: 260 },
      { name: 'Raita', price: 50 },
    ],
  },
  {
    id: 'RST-4',
    name: 'Wok Junction',
    location: { lat: 28.4797, lng: 77.0801 },
    menu: [
      { name: 'Hakka noodles', price: 210 },
      { name: 'Chilli paneer', price: 240 },
      { name: 'Spring rolls', price: 150 },
    ],
  },
  {
    id: 'RST-5',
    name: 'Thali Ghar',
    location: { lat: 28.4738, lng: 77.0442 },
    menu: [
      { name: 'North Indian thali', price: 180 },
      { name: 'Gujarati thali', price: 220 },
      { name: 'Sweet lassi', price: 80 },
    ],
  },
  {
    id: 'RST-6',
    name: 'Green Bowl Co.',
    location: { lat: 28.4552, lng: 77.0744 },
    menu: [
      { name: 'Quinoa salad', price: 280 },
      { name: 'Smoothie bowl', price: 250 },
      { name: 'Cold-pressed juice', price: 160 },
    ],
  },
];

export const RIDER_COUNT = 14;
export const RIDER_CAPACITY = 2;

/** Small seeded generator (mulberry32). The same seed always replays the same shift. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function offset(origin: LatLng, metersAway: number, bearing: number): LatLng {
  const dLat = (metersAway * Math.cos(bearing)) / 111_195;
  const dLng =
    (metersAway * Math.sin(bearing)) / (111_195 * Math.cos((origin.lat * Math.PI) / 180));
  return { lat: origin.lat + dLat, lng: origin.lng + dLng };
}
