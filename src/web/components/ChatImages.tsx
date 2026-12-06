import { t } from '../locale';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChatImage } from '../../shared/types';

function ImagePreview({ image, paneId }: { image: ChatImage; paneId: string }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [originalFailed, setOriginalFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = image.toolImage ? t('toolImage') : image.label;
  const url = `/herdr/api/agents/${encodeURIComponent(paneId)}/images/${encodeURIComponent(image.id)}`;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
  }, [open]);

  // 发出去的附件被清理后不再有原图可看
  if (image.attachment && previewFailed) {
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
          <img class="image-preview" src={`${url}?preview=1`} alt={label} loading="lazy" decoding="async" onError={() => setPreviewFailed(true)} />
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
