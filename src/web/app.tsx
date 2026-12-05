import { useEffect, useState } from 'preact/hooks';
import { api, OfflineError, type Me } from './api';
import { parseRoute, navigate, type Route } from './router';
import { Login } from './pages/Login';
import { Enroll } from './pages/Enroll';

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
  if (route.name === 'agent') return <div class="page">agent {route.paneId}</div>;
  return <div class="page">{me.me.displayName}</div>;
}
