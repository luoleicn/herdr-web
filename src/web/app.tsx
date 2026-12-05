import { useEffect, useState } from 'preact/hooks';
import { api, OfflineError, UNAUTHORIZED_EVENT, type Me } from './api';
import { parseRoute, navigate, type Route } from './router';
import { Login } from './pages/Login';
import { Enroll } from './pages/Enroll';
import { AgentList } from './pages/AgentList';
import { AgentDetail } from './pages/AgentDetail';
import { ensureLive, liveState, snapshot, stopLive } from './state';

type MeState = { status: 'loading' } | { status: 'offline' } | { status: 'ready'; me: Me };

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export function App() {
  const route = useRoute();
  const [me, setMe] = useState<MeState>({ status: 'loading' });

  async function refreshMe() {
    try {
      setMe({ status: 'ready', me: await api.me() });
    } catch (e) {
      setMe(e instanceof OfflineError ? { status: 'offline' } : { status: 'loading' });
    }
  }

  useEffect(() => {
    void refreshMe();
  }, []);

  useEffect(() => {
    if (me.status !== 'offline') return;
    const retry = setTimeout(() => void refreshMe(), 30_000);
    return () => clearTimeout(retry);
  }, [me]);

  const authed = me.status === 'ready' && me.me.authenticated;
  useEffect(() => {
    if (authed) ensureLive();
  }, [authed]);

  useEffect(() => {
    const onUnauthorized = () => {
      stopLive();
      void refreshMe();
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    if (liveState.value === 'unauthorized') {
      stopLive();
      void refreshMe();
    }
  }, [liveState.value]);

  async function logout() {
    await api.logout().catch(() => undefined);
    stopLive();
    void refreshMe();
  }

  if (me.status === 'loading') return <div class="center-note">加载中…</div>;
  if (me.status === 'offline') {
    return (
      <div class="center-note" onClick={() => void refreshMe()}>
        电脑离线 · 点一下重试
      </div>
    );
  }

  const onAuthed = () => {
    navigate('#/');
    void refreshMe();
  };
  if (!me.me.authenticated) {
    return route.name === 'enroll' ? <Enroll onDone={onAuthed} /> : <Login displayName={me.me.displayName} onDone={onAuthed} />;
  }
  const live = ensureLive();
  if (route.name === 'agent') {
    const agent = snapshot.value?.groups.flatMap((g) => g.agents).find((a) => a.paneId === route.paneId) ?? null;
    return <AgentDetail key={route.paneId} paneId={route.paneId} agent={agent} live={live} />;
  }
  return (
    <AgentList
      snapshot={snapshot.value}
      live={liveState.value}
      displayName={me.me.displayName}
      deviceName={me.me.deviceName}
      onResume={() => live.resume()}
      onLogout={() => void logout()}
    />
  );
}
