import { useEffect, useRef, useState } from 'preact/hooks';
import type { DirInfo, LaunchKind, LaunchOptions, SessionItem, SessionList, StartResponse, WorkspaceLaunchInfo } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { relativeTimeZh } from '../agents-view';
import { AgentIcon } from '../components/AgentIcon';
import { DirPicker, DirWarningBar, displayPath } from '../components/DirPicker';
import { ResumeSheet } from '../components/ResumeSheet';
import { setHandoff } from '../launch-handoff';
import { lastKind, lastTab, saveLastKind, saveLastTab } from '../launch-prefs';
import { agentHash, navigate } from '../router';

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
  const [sessions, setSessions] = useState<SessionList | null>(null);
  const [sessionError, setSessionError] = useState('');
  const [query, setQuery] = useState('');
  const [resuming, setResuming] = useState<SessionItem | null>(null);
  const loadedQuery = useRef<string | null>(null);
  const sessionRequest = useRef(0);

  useEffect(() => {
    Promise.all([api.workspaceLaunch(props.workspaceId), api.launchOptions()]).then(([i, o]) => {
      setInfo(i);
      setOptions(o);
      setDir(i.defaultDir);
      const last = lastKind();
      setKind(o.agents.some((a) => a.kind === last) ? last : o.agents[0]?.kind ?? null);
    }, (err) => setLoadError(launchErrorText(err)));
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
        (list) => { if (request === sessionRequest.current) setSessions(list); },
        (err) => { if (request === sessionRequest.current) setSessionError(launchErrorText(err)); },
      );
    };
    if (loadedQuery.current === null) {
      run();
      return;
    }
    const timer = setTimeout(run, 300);
    return () => clearTimeout(timer);
  }, [tab, query, props.workspaceId]);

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
    if (result.state === 'running') {
      navigate(agentHash(result.paneId));
      return;
    }
    setHandoff(result.paneId, { notice: `已在电脑上「${label}」工作区新开标签页`, draft: result.firstMessage === 'draft' ? draft : null });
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
      setError(launchErrorText(err));
      setBusy(false);
    }
  }

  async function resume(item: SessionItem) {
    const body: StartBody = { kind: item.agent, session: item.token };
    if (props.rootPaneId) body.rootPaneId = props.rootPaneId;
    await launch(body, null);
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
            <span class="t">{it.title}</span>
            <span class="p">{`${it.cwdName} · ${relativeTimeZh(it.lastActiveAt, now)}`}</span>
          </span>
          {it.runningPaneId
            ? <button type="button" class="act run" onClick={() => navigate(agentHash(it.runningPaneId!))}>运行中</button>
            : <button type="button" class="act" onClick={() => setResuming(it)}>恢复</button>}
        </div>
      ))}
    </div>
  );

  return (
    <div class="page launch">
      <div class="dh">
        <button class="back" aria-label="返回" onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div class="mid">
          <div class="t">新建 agent</div>
          {info && <div class="p">{`${label} 工作区`}</div>}
        </div>
      </div>
      <div class="seg">
        <button class={tab === 'resume' ? 'on' : ''} aria-pressed={tab === 'resume'} onClick={() => switchTab('resume')}>接着做</button>
        <button class={tab === 'new' ? 'on' : ''} aria-pressed={tab === 'new'} onClick={() => switchTab('new')}>新任务</button>
      </div>
      {loadError && <div class="launch-error">{loadError}</div>}

      {tab === 'new' && options && info && (
        <>
          <div class="sect">AGENT</div>
          {agents.length === 0 ? (
            <div class="note">没有检测到可用的 agent</div>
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
          <div class="sect">目录</div>
          {dir && (
            <div class="dir-row">
              <span class="mid">
                <span class="t">{displayPath(dir.path, home)}</span>
                <span class="p">{dir.path === info.defaultDir.path ? '这个工作区最常用的目录' : dir.name}</span>
              </span>
              <button type="button" class="chg" onClick={() => setPicker(true)}>更换 ›</button>
            </div>
          )}
          {dir && <DirWarningBar warning={dir.warning} />}
          <div class="sect">第一条消息（可不填）</div>
          <textarea
            class="field name-field first-message"
            rows={3}
            placeholder="启动后自动发给 agent…"
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          {error && <div class="launch-error">{error}</div>}
          {current && (
            <div class="launch-foot">
              <div class="where">{`▸ 在「${label}」工作区新开标签页`}</div>
              <button class="btn pri" disabled={busy || !dir} onClick={() => void startNew()}>
                {busy ? '正在启动…' : `启动 ${current.label}`}
              </button>
            </div>
          )}
        </>
      )}

      {tab === 'resume' && (
        <>
          <input
            class="field name-field search"
            placeholder="搜索标题或目录"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          {sessionError && <div class="launch-error">{sessionError}</div>}
          {!sessions && !sessionError && <div class="note">加载中…</div>}
          {sessions && here.length === 0 && other.length === 0 && <div class="note">最近 30 天没有可恢复的会话</div>}
          {here.length > 0 && (
            <>
              <div class="sect">这个工作区的目录</div>
              {sessionRows(here)}
            </>
          )}
          {other.length > 0 && (
            <>
              <div class="sect">其他目录</div>
              {sessionRows(other)}
            </>
          )}
        </>
      )}

      {picker && info && options && (
        <DirPicker
          title="更换目录"
          home={home}
          usedDirs={info.usedDirs}
          recentDirs={options.recentDirs.filter((d) => !usedPaths.has(d.path))}
          value={dir?.path ?? null}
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
          onConfirm={() => resume(resuming)}
          onOpenPane={(paneId) => navigate(agentHash(paneId))}
          onClose={() => setResuming(null)}
        />
      )}
    </div>
  );
}
