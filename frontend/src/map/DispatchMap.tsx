import { LocateFixed, LocateOff, Maximize, Minus, Plus } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import type { LatLng } from '../domain/geo';
import { useReducedMotion } from '../state/hooks';
import type { Selection } from '../state/selection';
import { loadBasemap } from './basemap';
import type { MapModel } from './model';
import { MapScene } from './scene';

type Status = 'loading' | 'ready' | 'no-tiles' | 'failed';

function Legend({ showShops, showSlots }: { showShops: boolean; showSlots: boolean }) {
  // Small maps start with it folded, so it covers neither the city nor a scenario card.
  const [startOpen] = useState(() => window.matchMedia('(min-width: 48rem) and (min-height: 53rem)').matches);
  return (
    <details className="absolute bottom-8 left-3 z-1 rounded-md border border-line-strong bg-panel/95 text-xs" open={startOpen}>
      <summary className="px-2.5 py-1.5 font-medium">Legend</summary>
      <ul className="space-y-1.5 px-2.5 pb-2.5 text-ink-2">
        <li className="flex items-center gap-2">
          <i className="size-2.5 rounded-full bg-rider" /> Rider{showSlots && ', dots show slots used'}
        </li>
        {showShops && (
          <li className="flex items-center gap-2">
            <i className="size-2.5 rounded-[3px] border border-shop" /> Restaurant
          </li>
        )}
        <li className="flex items-center gap-2">
          <i className="size-2 rotate-45 bg-drop" /> <span className="pl-0.5">Drop-off</span>
        </li>
        {showShops && (
          <li className="flex items-center gap-2">
            <i className="h-0.5 w-2.5 bg-shop" /> To restaurant
          </li>
        )}
        <li className="flex items-center gap-2">
          <i className="h-0.5 w-2.5 bg-rider" /> To customer
        </li>
        {showShops && (
          <li className="flex items-center gap-2">
            <i className="w-2.5 border-t-2 border-dotted border-drop" /> Next leg
          </li>
        )}
        <li className="pt-0.5 text-ink-3">Lines are direct, not road routes</li>
      </ul>
    </details>
  );
}

export default function DispatchMap(props: {
  model: MapModel;
  center: LatLng;
  zoom?: number;
  selection: Selection | null;
  onSelect: (selection: Selection | null) => void;
  /** Real milliseconds between location updates, so markers glide for that long. */
  pingMs: number;
  followId: string | null;
  onFollow: (riderId: string | null) => void;
  followTarget: string | null;
  showShops: boolean;
  children?: ReactNode;
}) {
  const { model, selection, pingMs, followId, center } = props;
  const container = useRef<HTMLDivElement>(null);
  const scene = useRef<MapScene | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const reducedMotion = useReducedMotion();

  const select = useEffectEvent((next: Selection) => {
    props.onSelect(next);
  });
  const stopFollowing = useEffectEvent(() => {
    props.onFollow(null);
  });
  const draw = useEffectEvent(() => {
    scene.current?.update(model, selection, pingMs);
  });
  const initialCenter = useEffectEvent(() => center);
  const initialZoom = useEffectEvent(() => props.zoom);

  useEffect(() => {
    const abort = new AbortController();
    void loadBasemap(abort.signal).then((style) => {
      if (abort.signal.aborted || !container.current) return;
      try {
        scene.current = new MapScene(
          container.current,
          style,
          initialCenter(),
          { onSelect: select, onDrag: stopFollowing },
          reducedMotion,
          initialZoom(),
        );
        draw();
        setStatus(style ? 'ready' : 'no-tiles');
      } catch {
        setStatus('failed'); // Usually WebGL is unavailable.
      }
    });
    return () => {
      abort.abort();
      scene.current?.destroy();
      scene.current = null;
    };
  }, [reducedMotion]);

  useEffect(() => {
    scene.current?.update(model, selection, pingMs);
  }, [model, selection, pingMs]);

  const selectedOrder = selection?.kind === 'order' ? selection.id : null;
  useEffect(() => {
    if (selectedOrder) scene.current?.reveal(selectedOrder);
  }, [selectedOrder]);

  useEffect(() => {
    scene.current?.follow(followId);
  }, [followId, status]);

  const { followTarget } = props;
  const usable = status === 'ready' || status === 'no-tiles';
  return (
    <section aria-label="Dispatch map" className="relative size-full overflow-hidden bg-[#0d1112]">
      <div ref={container} className="map-root" />
      {status === 'loading' && (
        <p className="absolute inset-0 grid place-content-center text-sm text-ink-2">Loading map…</p>
      )}
      {status === 'failed' && (
        <p className="absolute inset-0 grid place-content-center px-8 text-center text-sm text-ink-2">
          The map needs WebGL, which this browser has turned off. Everything else on the page still works.
        </p>
      )}
      {status === 'no-tiles' && (
        <p role="status" className="absolute top-3 left-1/2 -translate-x-1/2 rounded-md border border-line-strong bg-panel px-3 py-1.5 text-xs">
          Map tiles are unavailable. Positions are still correct.
        </p>
      )}
      {usable && (
        <>
          <div role="group" aria-label="Map controls" className="absolute top-3 right-3 flex flex-col gap-1.5">
            <button type="button" className="btn btn-icon" title="Zoom in" onClick={() => scene.current?.zoom(1)}>
              <Plus size={15} aria-hidden="true" />
              <span className="sr-only">Zoom in</span>
            </button>
            <button type="button" className="btn btn-icon" title="Zoom out" onClick={() => scene.current?.zoom(-1)}>
              <Minus size={15} aria-hidden="true" />
              <span className="sr-only">Zoom out</span>
            </button>
            <button
              type="button"
              className="btn btn-icon"
              title="Fit everything in view"
              onClick={() => {
                props.onFollow(null);
                scene.current?.fitAll();
              }}
            >
              <Maximize size={14} aria-hidden="true" />
              <span className="sr-only">Fit everything in view</span>
            </button>
            <button
              type="button"
              className="btn btn-icon aria-pressed:border-accent aria-pressed:text-accent"
              title={followTarget ? (followId ? 'Stop following' : 'Follow rider') : 'Select a rider to follow'}
              disabled={!followTarget && !followId}
              aria-pressed={followId !== null}
              onClick={() => {
                props.onFollow(followId ? null : followTarget);
              }}
            >
              {followId ? <LocateOff size={14} aria-hidden="true" /> : <LocateFixed size={14} aria-hidden="true" />}
              <span className="sr-only">{followId ? 'Stop following' : 'Follow selected rider'}</span>
            </button>
          </div>
          <Legend showShops={props.showShops} showSlots={model.riders.some((rider) => rider.slots)} />
        </>
      )}
      {props.children}
    </section>
  );
}
