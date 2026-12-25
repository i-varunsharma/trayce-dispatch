import type { StyleSpecification } from 'maplibre-gl';

// OpenFreeMap: OpenStreetMap vector tiles, free for public use, no key and no
// request limit. Attribution comes from the tile metadata and must stay visible.
const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const TIMEOUT_MS = 8_000;

const COLORS = {
  land: '#0d1112',
  water: '#10232a',
  park: '#101b17',
  building: '#141a1b',
  casing: '#0a0d0e',
  minor: '#192021',
  major: '#253032',
  motorway: '#2f3d3f',
  rail: '#1b2324',
  label: '#8a9895',
};

export const BLANK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': COLORS.land } }],
};

function lineColor(id: string): string {
  if (id.includes('casing')) return COLORS.casing;
  if (id.includes('motorway')) return COLORS.motorway;
  if (id.includes('major')) return COLORS.major;
  if (id.startsWith('waterway')) return COLORS.water;
  if (id.startsWith('railway')) return COLORS.rail;
  if (id.startsWith('boundary')) return '#2b3536';
  return COLORS.minor;
}
function fillColor(id: string): string {
  if (id === 'water') return COLORS.water;
  if (id === 'building') return COLORS.building;
  return id.includes('park') || id.includes('wood') ? COLORS.park : COLORS.land;
}

/** Recolours the stock dark style so the map sits in the same palette as the panels. */
export function tint(style: StyleSpecification): StyleSpecification {
  return {
    ...style,
    layers: style.layers.map((layer) => {
      switch (layer.type) {
        case 'background':
          return { ...layer, paint: { ...layer.paint, 'background-color': COLORS.land } };
        case 'fill':
          return {
            ...layer,
            paint: { 'fill-color': fillColor(layer.id), 'fill-antialias': false },
          };
        case 'line':
          return { ...layer, paint: { ...layer.paint, 'line-color': lineColor(layer.id) } };
        case 'symbol':
          return {
            ...layer,
            paint: {
              ...layer.paint,
              'text-color': COLORS.label,
              'text-halo-color': COLORS.land,
              'text-halo-width': 1.2,
            },
          };
        default:
          return layer;
      }
    }),
  };
}

/** Returns null when tiles cannot be reached. The caller then draws on a blank map. */
export async function loadBasemap(signal: AbortSignal): Promise<StyleSpecification | null> {
  try {
    const response = await fetch(STYLE_URL, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      credentials: 'omit',
    });
    if (!response.ok) return null;
    return tint((await response.json()) as StyleSpecification);
  } catch {
    return null;
  }
}
