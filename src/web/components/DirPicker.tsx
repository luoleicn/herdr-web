import { t, type MessageKey } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { DirInfo, DirListing, DirWarning } from '../../shared/types';
import { api, launchErrorText } from '../api';

/** 家目录下的路径显示成 ~/…，更短也不暴露用户名。 */
export function displayPath(path: string, home: string): string {
  if (!home) return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const WARNING_TEXT: Record<Exclude<DirWarning, null>, MessageKey> = {
  home: 'homeFolderWarning',
  root: 'rootFolderWarning',
  not_project: 'nonProjectWarning',
};

/** 选到范围很大的目录时的提醒，只提醒不拦。 */
export function DirWarningBar(props: { warning: DirWarning }) {
  return props.warning ? <div class="warn-bar">⚠ {t(WARNING_TEXT[props.warning])}</div> : null;
}

export type Taken = Map<string, { workspaceId: string; label: string }>;

const Folder = () => (
  <span class="fi">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
  </span>
);

/** 目录列表。已经被某个工作区用作主目录的标「已有工作区」，点它去那个工作区。 */
export function DirRows(props: {
  dirs: DirInfo[];
  home: string;
  value: string | null;
  taken?: Taken;
  onPick(dir: DirInfo): void;
  onTaken?(workspaceId: string): void;
}) {
  return (
    <div class="list tight">
      {props.dirs.map((d) => {
        const taken = props.taken?.get(d.path);
        const on = d.path === props.value;
        return (
          <button type="button" key={d.path} class={`dir-row${on ? ' on' : ''}`}
            onClick={() => (taken && props.onTaken ? props.onTaken(taken.workspaceId) : props.onPick(d))}>
            <Folder />
            <span class="mid">
              <span class="t">{d.name}{d.isGitRepo && <span class="git">git</span>}</span>
              <span class="p">{displayPath(d.path, props.home)}</span>
            </span>
            {taken ? <span class="taken">{t('existingWorkspace')}</span> : on ? <span class="check">✓</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** 选目录：先列这个工作区用过的、最近用过的，再逐级浏览。 */
export function DirPicker(props: {
  title: string;
  home: string;
  usedDirs?: DirInfo[];
  recentDirs: Array<DirInfo & { lastUsedAt: number }>;
  taken?: Taken;
  value: string | null;
  initialView?: 'list' | 'browse';
  /** 浏览远程机器上的目录；本机省略。 */
  machine?: string | null;
  onPick(dir: DirInfo): void;
  onTaken?(workspaceId: string): void;
  onClose(): void;
}) {
  const [view, setView] = useState<'list' | 'browse'>(props.initialView ?? 'list');
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  async function open(path?: string) {
    const req = ++requestRef.current;
    setError('');
    setLoading(true);
    try {
      const next = await api.dirs(path, props.machine);
      if (!mounted.current || req !== requestRef.current) return;
      setListing(next);
    } catch (err) {
      if (!mounted.current || req !== requestRef.current) return;
      setError(launchErrorText(err));
    } finally {
      if (mounted.current && req === requestRef.current) setLoading(false);
    }
  }

  function browse() {
    setView('browse');
    void open(undefined);
  }

  useEffect(() => {
    if (props.initialView === 'browse') void open(undefined);
  }, []);

  const back = view === 'browse' && props.initialView !== 'browse' ? () => setView('list') : props.onClose;
  const used = props.usedDirs ?? [];

  return (
    <div class="picker" role="dialog" aria-label={props.title}>
      <div class="dh">
        <button class="back" aria-label={t('back')} onClick={back}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div class="mid"><div class="t">{props.title}</div></div>
      </div>

      {view === 'list' ? (
        <>
          {used.length > 0 && (
            <>
              <div class="sect">{t('workspaceFolders')}</div>
              <DirRows dirs={used} home={props.home} value={props.value} taken={props.taken} onPick={props.onPick} onTaken={props.onTaken} />
            </>
          )}
          {props.recentDirs.length > 0 && (
            <>
              <div class="sect">{t('recent')}</div>
              <DirRows dirs={props.recentDirs} home={props.home} value={props.value} taken={props.taken} onPick={props.onPick} onTaken={props.onTaken} />
            </>
          )}
          <button type="button" class="more-link" onClick={browse}>{t('browseFolders')}</button>
        </>
      ) : (
        <>
          {listing && <div class="crumb">{displayPath(listing.path, props.home)}</div>}
          {error && <div class="launch-error">{error}</div>}
          {listing && (
            <div class="list tight">
              {listing.parent && (
                <button type="button" class="dir-row" disabled={loading} onClick={() => void open(listing.parent!)}>
                  <Folder />
                  <span class="mid"><span class="t">{t('parentFolder')}</span></span>
                </button>
              )}
              {listing.entries.map((e) => (
                <button type="button" key={e.path} class="dir-row" disabled={loading} onClick={() => void open(e.path)}>
                  <Folder />
                  <span class="mid"><span class="t">{e.name}{e.isGitRepo && <span class="git">git</span>}</span></span>
                  <span class="chev">›</span>
                </button>
              ))}
            </div>
          )}
          {listing?.truncated && <div class="note">{t('folderLimit')}</div>}
          {listing && (
            <div class="launch-foot">
              <DirWarningBar warning={listing.warning} />
              <button class="btn pri" disabled={loading} onClick={() => props.onPick({ path: listing.path, name: listing.name, isGitRepo: listing.isGitRepo, warning: listing.warning })}>
                {t('selectPath', { path: displayPath(listing.path, props.home) })}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
