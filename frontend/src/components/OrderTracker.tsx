import { createContext, lazy, Suspense, useContext, useRef, useState, type ReactNode } from 'react';
import type { LatLng } from '../domain/geo';
import type { OrderEvent } from '../domain/order';
import type { MapModel } from '../map/model';
import { useConversation, type AskSupport } from '../state/conversation';
import type { OrderDetail } from '../state/detail';
import { EventFeed } from './EventFeed';
import { OrderInspector, type InspectorTab } from './OrderInspector';
import { ErrorBoundary } from './ui';

const DispatchMap = lazy(() => import('../map/DispatchMap'));

interface Panel {
  ask: (question: string) => void;
  show: (tab: InspectorTab) => void;
}
const PanelContext = createContext<Panel>({ ask: () => undefined, show: () => undefined });
/** Lets the bar above the map use the order panel beside it. */
export const useOrderPanel = () => useContext(PanelContext);

/**
 * One order from the backend: map, events and details. Manual tracking and the live
 * demo share it. Mount it once per connection, so the tab, follow state and
 * conversation end with that connection.
 */
export function OrderTracker(props: {
  detail: OrderDetail | null;
  model: MapModel | null;
  events: readonly OrderEvent[];
  ask: AskSupport;
  pingMs: number;
  showShops: boolean;
  /** The bar above the map. It may call `useOrderPanel`. */
  top: ReactNode;
  /** Shown until the order arrives. */
  waiting: ReactNode;
  center?: LatLng;
  zoom?: number;
}) {
  const { detail, model } = props;
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [followId, setFollowId] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);
  const conversation = useConversation(detail?.id ?? null, props.ask);

  const followTarget = detail?.rider?.location ? detail.rider.id : null;
  // After a reassignment the old rider is gone, so following ends for good.
  if (followId !== null && followId !== followTarget) setFollowId(null);
  const selection = detail ? ({ kind: 'order', id: detail.id } as const) : null;
  const center = props.center ?? detail?.customer.location ?? undefined;

  /** On small screens the panel sits below the map, so focus also brings it into view. */
  function show(next: InspectorTab) {
    setTab(next);
    requestAnimationFrame(() => {
      panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  }

  return (
    <div className="wide:grid wide:grid-cols-[minmax(0,1fr)_23.5rem]">
      <div className="flex min-w-0 flex-col">
        <PanelContext
          value={{
            show,
            ask: (question) => {
              show('support');
              conversation.send(question);
            },
          }}
        >
          {props.top}
        </PanelContext>
        <div className="h-[55dvh] wide:h-auto wide:min-h-96 wide:flex-1">
          {model && center ? (
            <ErrorBoundary what="The map">
              <Suspense fallback={<p className="grid h-full place-content-center text-sm text-ink-2">Loading map…</p>}>
                <DispatchMap
                  model={model}
                  center={center}
                  {...(props.zoom === undefined ? {} : { zoom: props.zoom })}
                  selection={selection}
                  onSelect={(next) => {
                    if (next?.kind === 'rider' && next.id === followTarget) setFollowId(next.id);
                    else if (detail) show('overview');
                  }}
                  pingMs={props.pingMs}
                  followId={followId}
                  onFollow={setFollowId}
                  followTarget={followTarget}
                  showShops={props.showShops}
                />
              </Suspense>
            </ErrorBoundary>
          ) : (
            props.waiting
          )}
        </div>
        <div className="flex h-72 flex-col border-t border-line">
          <EventFeed
            events={props.events}
            onOrder={() => {
              show('timeline');
            }}
            emptyHint="Changes appear here as they happen."
          />
        </div>
      </div>
      <aside
        ref={panel}
        aria-label="Order details"
        className="flex min-h-0 flex-col border-line bg-panel max-wide:border-t wide:sticky wide:top-(--head) wide:h-[calc(100dvh-var(--head))] wide:border-l"
      >
        {detail ? (
          <OrderInspector
            order={detail}
            tab={tab}
            onTab={setTab}
            conversation={conversation}
            simulated={false}
            following={followId !== null}
            onFollow={(id) => {
              setFollowId(followId ? null : id);
            }}
            onClose={null}
          />
        ) : (
          model && props.waiting
        )}
      </aside>
    </div>
  );
}
