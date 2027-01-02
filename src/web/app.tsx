import { t } from './locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, AuthError, UNAUTHORIZED_EVENT, type Me } from './api';
import { parseRoute, navigate, type Route } from './router';
import { Login } from './pages/Login';
import { Enroll } from './pages/Enroll';
import { AgentList, type HomePosition } from './pages/AgentList';
import { loadDetail } from './lazy-modules';
import type { AgentContext } from './use-agent-chat';
import { ensureLive, liveState, snapshot, stopLive } from './state';
import { NewAgent } from './pages/NewAgent';
import { NewWorkspace } from './pages/NewWorkspace';
import { clearAllDrafts } from './drafts';
import { rememberSignedIn, wasSignedIn } from './signed-in';

/** 列表显示后稍等片刻再下载对话页代码，不和列表抢带宽。 */
const PRELOAD_DELAY_MS = 500;

// 失败只属于本次打开。重试或重新进入时重新请求分包，避免 lazy 缓存错误页面。
function DetailRoute(props: AgentContext) {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof loadDetail>> | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // 第一页对话和页面代码同时请求。重试时重新请求，不沿用上一次的结果。
  const firstPage = useRef<AgentContext['firstPage']>(undefined);
  useEffect(() => {
    let active = true;
    firstPage.current = api.chat(props.paneId);
    // 代码下载失败时没有人接手这个请求；接手后由对话页处理错误。
    firstPage.current.catch(() => {});
    loadDetail().then((m) => { if (active) setLoaded(m); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  function retry() {
    setFailed(false);
    setAttempt((n) => n + 1);
  }

  if (loaded) return <loaded.AgentDetail {...props} firstPage={firstPage.current} />;
  if (!failed) return <div class="center-note">{t('loading')}</div>;
  return (
    <div class="center-note">
      <button class="btn pri" onClick={retry}>{t('loadRetry')}</button>
      {attempt > 0 && <button class="btn sec" onClick={() => location.reload()}>{t('reloadPage')}</button>}
      <button class="btn sec" onClick={() => navigate('#/')}>{t('back')}</button>
    </div>
  );
}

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
  const home = useRef<HomePosition>({ filter: 'all', top: 0 });
  const [me, setMe] = useState<MeState>({ status: 'loading' });
  const [logoutState, setLogoutState] = useState<'pending' | 'failed' | null>(() => pendingLogout() ? 'failed' : null);
  const meRequest = useRef(0);
  const logoutInFlight = useRef(false);
  const signedInBefore = useRef(wasSignedIn());

  function setSignedIn(signedIn: boolean) {
    if (!signedIn) home.current = { filter: 'all', top: 0 };
    signedInBefore.current = signedIn;
    rememberSignedIn(signedIn);
  }

  async function refreshMe() {
    const request = ++meRequest.current;
    try {
      const result = await api.me();
      if (request !== meRequest.current) return;
      setSignedIn(result.authenticated);
      setMe({ status: 'ready', me: result });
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
    let retry: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(retry);
      if (document.visibilityState !== 'hidden') retry = setTimeout(() => void refreshMe(), 30_000);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(retry);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [me, logoutState]);

  const authed = !logoutState && me.status === 'ready' && me.me.authenticated;
  // 上次登录着的手机不等 /me 就建立实时连接，省一次公网往返。/me 确认后沿用同一条连接，否则断开。
  const connected = authed || (!logoutState && me.status === 'loading' && signedInBefore.current);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  useEffect(() => {
    if (!connected) {
      stopLive();
      return;
    }
    if (connectedRef.current) ensureLive();
    return () => stopLive();
  }, [connected]);

  const listReady = authed && route.name === 'list' && snapshot.value !== null;
  useEffect(() => {
    if (!listReady) return;
    // 失败时不提示，打开对话时会再次请求。
    const timer = setTimeout(() => void loadDetail().catch(() => {}), PRELOAD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [listReady]);

  useEffect(() => {
    const onUnauthorized = () => {
      connectedRef.current = false;
      setSignedIn(false);
      stopLive();
      setMe({ status: 'loading' });
      void refreshMe();
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    if (authed && liveState.value === 'unauthorized') {
      connectedRef.current = false;
      setSignedIn(false);
      stopLive();
      setMe({ status: 'loading' });
      void refreshMe();
    }
  }, [authed, liveState.value]);

  async function logout() {
    if (logoutInFlight.current) return;
    logoutInFlight.current = true;
    meRequest.current++;
    saveLogout(true);
    setSignedIn(false);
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
    return <DetailRoute key={route.paneId} paneId={route.paneId} agent={agent} live={live} />;
  }
  if (route.name === 'new-workspace') return <NewWorkspace />;
  if (route.name === 'new-agent') {
    return <NewAgent key={`${route.workspaceId}:${route.rootPaneId ?? ''}`} workspaceId={route.workspaceId} rootPaneId={route.rootPaneId} />;
  }
  return (
    <AgentList
      position={home.current}
      snapshot={snapshot.value}
      live={liveState.value}
      displayName={me.me.displayName}
      deviceName={me.me.deviceName}
      onResume={() => live.resume()}
      onLogout={() => void logout()}
    />
  );
}
