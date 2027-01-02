import { useLayoutEffect, useRef } from 'preact/hooks';

/** iOS 键盘会缩小可视区域并平移页面。缩放阅读时交还浏览器，避免抵消用户的缩放。 */
export function useIosViewport(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    const viewport = window.visualViewport;
    if (!enabled || !box || !viewport) return;
    let frame = 0;
    const reset = () => {
      box.style.removeProperty('--visible-top');
      box.style.removeProperty('--visible-height');
    };
    const update = () => {
      frame = 0;
      if (viewport.scale !== 1 || viewport.height <= 0) return reset();
      box.style.setProperty('--visible-top', Math.max(0, viewport.offsetTop) + 'px');
      box.style.setProperty('--visible-height', viewport.height + 'px');
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    update();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    return () => {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      if (frame) cancelAnimationFrame(frame);
      reset();
    };
  }, [enabled]);
  return ref;
}
