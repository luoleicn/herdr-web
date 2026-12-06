import { SettingsButton } from '../components/SettingsButton';
import { t, type MessageKey } from '../locale';
import { useState } from 'preact/hooks';
import { startAuthentication } from '@simplewebauthn/browser';
import { api, ApiError, OfflineError } from '../api';
import appIcon from '../assets/herdr-web-icon.png';

export function Login(props: { displayName: string; onDone(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  async function login() {
    setBusy(true);
    setError(null);
    try {
      const { challengeId, options } = await api.loginOptions();
      const response = await startAuthentication({ optionsJSON: options as never });
      await api.loginVerify(challengeId, response);
      props.onDone();
    } catch (e) {
      if (e instanceof OfflineError) setError('offline');
      else if (e instanceof ApiError && e.code === 'rate_limited') setError('tooManyAttempts');
      else if (e instanceof ApiError && e.code === 'unknown_device') setError('unknownDevice');
      else if (e instanceof Error && e.name === 'NotAllowedError') setError('cancelled');
      else setError('signInFailed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="auth">
      <div class="auth-actions"><SettingsButton /></div>
      <div class="auth-card">
        <img class="auth-logo" src={appIcon} alt="" width={64} height={64} />
        <h1>herdr</h1>
        <p class="muted">{props.displayName}</p>
        <button class="btn pri" disabled={busy} onClick={login}>
          {busy ? t('verifying') : t('signIn')}
        </button>
        {error && <div class="error-text">{t(error)}</div>}
        <a class="link" href="#/enroll">{t('firstTime')}</a>
      </div>
    </div>
  );
}
