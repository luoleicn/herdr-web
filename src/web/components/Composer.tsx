import { t } from '../locale';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { agentTargetError, ApiError, AuthError, isStaleAgentError, type UploadOptions, type Uploaded } from '../api';
import { slashCommand } from '../../shared/slash-command';
import { AttachmentEmpty, AttachmentTooLarge, MAX_ATTACHMENTS, prepareAttachment, type PreparedAttachment } from '../attachments';
import { loadDraft, saveDraft } from '../drafts';
import { SendButton } from './SendButton';
import { skinPreference } from '../theme';

// 网关同时只收两个上传，多出来的在手机上排队
const PARALLEL_UPLOADS = 2;
const DOUBLE_TAP_MS = 400;

function errorText(e: unknown): string {
  if (e instanceof ApiError && e.code === 'agent_blocked') return t('agentBlocked');
  if (e instanceof ApiError && e.code === 'not_agent_pane') return t('agentGone');
  if (e instanceof ApiError && e.code === 'herdr_unavailable') return t('herdrNotSent');
  if (e instanceof ApiError && e.code === 'agent_not_ready') return t('agentNotReady');
  if (e instanceof ApiError && e.code === 'attachment_expired') return t('attachmentGone');
  return agentTargetError(e) ?? t('sendFailed');
}

function uploadErrorText(e: unknown, name: string): string {
  if (e instanceof ApiError && e.code === 'too_large') return t('attachmentTooLarge', { name });
  if (e instanceof ApiError && e.code === 'not_image') return t('attachmentNotImage', { name });
  return t('uploadFailed', { name });
}

function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Pending extends PreparedAttachment {
  key: string;
  preview: string | null;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'failed';
  id?: string;
  controller?: AbortController;
}

let nextKey = 0;

export function Composer(props: {
  placeholder: string;
  working: boolean;
  disabled?: boolean;
  /** agent 给出的下一句建议。输入框空着时代替提示文字，点发送键先填进来，再点一次才发出。 */
  suggestion?: string;
  /** 有附件时第二个参数是附件 id；只有附件时文字可以为空。 */
  onSend(text: string, attachments?: string[]): Promise<void>;
  onInterrupt(): Promise<void>;
  onReconfirm?(): void;
  /** 打开时输入框里的内容（例如启动时没发出去的第一条消息）。 */
  initialText?: string;
  /** 用过 initialText 后调用一次，调用方据此清掉它，输入框重新挂载时不会再出现。 */
  onInitialTextUsed?(): void;
  /** 有它才把没发出的文字存在这台手机上：确认卡片、换页或页面被回收后回来还在。 */
  draftKey?: string;
  /** 从「改动」页放进来的文字，接在已输入的内容后面；n 变了才再放一次。 */
  insert?: { text: string; n: number };
  /** 放进去后调用一次，调用方据此清掉 insert，输入框重新挂载时不会再放。 */
  onInserted?(): void;
  /** 有它才显示加号：把文件交给网关保存，返回附件 id。 */
  onUpload?(blob: Blob, opts: UploadOptions): Promise<Uploaded>;
  /** 切换主/侧对话会重挂输入框，提示页面先保护未发送的附件。 */
  onAttachmentsChange?(present: boolean): void;
  /** 上传前处理文件（压缩图片、检查大小）；测试可以替换。 */
  prepareFile?(file: File): Promise<PreparedAttachment>;
}) {
  const [text, setText] = useState(() => props.initialText ?? (props.draftKey ? loadDraft(props.draftKey) : ''));
  useEffect(() => {
    if (props.initialText) props.onInitialTextUsed?.();
  }, []);
  const revision = useRef(0);
  useLayoutEffect(() => {
    revision.current++;
    if (props.draftKey) saveDraft(props.draftKey, text);
  }, [text]);
  useEffect(() => {
    const add = props.insert?.text;
    if (!add) return;
    append(add);
    props.onInserted?.();
    setTimeout(() => {
      grow();
      ref.current?.focus();
    }, 0);
  }, [props.insert?.n]);
  /** 接在已输入的内容后面。 */
  function append(add: string) {
    setText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${add}` : add));
  }
  const [busy, setBusy] = useState(false);
  // 发出后到 agent 开始运行之间，旧建议还会留一会儿，不再显示
  const [passed, setPassed] = useState<string>();
  useEffect(() => { if (!props.suggestion) setPassed(undefined); }, [props.suggestion]);
  const filledAt = useRef(-Infinity);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [items, setItems] = useState<Pending[]>([]);
  // 上传回调里要读最新的列表，状态之外再放一份
  const itemsRef = useRef<Pending[]>([]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const slash = text.trimStart().startsWith('/');
  const [preparing, setPreparing] = useState(false);
  const hasAttachments = preparing || items.length > 0;
  useLayoutEffect(() => {
    props.onAttachmentsChange?.(hasAttachments);
  }, [hasAttachments, props.onAttachmentsChange]);
  const mounted = useRef(true);
  const uploading = preparing || items.some((item) => item.status !== 'done');
  const offer = text || hasAttachments || busy || props.working || props.disabled || props.suggestion === passed ? undefined : props.suggestion;
  const detached = skinPreference.value === 'ios';
  const inlineOffer = detached ? undefined : offer;

  // 恢复长草稿或横竖屏切换后重新量行高，不让自己的高度变化反复触发测量。
  useLayoutEffect(() => {
    const field = ref.current;
    if (!detached || !field) return;
    if (field.value) grow();
    if (typeof ResizeObserver === 'undefined') return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!field.clientWidth || width === field.clientWidth) return;
      width = field.clientWidth;
      grow();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [detached]);

  function fillSuggestion() {
    if (!offer) return;
    filledAt.current = performance.now();
    setText(offer);
    setTimeout(grow, 0);
  }

  useLayoutEffect(() => () => {
    mounted.current = false;
    for (const item of itemsRef.current) release(item);
    itemsRef.current = [];
  }, []);

  function release(item: Pending) {
    item.controller?.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
  }

  function update(next: Pending[]) {
    itemsRef.current = next;
    setItems(next);
  }

  function patch(key: string, change: Partial<Pending>) {
    if (!itemsRef.current.some((item) => item.key === key)) return;
    update(itemsRef.current.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }

  function pump() {
    let active = itemsRef.current.filter((item) => item.status === 'uploading').length;
    for (const item of itemsRef.current) {
      if (active >= PARALLEL_UPLOADS) break;
      if (item.status !== 'queued') continue;
      active++;
      start(item);
    }
  }

  function start(item: Pending) {
    const controller = new AbortController();
    patch(item.key, { status: 'uploading', progress: 0, controller });
    props.onUpload!(item.blob, {
      name: item.name, kind: item.kind, signal: controller.signal,
      onProgress: (fraction) => patch(item.key, { progress: fraction }),
    }).then(
      (saved) => patch(item.key, { status: 'done', progress: 1, id: saved.id, controller: undefined }),
      (err) => {
        if (controller.signal.aborted) return;
        patch(item.key, { status: 'failed', controller: undefined });
        if (!(err instanceof AuthError)) setError(uploadErrorText(err, item.name));
      },
    ).finally(pump);
  }

  async function addFiles(files: File[]) {
    if (!props.onUpload || !files.length || preparing || busy) return;
    setPreparing(true);
    try {
      await prepareFiles(files);
    } finally {
      if (mounted.current) setPreparing(false);
    }
  }

  async function prepareFiles(files: File[]) {
    setError('');
    for (const file of files) {
      if (itemsRef.current.length >= MAX_ATTACHMENTS) {
        setError(t('tooManyAttachments', { max: MAX_ATTACHMENTS }));
        break;
      }
      let prepared: PreparedAttachment;
      try {
        prepared = await (props.prepareFile ?? prepareAttachment)(file);
      } catch (err) {
        if (!mounted.current) return;
        if (err instanceof AttachmentEmpty) setError(t('attachmentEmpty', { name: err.fileName }));
        else if (err instanceof AttachmentTooLarge) setError(t('attachmentTooLarge', { name: err.fileName }));
        else setError(t('uploadFailed', { name: file.name || 'file' }));
        continue;
      }
      if (!mounted.current) return;
      if (itemsRef.current.length >= MAX_ATTACHMENTS) {
        setError(t('tooManyAttachments', { max: MAX_ATTACHMENTS }));
        break;
      }
      const preview = prepared.kind === 'image' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(prepared.blob) : null;
      update([...itemsRef.current, { ...prepared, key: `a${nextKey++}`, preview, progress: 0, status: 'queued' }]);
      pump();
    }
  }

  function remove(key: string) {
    const item = itemsRef.current.find((i) => i.key === key);
    if (!item) return;
    release(item);
    update(itemsRef.current.filter((i) => i.key !== key));
    pump();
  }

  function retry(key: string) {
    setError('');
    patch(key, { status: 'queued', progress: 0 });
    pump();
  }

  function grow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  async function send() {
    const sentRevision = revision.current;
    const typed = text.trim();
    const attached = itemsRef.current;
    if ((!typed && !attached.length) || busy || props.disabled || uploading) return;
    if (attached.length && typed.startsWith('/')) {
      setError(t('commandNoAttachments'));
      return;
    }
    setBusy(true);
    setError('');
    setStale(false);
    try {
      if (attached.length) await props.onSend(typed, attached.map((item) => item.id!));
      else await props.onSend(typed);
      // 弱网回执可能晚于下一次编辑，甚至晚于另一个输入框的挂载。
      setPassed(props.suggestion);
      if (revision.current === sentRevision) {
        if (props.draftKey && loadDraft(props.draftKey) === text) saveDraft(props.draftKey, '');
        if (mounted.current) setText('');
        if (ref.current) ref.current.style.height = 'auto';
      }
      if (mounted.current) {
        for (const item of attached) release(item);
        update(itemsRef.current.filter((item) => !attached.includes(item)));
      }
    } catch (e) {
      setError(errorText(e));
      setStale(isStaleAgentError(e));
    } finally {
      setBusy(false);
    }
  }

  async function interrupt() {
    setError('');
    setStale(false);
    try {
      await props.onInterrupt();
    } catch (e) {
      setError(errorText(e));
      setStale(isStaleAgentError(e));
    }
  }

  return (
    <div class="comp-wrap">
      {error ? (
        <div key="comp-error" class="comp-error" role="alert">
          <span>{error}</span>
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      ) : null}
      {items.length > 0 && (
        <div key="comp-attachments" class="attach-bar">
          {items.map((item) => (
            <div key={item.key} class={`attach-item ${item.status}${item.preview ? ' image' : ''}`}>
              {item.preview
                ? <img class="attach-thumb" src={item.preview} alt={item.name} />
                : <span class="attach-icon" aria-hidden="true">📄</span>}
              {!item.preview && <span class="attach-name">{item.name}</span>}
              {item.status === 'uploading' && <span class="attach-meta">{`${Math.round(item.progress * 100)}%`}</span>}
              {item.status === 'queued' && <span class="attach-meta">{t('attachmentQueued')}</span>}
              {item.status === 'done' && !item.preview && <span class="attach-meta">{sizeText(item.blob.size)}</span>}
              {item.status === 'failed' && (
                <button type="button" class="attach-retry" aria-label={t('retryUpload', { name: item.name })} onClick={() => retry(item.key)}>
                  {t('retryShort')}
                </button>
              )}
              <button type="button" class="attach-remove" disabled={busy} aria-label={t('removeAttachment', { name: item.name })} onClick={() => remove(item.key)}>×</button>
            </div>
          ))}
        </div>
      )}
      {detached && offer && (
        <button type="button" class="suggestion-chip" onClick={fillSuggestion} aria-label={t('useSuggestion', { text: offer })}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 18 6 6M6 16V6h10" />
          </svg>
          <span>{offer}</span>
        </button>
      )}
      <div key="comp-input" class="comp">
        {props.onUpload && (
          <>
            {/* agent 运行时这个位置留给「中断」；已经加上的附件照常上传和发送 */}
            {!props.working && (
              <button
                type="button"
                class="attach-btn"
                aria-label={t('addAttachment')}
                disabled={busy || preparing || props.disabled || items.length >= MAX_ATTACHMENTS}
                onClick={() => fileInput.current?.click()}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            )}
            {/* 选择器一直挂着：点了加号后 agent 才开始运行，选好的文件也不会丢 */}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const input = e.currentTarget;
                const files = Array.from(input.files ?? []);
                input.value = '';
                void addFiles(files);
              }}
            />
          </>
        )}
        {props.working && (
          <button class="stop" disabled={props.disabled} onClick={() => void interrupt()}>
            ■ {t('stop')}
          </button>
        )}
        <div class="field-box">
          <textarea
            ref={ref}
            class={`field-in${inlineOffer ? ' offered' : ''}`}
            rows={1}
            placeholder={inlineOffer ?? props.placeholder}
            autoCapitalize={slash ? 'off' : undefined}
            autoCorrect={slash ? 'off' : undefined}
            value={text}
            onInput={(e) => {
              setText((e.target as HTMLTextAreaElement).value);
              grow();
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (!files.length || !props.onUpload) return;
              e.preventDefault();
              void addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing && (e.metaKey || e.ctrlKey || (!e.shiftKey && slashCommand(text)))) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {/* 多行输入框的提示文字过长时不能显示省略号，所以建议另放一层；提示文字仍留给读屏 */}
          {inlineOffer && <span class="offer" aria-hidden="true">{inlineOffer}</span>}
        </div>
        <SendButton
          disabled={busy || props.disabled === true || uploading || (!text.trim() && !items.length)}
          suggestion={inlineOffer}
          onSuggestion={fillSuggestion}
          onSend={() => {
            // 填入建议时不小心连点两下，第二下不算发送
            if (performance.now() - filledAt.current > DOUBLE_TAP_MS) void send();
          }}
          onPhrase={(phrase) => {
            append(phrase);
            // 不主动聚焦：手机上会弹出键盘，而接下来多半是直接点发送
            setTimeout(grow, 0);
          }}
        />
      </div>
    </div>
  );
}
