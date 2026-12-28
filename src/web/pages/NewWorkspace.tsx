import { t } from '../locale';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DirInfo, LaunchOptions } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { DirPicker, DirRows, DirWarningBar, type Taken } from '../components/DirPicker';
import { navigate, newAgentHash } from '../router';
import { snapshot } from '../state';

/** 首页右上角「＋」：选目录、起名字，在电脑上新建一个工作区（不抢焦点）。 */
export function NewWorkspace() {
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [loadError, setLoadError] = useState('');
  const [dir, setDir] = useState<DirInfo | null>(null);
  const [name, setName] = useState('');
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState<'continue' | 'only' | null>(null);
  const [error, setError] = useState('');
  const [picker, setPicker] = useState(false);
  // 配置了远程机器时可以选在哪台机器上建；null 是本机
  const [machine, setMachine] = useState<string | null>(null);
  const machines = snapshot.value?.machines ?? [];
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    let active = true;
    api.launchOptions(machine).then(
      (o) => { if (active) setOptions(o); },
      (err) => { if (active) setLoadError(launchErrorText(err)); },
    );
    return () => { active = false; };
  }, [machine]);

  /** 换机器后目录要重新选：两台机器上的路径不通用。 */
  function chooseMachine(next: string | null) {
    if (next === machine || busy) return;
    setMachine(next);
    setOptions(null);
    setLoadError('');
    setDir(null);
    setError('');
    setPicker(false);
    if (!edited) setName('');
  }

  const taken: Taken = useMemo(() => new Map((options?.workspaces ?? [])
    .filter((w) => w.mainDir)
    .map((w) => [w.mainDir!, { workspaceId: w.workspaceId, label: w.label }])), [options]);

  const home = options?.home ?? '';
  const recent = options?.recentDirs ?? [];
  const shown = dir && !recent.some((r) => r.path === dir.path) ? [dir, ...recent] : recent;

  function pick(d: DirInfo) {
    setDir(d);
    if (!edited) setName(d.name);
    setPicker(false);
    setError('');
  }

  async function create(mode: 'continue' | 'only') {
    if (!dir || !name.trim() || busy) return;
    setBusy(mode);
    setError('');
    try {
      const created = await api.createWorkspace(dir.path, name.trim(), machine);
      if (!mounted.current) return;
      navigate(mode === 'continue' ? newAgentHash(created.workspaceId, created.rootPaneId) : '#/');
    } catch (err) {
      if (mounted.current) {
        setError(launchErrorText(err));
        setBusy(null);
      }
    }
  }

  const disabled = !dir || !name.trim() || busy !== null;

  return (
    <div class="page launch">
      <div class="dh">
        <button class="back" aria-label={t('back')} onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div class="mid"><div class="t">{t('newWorkspace')}</div></div>
      </div>

      {machines.length > 0 && (
        <>
          <div class="sect">{t('machine')}</div>
          <div class="seg">
            <button type="button" class={machine === null ? 'on' : ''} aria-pressed={machine === null} onClick={() => chooseMachine(null)}>
              {t('thisComputer')}
            </button>
            {machines.map((m) => (
              <button type="button" key={m.name} class={machine === m.name ? 'on' : ''} aria-pressed={machine === m.name}
                disabled={m.state !== 'ok'} onClick={() => chooseMachine(m.name)}>
                {m.name}
              </button>
            ))}
          </div>
        </>
      )}

      <div class="sect">{t('recentFolders')}</div>
      {!options && !loadError && <div class="note">{t('loading')}</div>}
      {loadError && <div class="launch-error">{loadError}</div>}
      {options && (
        <DirRows dirs={shown} home={home} value={dir?.path ?? null} taken={taken} onPick={pick} onTaken={(id) => navigate(newAgentHash(id))} />
      )}
      {options && <button type="button" class="more-link" onClick={() => setPicker(true)}>{t('browseFolders')}</button>}
      {dir && <DirWarningBar warning={dir.warning} />}

      <div class="sect">{t('name')}</div>
      <input
        class="field name-field"
        aria-label={t('name')}
        maxLength={40}
        value={name}
        onInput={(e) => {
          setName((e.target as HTMLInputElement).value);
          setEdited(true);
        }}
      />
      {error && <div class="launch-error">{error}</div>}

      <div class="launch-foot">
        <div class="where">{t('createWorkspaceHint')}</div>
        <button class="btn pri" disabled={disabled} onClick={() => void create('continue')}>
          {busy === 'continue' ? t('creating') : t('createAndAdd')}
        </button>
        <button class="btn sec" disabled={disabled} onClick={() => void create('only')}>
          {busy === 'only' ? t('creating') : t('createOnly')}
        </button>
      </div>

      {picker && options && (
        <DirPicker
          title={t('chooseFolder')}
          home={home}
          recentDirs={recent}
          taken={taken}
          value={dir?.path ?? null}
          initialView="browse"
          machine={machine}
          onPick={pick}
          onTaken={(id) => navigate(newAgentHash(id))}
          onClose={() => setPicker(false)}
        />
      )}
    </div>
  );
}
