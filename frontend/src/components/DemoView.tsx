import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { PING_INTERVAL_MS } from '../domain/order';
import { simMapModel } from '../map/model';
import type { ScenarioKind } from '../sim/engine';
import { scenarioProgress } from '../sim/scenarios';
import { simOrderDetail, simSupportAnswer } from '../sim/selectors';
import type { SimulationStore } from '../sim/store';
import { CITY } from '../sim/world';
import { useConversation, type AskSupport } from '../state/conversation';
import { useWide } from '../state/hooks';
import type { Selection } from '../state/selection';
import { EventFeed } from './EventFeed';
import { FleetPanel } from './FleetPanel';
import { EntityCard, ScenarioCard } from './MapCards';
import { MetricsStrip } from './MetricsStrip';
import { OrderInspector, type InspectorTab } from './OrderInspector';
import { OrdersTable } from './OrdersTable';
import { Sheet } from './Sheet';
import { SimulationBar } from './SimulationBar';
import { ErrorBoundary } from './ui';

const DispatchMap = lazy(() => import('../map/DispatchMap'));
const SupplyChart = lazy(() => import('./SupplyChart'));
const SELECTED_TAB = '[role="tab"][aria-selected="true"]';

export function DemoView({ store }: { store: SimulationStore }) {
  const world = useSyncExternalStore(store.subscribe, store.getState);
  const [picked, setPicked] = useState<Selection | null>(null);
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [followId, setFollowId] = useState<string | null>(null);
  const [hiddenScenario, setHiddenScenario] = useState<number | null>(null);
  const wide = useWide();
  const opener = useRef<Element | null>(null);
  const feedBox = useRef<HTMLDivElement>(null);
  const inspectorBox = useRef<HTMLDivElement>(null);
  const mapBox = useRef<HTMLDivElement>(null);

  // Leaving demo mode stops the timer. Someone who prefers less motion starts it themselves.
  useEffect(() => {
    store.show(!window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    return () => {
      store.hide();
    };
  }, [store]);

  // A closed order leaves the simulation after a while. Its selection goes with it.
  const selection = picked?.kind === 'order' && !world.orders.has(picked.id) ? null : picked;
  const model = useMemo(() => simMapModel(world, selection), [world, selection]);
  const orderId = selection?.kind === 'order' ? selection.id : null;
  const order = orderId ? simOrderDetail(world, orderId) : null;
  const followTarget = selection?.kind === 'rider' ? selection.id : (order?.rider?.location && order.rider.id) || null;
  // After a reassignment the old rider is no longer the target, so following ends for good.
  if (followId !== null && followId !== followTarget) setFollowId(null);
  const progress = scenarioProgress(world);
  const scenarioShown = progress && world.scenario?.startedMs !== hiddenScenario;

  const select = useCallback((next: Selection | null) => {
    if (next) opener.current = document.activeElement;
    setPicked(next);
    setFollowId(null);
  }, []);
  const openOrder = useCallback((id: string) => { select({ kind: 'order', id }); }, [select]);
  const openRider = useCallback((id: string) => { select({ kind: 'rider', id }); }, [select]);

  // Keyboard focus follows the panel. The event feed hides while an order is open,
  // and closing a panel removes the button that was just pressed.
  const selected = selection !== null;
  useLayoutEffect(() => {
    const from = opener.current;
    if (orderId) {
      const gone = !from?.isConnected || feedBox.current?.contains(from);
      if (gone) inspectorBox.current?.querySelector<HTMLElement>(SELECTED_TAB)?.focus();
    } else if (!selected && from) {
      opener.current = null;
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (!lost || from === document.body) return;
      const target = from.isConnected ? from : feedBox.current?.querySelector('ol');
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    }
  }, [selected, orderId]);
  function runScenario(kind: ScenarioKind) {
    const id = store.trigger(kind)?.orderIds[0];
    if (!id) return;
    setHiddenScenario(null);
    store.start();
    if (kind === 'capacity') select(null);
    else if (wide) {
      openOrder(id);
      setTab('timeline');
    } else select(null);
  }
  const ask: AskSupport = (question) => {
    const answer = orderId ? simSupportAnswer(store.getState(), orderId, question) : null;
    return answer ? Promise.resolve(answer) : Promise.reject(new Error('Order has left the simulation'));
  };
  const conversation = useConversation(orderId, ask);

  const inspector = order && (
    <OrderInspector
      key={order.id}
      order={order}
      tab={tab}
      onTab={setTab}
      conversation={conversation}
      simulated
      following={followId !== null}
      onFollow={(id) => {
        setFollowId(followId ? null : id);
        if (wide || followId) return;
        // The sheet covers the map, so swap it for the rider's card and show the map.
        setPicked({ kind: 'rider', id });
        requestAnimationFrame(() => {
          mapBox.current?.focus({ preventScroll: true });
          mapBox.current?.scrollIntoView();
        });
      }}
      onClose={() => {
        select(null);
      }}
    />
  );
  const feed = (
    <EventFeed events={world.events} onOrder={openOrder} emptyHint="They will appear as the simulation runs." />
  );

  return (
    <main>
      <div className="wide:grid wide:grid-cols-[minmax(0,1fr)_23.5rem]">
        <div className="min-w-0">
          <SimulationBar
            running={world.running}
            speed={world.speed}
            now={world.now}
            openOrders={world.metrics.active}
            onToggle={() => {
              if (world.running) store.pause();
              else store.start();
            }}
            onReset={() => {
              store.reset();
              select(null);
            }}
            onSpeed={(speed) => {
              store.setSpeed(speed);
            }}
            onScenario={runScenario}
          />
          <MetricsStrip metrics={world.metrics} />
          <a href="#after-map" className="sr-only focus:not-sr-only focus:block focus:px-4 focus:py-2">
            Skip the map
          </a>
          <div
            ref={mapBox}
            tabIndex={-1}
            className="h-[clamp(22rem,62dvh,32rem)] outline-none wide:h-[clamp(24rem,calc(100dvh-27.5rem),46rem)]"
          >
            <ErrorBoundary what="The map">
              <Suspense fallback={<p className="grid h-full place-content-center text-sm text-ink-2">Loading map…</p>}>
                <DispatchMap
                  model={model}
                  center={CITY.center}
                  selection={selection}
                  onSelect={select}
                  pingMs={PING_INTERVAL_MS / world.speed}
                  followId={followId}
                  onFollow={setFollowId}
                  followTarget={followTarget}
                  showShops
                >
                  {scenarioShown && (
                    <ScenarioCard
                      progress={progress}
                      onClose={() => {
                        setHiddenScenario(world.scenario?.startedMs ?? null);
                      }}
                    />
                  )}
                  {selection && selection.kind !== 'order' && (
                    <EntityCard
                      world={world}
                      selection={selection}
                      onOrder={openOrder}
                      onClose={() => {
                        select(null);
                      }}
                    />
                  )}
                </DispatchMap>
              </Suspense>
            </ErrorBoundary>
          </div>
          <div id="after-map" tabIndex={-1} />
          {!wide && <div className="flex h-96 flex-col border-t border-line">{feed}</div>}
          <OrdersTable world={world} selectedId={orderId} onOrder={openOrder} />
          <div className="border-t border-line lg:grid lg:grid-cols-2 lg:divide-x lg:divide-line">
            <FleetPanel
              riders={world.riders}
              now={world.now}
              selectedId={selection?.kind === 'rider' ? selection.id : null}
              onRider={openRider}
            />
            <ErrorBoundary what="The chart">
              <Suspense fallback={<div className="h-72" />}>
                <SupplyChart samples={world.samples} />
              </Suspense>
            </ErrorBoundary>
          </div>
        </div>
        {wide ? (
          <aside aria-label="Events and order details" className="border-l border-line bg-panel">
            <div className="sticky top-(--head) h-[calc(100dvh-var(--head))]">
              {inspector && (
                <div ref={inspectorBox} className="flex h-full min-h-0 flex-col">
                  {inspector}
                </div>
              )}
              {/* Hidden rather than removed, so its filter and scroll position survive. */}
              <div ref={feedBox} hidden={!!inspector} className="flex h-full min-h-0 flex-col">
                {feed}
              </div>
            </div>
          </aside>
        ) : (
          inspector && (
            <Sheet
              label="Order details"
              onClose={() => {
                select(null);
              }}
            >
              {inspector}
            </Sheet>
          )
        )}
      </div>
    </main>
  );
}
