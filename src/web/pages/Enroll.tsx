import { SettingsButton } from '../components/SettingsButton';
import { t, type MessageKey } from '../locale';
import { useState } from 'preact/hooks';
import { startRegistration } from '@simplewebauthn/browser';
import { api, ApiError, OfflineError } from '../api';
import appIcon from '../assets/herdr-web-icon.png';

const MESSAGES: Record<string, MessageKey> = {
  bad_code: 'badCode',
  code_locked: 'lockedCode',
  rate_limited: 'tooManyAttempts',
  verify_failed: 'verifyFailed',
};

export function Enroll(props: { onDone(): void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  async function enroll(e: Event) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { options, challengeId } = await api.enrollOptions(code, (name ?? '').trim() || t('myPhone'));
      const response = await startRegistration({ optionsJSON: options as never });
      await api.enrollVerify(code, challengeId, response);
      props.onDone();
    } catch (err) {
      if (err instanceof OfflineError) setError('offline');
      else if (err instanceof ApiError) setError(Object.hasOwn(MESSAGES, err.code) ? MESSAGES[err.code]! : 'pairFailed');
      else if (err instanceof Error && err.name === 'NotAllowedError') setError('cancelled');
      else setError('pairFailed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="auth">
      <div class="auth-actions"><SettingsButton /></div>
      <form class="auth-card" onSubmit={enroll}>
        <img class="auth-logo" src={appIcon} alt="" width={64} height={64} />
        <h1>{t('pairDevice')}</h1>
        <p class="muted">{t('pairHint')}</p>
        <input
          class="field code"
          placeholder="ABCD-EFGH"
          aria-label={t('pairCode')}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          value={code}
          onInput={(e) => setCode((e.target as HTMLInputElement).value)}
        />
        <input
          class="field"
          placeholder={t('deviceName')}
          aria-label={t('deviceName')}
          value={name ?? t('myPhone')}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        <button class="btn pri" type="submit" disabled={busy || code.trim().length < 8}>
          {busy ? t('pairing') : t('pairDevice')}
        </button>
        {error && <div class="error-text">{t(error)}</div>}
        <a class="link" href="#/">{t('backToSignIn')}</a>
      </form>
    </div>
  );
}
