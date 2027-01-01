import { t } from '../locale';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChatImage } from '../../shared/types';

const MAX_PREVIEW_RETRIES = 2;

function ImagePreview({ image, paneId }: { image: ChatImage; paneId: string }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [originalFailed, setOriginalFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = image.toolImage ? t('toolImage') : image.label;
  const url = `/herdr/api/agents/${encodeURIComponent(paneId)}/images/${encodeURIComponent(image.id)}`;
  const previewUrl = attempt === 0 ? `${url}?preview=1` : `${url}?preview=1&r=${attempt}`;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
  }, [open]);

  // img 的 error 事件没有 HTTP 状态。仅在附件预览失败时探测一次，不重复下载原图。
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!image.attachment || !previewFailed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    void fetch(url, { method: 'HEAD', signal: controller.signal })
      .then((r) => { if (r.status === 410 && !controller.signal.aborted) setExpired(true); })
      .catch(() => {}).finally(() => clearTimeout(timer));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [image.attachment, previewFailed, url]);

  // 弱网或切后台导致的预览失败：网络恢复或回到前台时自动重试（最多 2 次），已过期的附件不再重试。
  useEffect(() => {
    if (!previewFailed || expired || attempt >= MAX_PREVIEW_RETRIES) return;
    const retry = () => {
      if (document.visibilityState === 'hidden') return;
      setPreviewFailed(false);
      setAttempt((n) => n + 1);
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [previewFailed, expired, attempt]);

  if (expired) {
    return (
      <figure class="chat-image">
        <span class="image-unavailable">{t('attachmentExpired')}</span>
        <figcaption>{label}</figcaption>
      </figure>
    );
  }

  return (
    <figure class="chat-image">
      <button type="button" class="image-trigger" aria-label={t('openNamedImage', { name: label })} onClick={() => {
        setOriginalFailed(false);
        setOpen(true);
      }}>
        {previewFailed ? <span class="image-unavailable">{t('openFullImage')}</span> : (
          <img class="image-preview" src={previewUrl} alt={label} loading="lazy" decoding="async" onError={() => setPreviewFailed(true)} />
        )}
      </button>
      <figcaption>{label}</figcaption>
      {open && (
        <dialog ref={dialog} class="image-dialog" aria-label={label} onClose={() => setOpen(false)}>
          <div class="image-dialog-head">
            <span>{label}</span>
            <button class="btn sec" type="button" onClick={() => { dialog.current?.close?.(); setOpen(false); }}>{t('close')}</button>
          </div>
          {originalFailed ? <div class="image-unavailable" role="status">{t('imageUnavailable')}</div> : (
            <img class="image-original" src={url} alt={label} onError={() => setOriginalFailed(true)} />
          )}
        </dialog>
      )}
    </figure>
  );
}

export function ChatImages({ images, paneId }: { images?: ChatImage[]; paneId: string }) {
  if (!images?.length) return null;
  return <div class="chat-images">{images.map((image) => <ImagePreview key={image.id} image={image} paneId={paneId} />)}</div>;
}
