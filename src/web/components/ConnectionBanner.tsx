import type { AgentsSnapshot } from '../../shared/types';
import type { LiveState } from '../live';

export function ConnectionBanner(props: {
  live: LiveState;
  herdr: AgentsSnapshot['herdr'] | null;
  displayName: string;
  onResume(): void;
}) {
  if (props.live === 'paused') {
    return (
      <button class="conn warn" onClick={props.onResume}>
        已暂停，点一下继续
      </button>
    );
  }
  if (props.live === 'offline') {
    return (
      <button class="conn bad" onClick={props.onResume}>
        电脑离线
      </button>
    );
  }
  if (props.herdr === 'incompatible') return <div class="conn bad">herdr 版本不兼容</div>;
  if (props.herdr === 'unavailable') return <div class="conn bad">herdr 没有运行</div>;
  if (props.live === 'open') return <div class="conn ok">{`${props.displayName} · 已连接`}</div>;
  return <div class="conn">连接中…</div>;
}
