import { useState } from 'preact/hooks';
import { startAuthentication } from '@simplewebauthn/browser';
import { api, ApiError, OfflineError } from '../api';
import appIcon from '../assets/herdr-web-icon.png';

export function Login(props: { displayName: string; onDone(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function login() {
    setBusy(true);
    setError('');
    try {
      const { challengeId, options } = await api.loginOptions();
      const response = await startAuthentication({ optionsJSON: options as never });
      await api.loginVerify(challengeId, response);
      props.onDone();
    } catch (e) {
      if (e instanceof OfflineError) setError('电脑离线');
      else if (e instanceof ApiError && e.code === 'rate_limited') setError('尝试太频繁，请稍后再试');
      else if (e instanceof ApiError && e.code === 'unknown_device') setError('这台手机还没有绑定');
      else if (e instanceof Error && e.name === 'NotAllowedError') setError('已取消');
      else setError('登录失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="auth">
      <div class="auth-card">
        <img class="auth-logo" src={appIcon} alt="" width={64} height={64} />
        <h1>herdr</h1>
        <p class="muted">{props.displayName}</p>
        <button class="btn pri" disabled={busy} onClick={login}>
          {busy ? '正在验证…' : '用 Face ID / 指纹登录'}
        </button>
        {error && <div class="error-text">{error}</div>}
        <a class="link" href="#/enroll">第一次使用？绑定这台手机</a>
      </div>
    </div>
  );
}
