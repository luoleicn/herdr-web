import { useState } from 'preact/hooks';
import { startRegistration } from '@simplewebauthn/browser';
import { api, ApiError, OfflineError } from '../api';
import appIcon from '../assets/herdr-web-icon.png';

const MESSAGES: Record<string, string> = {
  bad_code: '绑定码不对',
  code_locked: '绑定码已作废，请在电脑上重新生成',
  rate_limited: '尝试太频繁，请稍后再试',
  verify_failed: '验证失败，请重试',
};

export function Enroll(props: { onDone(): void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('我的手机');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function enroll(e: Event) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { options, challengeId } = await api.enrollOptions(code, name);
      const response = await startRegistration({ optionsJSON: options as never });
      await api.enrollVerify(code, challengeId, response);
      props.onDone();
    } catch (err) {
      if (err instanceof OfflineError) setError('电脑离线');
      else if (err instanceof ApiError) setError(MESSAGES[err.code] ?? '绑定失败，请重试');
      else if (err instanceof Error && err.name === 'NotAllowedError') setError('已取消');
      else setError('绑定失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="auth">
      <form class="auth-card" onSubmit={enroll}>
        <img class="auth-logo" src={appIcon} alt="" width={64} height={64} />
        <h1>绑定这台手机</h1>
        <p class="muted">在电脑上运行 herdr-web enroll 获取绑定码</p>
        <input
          class="field code"
          placeholder="ABCD-EFGH"
          autoComplete="one-time-code"
          autoCapitalize="characters"
          value={code}
          onInput={(e) => setCode((e.target as HTMLInputElement).value)}
        />
        <input
          class="field"
          placeholder="设备名"
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        <button class="btn pri" type="submit" disabled={busy || code.trim().length < 8}>
          {busy ? '正在绑定…' : '绑定这台手机'}
        </button>
        {error && <div class="error-text">{error}</div>}
        <a class="link" href="#/">返回登录</a>
      </form>
    </div>
  );
}
