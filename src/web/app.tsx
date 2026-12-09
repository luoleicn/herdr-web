import { t } from './locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, AuthError, UNAUTHORIZED_EVENT, type Me } from './api';
import { parseRoute, navigate, type Route } from './router';
import { Login } from './pages/Login';
import { Enroll } from './pages/Enroll';
import { AgentList } from './pages/AgentList';
import { AgentDetail } from './pages/AgentDetail';
import { ensureLive, liveState, snapshot, stopLive } from './state';
import { NewAgent } from './pages/NewAgent';
import { NewWorkspace } from './pages/NewWorkspace';
import { clearAllDrafts } from './drafts';

type MeState = { status: 'loading' } | { status: 'offline' } | { status: 'ready'; me: Me };
const LOGOUT_PENDING = 'herdr-web:logout-pending';

function pendingLogout() {
  try { return sessionStorage.getItem(LOGOUT_PENDING) === '1'; } catch { return false; }
}

function saveLogout(pending: boolean) {
  try {
    if (pending) sessionStorage.setItem(LOGOUT_PENDING, '1');
    else sessionStorage.removeItem(LOGOUT_PENDING);
  } catch {
    // The active page still retains its local logout state when storage is unavailable.
  }
}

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
  const [logoutState, setLogoutState] = useState<'pending' | 'failed' | null>(() => pendingLogout() ? 'failed' : null);
  const meRequest = useRef(0);
  const logoutInFlight = useRef(false);

  async function refreshMe() {
    const request = ++meRequest.current;
    try {
      const result = await api.me();
      if (request === meRequest.current) setMe({ status: 'ready', me: result });
    } catch {
      if (request === meRequest.current) setMe({ status: 'offline' });
    }
  }

  useEffect(() => {
    if (logoutState) void logout();
    else void refreshMe();
  }, []);

  useEffect(() => {
    if (logoutState || me.status !== 'offline') return;
    const retry = setTimeout(() => void refreshMe(), 30_000);
    return () => clearTimeout(retry);
  }, [me, logoutState]);

  const authed = !logoutState && me.status === 'ready' && me.me.authenticated;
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
    if (logoutInFlight.current) return;
    logoutInFlight.current = true;
    meRequest.current++;
    saveLogout(true);
    clearAllDrafts();
    setLogoutState('pending');
    stopLive();
    try {
      await api.logout();
    } catch (err) {
      if (!(err instanceof AuthError)) {
        setLogoutState('failed');
        return;
      }
    } finally {
      logoutInFlight.current = false;
    }
    meRequest.current++;
    setMe({ status: 'ready', me: { authenticated: false, displayName: me.status === 'ready' ? me.me.displayName : '' } });
    saveLogout(false);
    setLogoutState(null);
  }

  if (logoutState) return logoutState === 'pending'
    ? <div class="center-note">{t('signingOut')}</div>
    : <div class="center-note"><button onClick={() => void logout()}>{t('signOutUnknown')}</button></div>;
  if (me.status === 'loading') return <div class="center-note">{t('loading')}</div>;
  if (me.status === 'offline') {
    return (
      <div class="center-note" onClick={() => void refreshMe()}>
        {t('offlineRetry')}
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
  if (route.name === 'new-workspace') return <NewWorkspace />;
  if (route.name === 'new-agent') {
    return <NewAgent key={`${route.workspaceId}:${route.rootPaneId ?? ''}`} workspaceId={route.workspaceId} rootPaneId={route.rootPaneId} />;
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
