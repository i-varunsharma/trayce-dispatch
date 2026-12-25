import { useEffect, useState, useSyncExternalStore } from 'react';
import { DemoView } from './components/DemoView';
import { Header, type Connection, type Mode } from './components/Header';
import { liveConnection, LiveView } from './components/LiveView';
import { DataSource, ErrorBoundary, type Source } from './components/ui';
import { API_BASE } from './config';
import { ApiClient } from './live/api';
import { LiveSession } from './live/session';
import { SimulationStore } from './sim/store';

const readMode = (): Mode => (location.hash === '#live' ? 'live' : 'demo');
const noSubscription = () => () => undefined;

export function App() {
  const [mode, setMode] = useState<Mode>(readMode);
  // One of each for the lifetime of the page. Creating a session sends no request.
  const [store] = useState(() => new SimulationStore());
  const [session] = useState(() => (API_BASE ? new LiveSession(new ApiClient(API_BASE)) : null));

  useEffect(() => {
    const onHash = () => {
      setMode(readMode());
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  const running = useSyncExternalStore(store.subscribe, () => store.getState().running);
  const live = useSyncExternalStore(session?.subscribe ?? noSubscription, () => session?.getState() ?? null);
  let connection: Connection;
  if (mode === 'demo') connection = running ? { text: 'Simulation running', tone: 'simulated' } : { text: 'Simulation paused', tone: 'off' };
  else connection = live ? liveConnection(live) : { text: 'Not configured', tone: 'off' };

  const source: Source = mode === 'demo' ? 'simulated' : live?.order ? 'real' : 'waiting';

  return (
    <>
      {/* Not pinned on a phone with enlarged text, where it would cover most of the screen. */}
      <div className="z-20 min-[20rem]:sticky min-[20rem]:top-0">
        <Header
          mode={mode}
          connection={connection}
          onMode={(next) => {
            location.hash = next === 'live' ? 'live' : 'demo';
          }}
        />
        <DataSource source={source} />
      </div>
      <ErrorBoundary what="The dashboard">
        {mode === 'demo' ? <DemoView store={store} /> : <LiveView session={session} />}
      </ErrorBoundary>
    </>
  );
}
