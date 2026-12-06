import { t } from '../locale';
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
        {t('paused')}
      </button>
    );
  }
  if (props.live === 'offline') {
    return (
      <button class="conn bad" onClick={props.onResume}>
        {t('offline')}
      </button>
    );
  }
  if (props.herdr === 'incompatible') return <div class="conn bad">{t('incompatible')}</div>;
  if (props.herdr === 'unavailable') return <div class="conn bad">{t('notRunning')}</div>;
  if (props.live === 'open') return <div class="conn ok">{[props.displayName, t('connected')].filter(Boolean).join(' · ')}</div>;
  return <div class="conn">{t('connecting')}</div>;
}
