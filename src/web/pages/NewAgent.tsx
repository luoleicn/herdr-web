import { t } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { DirInfo, LaunchKind, LaunchOptions, SessionItem, SessionList, StartResponse, WorkspaceLaunchInfo } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { relativeTime } from '../agents-view';
import { AgentIcon } from '../components/AgentIcon';
import { DirPicker, DirWarningBar, displayPath } from '../components/DirPicker';
import { ResumeSheet } from '../components/ResumeSheet';
import { setHandoff } from '../launch-handoff';
import { lastKind, lastTab, saveLastKind, saveLastTab } from '../launch-prefs';
import { agentHash, navigate } from '../router';
import { machineOf } from '../../shared/machines';

type StartBody = Parameters<typeof api.startAgent>[1];

/** 在某个工作区里新建 agent：「接着做」恢复以前的会话，「新任务」从头开始。 */
export function NewAgent(props: { workspaceId: string; rootPaneId: string | null }) {
  const [info, setInfo] = useState<WorkspaceLaunchInfo | null>(null);
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [loadError, setLoadError] = useState('');
  const [tab, setTab] = useState<'resume' | 'new'>(lastTab);
  const [kind, setKind] = useState<LaunchKind | null>(null);
  const [dir, setDir] = useState<DirInfo | null>(null);
  const [text, setText] = useState('');
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{ query: string; list: SessionList } | null>(null);
  const [sessionError, setSessionError] = useState('');
  const [query, setQuery] = useState('');
  const searching = !!query.trim();
  const sessions = results?.query === query.trim() ? results.list : null;
  const [resuming, setResuming] = useState<SessionItem | null>(null);
  const [sessionRetry, setSessionRetry] = useState(0);
  const loadedQuery = useRef<string | null>(null);
  const sessionRequest = useRef(0);
  const mounted = useRef(true);
  // 工作区在远程机器上时，目录、可用的 agent 和以前的会话都是那台机器上的
  const machine = machineOf(props.workspaceId);

  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    let active = true;
    Promise.all([api.workspaceLaunch(props.workspaceId), api.launchOptions(machine)]).then(([i, o]) => {
      if (!active) return;
      setInfo(i);
      setOptions(o);
      setDir(i.defaultDir);
      const last = lastKind();
      setKind(o.agents.some((a) => a.kind === last) ? last : o.agents[0]?.kind ?? null);
    }, (err) => { if (active) setLoadError(launchErrorText(err)); });
    return () => { active = false; };
  }, [props.workspaceId]);

  // 「接着做」：第一次立即加载；之后输入停止 300 ms 再到网关搜索
  useEffect(() => {
    if (tab !== 'resume') return;
    const q = query.trim();
    if (loadedQuery.current === q) return;
    const run = () => {
      loadedQuery.current = q;
      const request = ++sessionRequest.current;
      setSessionError('');
      api.sessions(props.workspaceId, q || undefined).then(
        (list) => { if (mounted.current && request === sessionRequest.current) setResults({ query: q, list }); },
        (err) => {
          if (mounted.current && request === sessionRequest.current) {
            loadedQuery.current = null;
            setSessionError(launchErrorText(err));
          }
        },
      );
    };
    if (loadedQuery.current === null) {
      run();
      return;
    }
    const timer = setTimeout(run, 300);
    return () => clearTimeout(timer);
  }, [tab, query, props.workspaceId, sessionRetry]);

  const home = options?.home ?? '';
  const label = info?.label ?? '';
  const agents = options?.agents ?? [];
  const current = agents.find((a) => a.kind === kind) ?? null;

  function switchTab(t: 'resume' | 'new') {
    setTab(t);
    saveLastTab(t);
  }

  async function launch(body: StartBody, draft: string | null) {
    const result: StartResponse = await api.startAgent(props.workspaceId, body);
    if (!mounted.current) return;
    if (result.state === 'running') {
      navigate(agentHash(result.paneId));
      return;
    }
    setHandoff(result.paneId, { notice: t('newTabOpened', { workspace: label }), draft: result.firstMessage === 'draft' ? draft : null });
    navigate(agentHash(result.paneId));
  }

  async function startNew() {
    if (!kind || !dir || busy) return;
    setBusy(true);
    setError('');
    saveLastKind(kind);
    const message = text.trim() ? text : null;
    const body: StartBody = { kind, cwd: dir.path };
    if (message) body.firstMessage = message;
    if (props.rootPaneId) body.rootPaneId = props.rootPaneId;
    try {
      await launch(body, message);
    } catch (err) {
      if (mounted.current) {
        setError(launchErrorText(err));
        setBusy(false);
      }
    }
  }

  async function resume(item: SessionItem) {
    if (busy) return;
    setBusy(true);
    const body: StartBody = { kind: item.agent, session: item.token };
    if (props.rootPaneId) body.rootPaneId = props.rootPaneId;
    try {
      await launch(body, null);
    } catch (err) {
      if (mounted.current) setBusy(false);
      throw err;
    }
  }

  const now = Date.now();
  const installed = new Set(agents.map((a) => a.kind));
  const visible = (items: SessionItem[]) => (options ? items.filter((i) => installed.has(i.agent)) : items);
  const here = visible(sessions?.here ?? []);
  const other = visible(sessions?.other ?? []);
  const usedPaths = new Set((info?.usedDirs ?? []).map((d) => d.path));

  const sessionRows = (items: SessionItem[]) => (
    <div class="list tight">
      {items.map((it) => (
        <div class="dir-row sess" key={it.token}>
          <AgentIcon kind={it.agent} />
          <span class="mid">
            <span class="t">{it.untitled ? t('untitledSession') : it.title}</span>
            <span class="p">{`${it.cwdName} · ${relativeTime(it.lastActiveAt, now)}`}</span>
          </span>
          {it.runningPaneId
            ? <button type="button" class="act run" disabled={busy} onClick={() => navigate(agentHash(it.runningPaneId!))}>{t('openRunning')}</button>
            : <button type="button" class="act" disabled={busy} onClick={() => setResuming(it)}>{t('resume')}</button>}
        </div>
      ))}
    </div>
  );

  return (
    <div class="page launch">
      <div class="dh">
        <button class="back" aria-label={t('back')} onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div class="mid">
          <div class="t">{t('newAgent')}</div>
          {info && <div class="p">{[t('workspaceLabel', { workspace: label }), machine].filter(Boolean).join(' · ')}</div>}
        </div>
      </div>
      <div class="seg">
        <button class={tab === 'resume' ? 'on' : ''} aria-pressed={tab === 'resume'} onClick={() => switchTab('resume')}>{t('resumeTab')}</button>
        <button class={tab === 'new' ? 'on' : ''} aria-pressed={tab === 'new'} onClick={() => switchTab('new')}>{t('newTask')}</button>
      </div>
      {loadError && <div class="launch-error">{loadError}</div>}

      {tab === 'new' && options && info && (
        <>
          <div class="sect">AGENT</div>
          {agents.length === 0 ? (
            <div class="note">{t('noDetectedAgents')}</div>
          ) : (
            <div class="achips">
              {agents.map((a) => (
                <button type="button" key={a.kind} class={`achip${a.kind === kind ? ' on' : ''}`} aria-pressed={a.kind === kind} onClick={() => setKind(a.kind)}>
                  <AgentIcon kind={a.kind} />
                  <span>{a.label}</span>
                </button>
              ))}
            </div>
          )}
          <div class="sect">{t('folder')}</div>
          {dir && (
            <div class="dir-row">
              <span class="mid">
                <span class="t">{displayPath(dir.path, home)}</span>
                <span class="p">{dir.path === info.defaultDir.path ? t('commonFolder') : dir.name}</span>
              </span>
              <button type="button" class="change" onClick={() => setPicker(true)}>{t('change')}</button>
            </div>
          )}
          {dir && <DirWarningBar warning={dir.warning} />}
          <div class="sect">{t('firstMessage')}</div>
          <textarea
            class="field name-field first-message"
            rows={3}
            placeholder={t('firstMessageHint')}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          {error && <div class="launch-error">{error}</div>}
          {current && (
            <div class="launch-foot">
              <div class="where">{t('newWorkspaceTab', { workspace: label })}</div>
              <button class="btn pri" disabled={busy || !dir} onClick={() => void startNew()}>
                {busy ? t('starting') : t('startAgent', { name: current.label })}
              </button>
            </div>
          )}
        </>
      )}

      {tab === 'resume' && (
        <>
          <input
            class="field name-field search"
            maxLength={100}
            placeholder={t('searchSessions')}
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          {sessionError && (
            <div class="launch-error">
              <span>{sessionError}</span>{' '}
              <button type="button" class="link" onClick={() => { loadedQuery.current = null; setSessionRetry((n) => n + 1); }}>
                {t('retryShort')}
              </button>
            </div>
          )}
          {(!sessions || !info || !options) && !sessionError && !loadError && <div class="note">{t('loading')}</div>}
          {sessions && info && options && (
            <>
              {here.length === 0 && other.length === 0 ? (
                <div class="note" role="status">
                  <div>{t(searching ? 'noSessionMatches' : sessions.truncated ? 'noAvailableSessions' : 'noSessions')}</div>
                  {sessions.truncated && <div>{t(searching ? 'limitedSearch' : 'limitedHistory')}</div>}
                </div>
              ) : sessions.truncated && <div class="note">{t('sessionLimit')}</div>}
              {here.length > 0 && (
                <>
                  <div class="sect">{t('sessionsHere')}</div>
                  {sessionRows(here)}
                </>
              )}
              {other.length > 0 && (
                <>
                  <div class="sect">{t('sessionsElsewhere')}</div>
                  {sessionRows(other)}
                </>
              )}
            </>
          )}
        </>
      )}

      {picker && info && options && (
        <DirPicker
          title={t('changeFolder')}
          home={home}
          usedDirs={info.usedDirs}
          recentDirs={options.recentDirs.filter((d) => !usedPaths.has(d.path))}
          value={dir?.path ?? null}
          machine={machine}
          onPick={(d) => {
            setDir(d);
            setPicker(false);
          }}
          onClose={() => setPicker(false)}
        />
      )}

      {resuming && (
        <ResumeSheet
          item={resuming}
          workspaceLabel={label}
          home={home}
          machine={machine}
          busy={busy}
          onConfirm={() => resume(resuming)}
          onOpenPane={(paneId) => navigate(agentHash(paneId))}
          onClose={() => { if (!busy) setResuming(null); }}
        />
      )}
    </div>
  );
}
