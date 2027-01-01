import {
  LngLatBounds,
  Map as MapLibre,
  Marker,
  setWorkerUrl,
  type GeoJSONSource,
  type StyleSpecification,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// Bundled by Vite and served from our own origin, so the CSP needs no exceptions.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { interpolate, type LatLng } from '../domain/geo';
import type { Selection } from '../state/selection';
import { BLANK_STYLE } from './basemap';
import type { MapModel, MapPlace, MapRider } from './model';

setWorkerUrl(workerUrl);

const LEG_SOURCE = 'legs';
const LEG_FRAME_MS = 60;

const ICONS = {
  // Lucide "bike" and "utensils" outlines, drawn as nodes instead of HTML strings.
  bike: ['M15 17.5a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0', 'M2 17.5a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0', 'M12 17.5V14l-3-3 4-3 2 3h2', 'M15 5h.01'],
  shop: ['M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2', 'M7 2v20', 'M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7'],
};
function icon(paths: string[], size: number): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
function element(tag: string, className: string, ...children: (Node | string)[]): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

interface RiderEntry {
  marker: Marker;
  button: HTMLButtonElement;
  slots: HTMLElement;
  from: LatLng;
  to: LatLng;
  current: LatLng;
  startedAt: number;
  duration: number;
  seenMs: number;
}
interface PlaceEntry {
  marker: Marker;
  button: HTMLButtonElement;
}

export interface SceneEvents {
  onSelect: (selection: Selection) => void;
  /** The user dragged the map, so following should stop. */
  onDrag: () => void;
}

/**
 * Everything MapLibre owns. React hands over a model and never renders markers, so
 * sixty frames a second of rider movement cost no React work at all. Entities are
 * indexed by ID: each update is O(entities), with no searching between lists.
 */
export class MapScene {
  private readonly map: MapLibre;
  private readonly riders = new Map<string, RiderEntry>();
  private readonly shops = new Map<string, PlaceEntry>();
  private readonly drops = new Map<string, PlaceEntry>();
  private model: MapModel = { riders: [], shops: [], drops: [], legs: [] };
  private selection: Selection | null = null;
  private following: string | null = null;
  private frame = 0;
  private legsDrawnAt = 0;
  private legsDirty = false;
  private styled = false;

  constructor(
    container: HTMLElement,
    style: StyleSpecification | null,
    center: LatLng,
    private readonly events: SceneEvents,
    private readonly reducedMotion: boolean,
    zoom = 12.6,
  ) {
    this.map = new MapLibre({
      container,
      style: style ?? BLANK_STYLE,
      center: [center.lng, center.lat],
      zoom,
      minZoom: 9,
      maxZoom: 17,
      attributionControl: { compact: container.clientWidth < 640 },
      // The page scrolls past the map, so a plain wheel must not be captured.
      cooperativeGestures: true,
      dragRotate: false,
      pitchWithRotate: false,
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.on('dragstart', () => {
      this.events.onDrag();
    });
    this.map.on('style.load', () => {
      this.addLegLayers();
    });
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    this.map.remove();
  }

  /** @param pingMs real milliseconds between location updates at the current speed */
  update(model: MapModel, selection: Selection | null, pingMs: number): void {
    this.model = model;
    this.selection = selection;
    this.syncRiders(model.riders, pingMs);
    this.syncPlaces(this.shops, model.shops, 'shop');
    this.syncPlaces(this.drops, model.drops, 'order');
    this.highlight();
    this.legsDirty = true;
    this.requestFrame();
  }

  follow(riderId: string | null): void {
    this.following = riderId;
    const entry = riderId ? this.riders.get(riderId) : undefined;
    if (!entry) return;
    this.map.easeTo({
      center: [entry.current.lng, entry.current.lat],
      zoom: Math.max(this.map.getZoom(), 14),
      duration: this.duration(500),
    });
    this.requestFrame();
  }

  zoom(direction: 1 | -1): void {
    this.map.zoomTo(this.map.getZoom() + direction, { duration: this.duration(200) });
  }

  fit(points: LatLng[]): void {
    const first = points[0];
    if (!first) return;
    const bounds = new LngLatBounds([first.lng, first.lat], [first.lng, first.lat]);
    for (const point of points) bounds.extend([point.lng, point.lat]);
    this.map.fitBounds(bounds, { padding: 64, maxZoom: 15, duration: this.duration(500) });
  }

  /** Moves the camera only when part of the order is out of sight. */
  reveal(orderId: string): void {
    const points: LatLng[] = [];
    for (const drop of this.model.drops) if (drop.id === orderId) points.push(drop.location);
    for (const leg of this.model.legs) if (leg.orderId === orderId) points.push(leg.from, leg.to);
    const view = this.map.getBounds();
    if (points.some((point) => !view.contains([point.lng, point.lat]))) this.fit(points);
  }

  fitAll(): void {
    this.fit([...this.model.riders, ...this.model.shops, ...this.model.drops].map((entity) => entity.location));
  }

  private duration(ms: number): number {
    return this.reducedMotion ? 0 : ms;
  }

  private syncRiders(riders: MapRider[], pingMs: number): void {
    const now = performance.now();
    const present = new Set<string>();
    for (const rider of riders) {
      present.add(rider.id);
      let entry = this.riders.get(rider.id);
      if (!entry) {
        entry = this.createRider(rider);
        this.riders.set(rider.id, entry);
      } else if (rider.seenMs < entry.seenMs) {
        // Time went backwards: the simulation was reset. Jump instead of gliding.
        this.place(entry, rider.location);
      } else if (rider.seenMs > entry.seenMs) {
        if (this.reducedMotion) this.place(entry, rider.location);
        else {
          entry.from = entry.current;
          entry.to = rider.location;
          entry.startedAt = now;
          entry.duration = pingMs;
        }
      }
      entry.seenMs = rider.seenMs;
      this.describeRider(entry, rider);
    }
    for (const [id, entry] of this.riders) {
      if (present.has(id)) continue;
      entry.marker.remove();
      this.riders.delete(id);
    }
  }

  private place(entry: RiderEntry, location: LatLng): void {
    entry.from = entry.to = entry.current = location;
    entry.duration = 0;
    entry.marker.setLngLat([location.lng, location.lat]);
  }

  private createRider(rider: MapRider): RiderEntry {
    const slots = element('span', 'mk-slots');
    const label = element('span', 'mk-label', rider.name ?? (rider.id.length > 12 ? 'Rider' : rider.id));
    const button = this.button('mk mk-rider', { kind: 'rider', id: rider.id });
    if (rider.name) button.dataset['named'] = 'true';
    button.append(element('span', 'mk-body', icon(ICONS.bike, 15), slots), label);
    return {
      marker: this.marker(button, rider.location),
      button,
      slots,
      from: rider.location,
      to: rider.location,
      current: rider.location,
      startedAt: 0,
      duration: 0,
      seenMs: rider.seenMs,
    };
  }

  private describeRider({ button, slots }: RiderEntry, rider: MapRider): void {
    const online = String(rider.online);
    const used = rider.slots ? `${rider.slots.used}/${rider.slots.capacity}` : '';
    if (button.dataset['online'] === online && button.dataset['used'] === used) return;
    button.dataset['online'] = online;
    button.dataset['used'] = used;
    slots.hidden = rider.slots === null;
    slots.replaceChildren(
      ...Array.from({ length: rider.slots?.capacity ?? 0 }, (_, i) => {
        const pip = document.createElement('i');
        pip.dataset['used'] = String(i < (rider.slots?.used ?? 0));
        return pip;
      }),
    );
    const load = rider.slots ? `, ${rider.slots.used} of ${rider.slots.capacity} slots used` : '';
    button.setAttribute('aria-label', `${rider.name ?? `Rider ${rider.id}`}, ${rider.online ? 'online' : 'offline'}${load}`);
  }

  private syncPlaces(entries: Map<string, PlaceEntry>, places: MapPlace[], kind: 'shop' | 'order'): void {
    const present = new Set<string>();
    for (const place of places) {
      present.add(place.id);
      if (entries.has(place.id)) continue;
      const button = this.button(kind === 'shop' ? 'mk mk-shop' : 'mk mk-drop', { kind, id: place.id });
      button.setAttribute('aria-label', kind === 'shop' ? `Restaurant ${place.name}` : `Drop-off for order ${place.name}`);
      // Orders are reachable by keyboard from the table. Skipping their pins here
      // avoids dozens of extra tab stops inside the map.
      if (kind === 'order') button.tabIndex = -1;
      button.append(
        kind === 'shop' ? element('span', 'mk-body', icon(ICONS.shop, 14)) : element('span', 'mk-body'),
        element('span', 'mk-label', place.name),
      );
      entries.set(place.id, { button, marker: this.marker(button, place.location) });
    }
    for (const [id, entry] of entries) {
      if (present.has(id)) continue;
      entry.marker.remove();
      entries.delete(id);
    }
  }

  private button(className: string, selection: Selection): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.events.onSelect(selection);
    });
    return button;
  }

  private marker(button: HTMLElement, at: LatLng): Marker {
    return new Marker({ element: button }).setLngLat([at.lng, at.lat]).addTo(this.map);
  }

  /** Emphasises the selection and fades everything unrelated to it. */
  private highlight(): void {
    const { selection } = this;
    const related = new Set<string>();
    if (selection) {
      related.add(selection.id);
      for (const leg of this.model.legs) {
        if (selection.kind === 'order' && leg.orderId === selection.id && leg.riderId) related.add(leg.riderId);
        if (selection.kind === 'rider' && leg.riderId === selection.id) related.add(leg.orderId);
      }
      for (const drop of this.model.drops) {
        if (selection.kind === 'shop' && drop.shopId === selection.id) related.add(drop.id);
        else if (selection.kind !== 'shop' && drop.shopId && related.has(drop.id)) related.add(drop.shopId);
      }
    }
    const paint = (button: HTMLElement, id: string, keep: boolean) => {
      button.dataset['selected'] = String(selection?.id === id);
      button.dataset['dim'] = String(selection !== null && !keep && !related.has(id));
    };
    for (const [id, { button }] of this.riders) paint(button, id, selection?.kind === 'shop');
    for (const [id, { button }] of this.shops) paint(button, id, false);
    for (const [id, { button }] of this.drops) paint(button, id, false);
  }

  // ---- Animation ----

  private requestFrame(): void {
    if (!this.frame) this.frame = requestAnimationFrame(this.onFrame);
  }

  /** Runs only while something moves. An idle or paused map schedules no frames. */
  private readonly onFrame = (time: number): void => {
    this.frame = 0;
    let moving = false;
    for (const entry of this.riders.values()) {
      if (entry.duration === 0) continue;
      const t = Math.min(1, Math.max(0, (time - entry.startedAt) / entry.duration));
      entry.current = interpolate(entry.from, entry.to, t);
      entry.marker.setLngLat([entry.current.lng, entry.current.lat]);
      this.legsDirty = true;
      if (t < 1) moving = true;
      else entry.duration = 0;
    }
    const target = this.following ? this.riders.get(this.following) : undefined;
    if (target && !this.map.isMoving()) {
      const center = this.map.getCenter();
      const ease = this.reducedMotion ? 1 : 0.15;
      this.map.setCenter([
        center.lng + (target.current.lng - center.lng) * ease,
        center.lat + (target.current.lat - center.lat) * ease,
      ]);
    }
    if (this.legsDirty && this.styled) {
      if (time - this.legsDrawnAt >= LEG_FRAME_MS || !moving) {
        this.legsDrawnAt = time;
        this.legsDirty = false;
        this.drawLegs();
      } else moving = true;
    }
    if (moving) this.requestFrame();
  };

  private addLegLayers(): void {
    this.map.addSource(LEG_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const width = ['case', ['get', 'active'], 3, 1.6] as unknown as number;
    const opacity = ['case', ['get', 'active'], 1, ['get', 'dim'], 0.12, 0.5] as unknown as number;
    this.map.addLayer({
      id: 'legs-planned',
      type: 'line',
      source: LEG_SOURCE,
      filter: ['==', ['get', 'kind'], 'planned'],
      paint: { 'line-color': '#6f8df5', 'line-width': width, 'line-opacity': opacity, 'line-dasharray': [1.5, 2] },
    });
    this.map.addLayer({
      id: 'legs-riding',
      type: 'line',
      source: LEG_SOURCE,
      filter: ['!=', ['get', 'kind'], 'planned'],
      layout: { 'line-cap': 'round' },
      paint: {
        'line-color': ['match', ['get', 'kind'], 'pickup', '#d28e05', '#14b08a'],
        'line-width': width,
        'line-opacity': opacity,
      },
    });
    this.styled = true;
    this.legsDirty = true;
    this.requestFrame();
  }

  private drawLegs(): void {
    const { selection } = this;
    void this.map.getSource<GeoJSONSource>(LEG_SOURCE)?.setData({
      type: 'FeatureCollection',
      features: this.model.legs.map((leg) => {
        const from = (leg.riderId ? this.riders.get(leg.riderId)?.current : undefined) ?? leg.from;
        const active = selection !== null && (leg.orderId === selection.id || leg.riderId === selection.id);
        return {
          type: 'Feature' as const,
          properties: { kind: leg.kind, active, dim: selection !== null && !active },
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [from.lng, from.lat],
              [leg.to.lng, leg.to.lat],
            ],
          },
        };
      }),
    });
  }
}
