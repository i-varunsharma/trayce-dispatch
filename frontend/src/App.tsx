import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';
import { AccountClient } from './account/client';
import { AccountStore } from './account/store';
import { accountConnection, AccountView } from './components/AccountView';
import { DemoView } from './components/DemoView';
import { Header, type Connection, type Mode } from './components/Header';
import { liveConnection, LiveView } from './components/LiveView';
import { SampleStatus, sampleConnection, SampleView } from './components/SampleView';
import { DataSource, ErrorBoundary, type Source } from './components/ui';
import { ACCOUNT_BASE, API_BASE, DEMO_BASE } from './config';
import { ApiClient } from './live/api';
import { LiveSession } from './live/session';
import { SampleClient } from './sample/client';
import { SampleStore } from './sample/store';
import { SimulationStore } from './sim/store';

const HASH: Record<Mode, string> = { demo: 'demo', live: 'live', sample: 'live-demo', account: 'account' };
const readMode = (): Mode =>
  (Object.keys(HASH) as Mode[]).find((mode) => location.hash === `#${HASH[mode]}`) ?? 'demo';
const noSubscription = () => () => undefined;

export function App() {
  const [mode, setMode] = useState<Mode>(readMode);
  // One of each for the lifetime of the page. Creating a session sends no request.
  const [store] = useState(() => new SimulationStore());
  const [session] = useState(() => (API_BASE ? new LiveSession(new ApiClient(API_BASE)) : null));
  const [sample] = useState(() => (DEMO_BASE ? new SampleStore(new SampleClient(DEMO_BASE)) : null));
  const [accounts] = useState(() => (ACCOUNT_BASE ? new AccountStore(new AccountClient(ACCOUNT_BASE)) : null));

  // Leaving the live demo ends it, which frees its server and deletes its data.
  const onHash = useEffectEvent(() => {
    const next = readMode();
    if (mode === 'sample' && next !== 'sample') sample?.stop();
    setMode(next);
  });
  const onLeave = useEffectEvent(() => {
    sample?.stop();
  });
  useEffect(() => {
    const change = () => {
      onHash();
    };
    const leave = () => {
      onLeave();
    };
    window.addEventListener('hashchange', change);
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('hashchange', change);
      window.removeEventListener('pagehide', leave);
    };
  }, []);

  const running = useSyncExternalStore(store.subscribe, () => store.getState().running);
  const live = useSyncExternalStore(session?.subscribe ?? noSubscription, () => session?.getState() ?? null);
  const trial = useSyncExternalStore(sample?.subscribe ?? noSubscription, () => sample?.getState() ?? null);
  const trialLive = useSyncExternalStore(sample?.live.subscribe ?? noSubscription, () => sample?.live.getState() ?? null);
  const account = useSyncExternalStore(accounts?.subscribe ?? noSubscription, () => accounts?.getState() ?? null);
  const member = useSyncExternalStore(accounts?.subscribe ?? noSubscription, () => accounts?.isMember() ?? false);
  let connection: Connection;
  if (mode === 'demo') connection = running ? { text: 'Simulation running', tone: 'simulated' } : { text: 'Simulation paused', tone: 'off' };
  else if (mode === 'sample') connection = sampleConnection(trial, trialLive);
  else if (mode === 'account') connection = accountConnection(account);
  else connection = live ? liveConnection(live) : { text: 'Not configured', tone: 'off' };

  let source: Source = 'simulated';
  if (mode === 'live') source = live?.order ? 'real' : 'waiting';
  if (mode === 'sample') source = trialLive?.order ? 'sample' : 'sample-waiting';

  if (mode === 'account') source = account?.kind === 'logged-in' ? 'account' : 'account-waiting';

  return (
    <>
      {/* Not pinned on a phone with enlarged text, where it would cover most of the screen. */}
      <div className="z-20 min-[20rem]:sticky min-[20rem]:top-0">
        <Header
          mode={mode}
          connection={connection}
          onMode={(next) => {
            location.hash = HASH[next];
          }}
          onTry={
            sample &&
            (() => {
              sample.start();
              location.hash = HASH.sample;
            })
          }
          member={member}
          onAccount={
            accounts &&
            (() => {
              location.hash = HASH.account;
            })
          }
        />
        <DataSource source={source} />
        {mode === 'sample' && trial?.kind === 'running' && trialLive && (
          <SampleStatus sample={trial.sample} order={trialLive.order} className="border-b border-line bg-panel wide:hidden" />
        )}
      </div>
      <ErrorBoundary what="The dashboard">
        {mode === 'demo' && <DemoView store={store} />}
        {mode === 'live' && <LiveView session={session} />}
        {mode === 'sample' && <SampleView store={sample} />}
        {mode === 'account' && <AccountView store={accounts} />}
      </ErrorBoundary>
    </>
  );
}
