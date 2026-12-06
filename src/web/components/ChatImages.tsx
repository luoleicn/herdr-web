import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChatImage } from '../../shared/types';

function ImagePreview({ image, paneId }: { image: ChatImage; paneId: string }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [originalFailed, setOriginalFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const url = `/herdr/api/agents/${encodeURIComponent(paneId)}/images/${encodeURIComponent(image.id)}`;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
  }, [open]);

  return (
    <figure class="chat-image">
      <button type="button" class="image-trigger" aria-label={`打开原图：${image.label}`} onClick={() => {
        setOriginalFailed(false);
        setOpen(true);
      }}>
        {previewFailed ? <span class="image-unavailable">打开原图</span> : (
          <img class="image-preview" src={`${url}?preview=1`} alt={image.label} loading="lazy" decoding="async" onError={() => setPreviewFailed(true)} />
        )}
      </button>
      <figcaption>{image.label}</figcaption>
      {open && (
        <dialog ref={dialog} class="image-dialog" aria-label={image.label} onClose={() => setOpen(false)}>
          <div class="image-dialog-head">
            <span>{image.label}</span>
            <button class="btn sec" type="button" onClick={() => { dialog.current?.close?.(); setOpen(false); }}>关闭</button>
          </div>
          {originalFailed ? <div class="image-unavailable" role="status">图片暂不可用</div> : (
            <img class="image-original" src={url} alt={image.label} onError={() => setOriginalFailed(true)} />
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
