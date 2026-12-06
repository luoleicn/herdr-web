import { useEffect, useRef, useState } from 'preact/hooks';

const GESTURE_SLOP = 4;
const REFRESH_DISTANCE = 110;

type Status = 'idle' | 'pulling' | 'armed' | 'refreshing';

interface Pull {
  id: number;
  x: number;
  y: number;
  dragging: boolean;
  armed: boolean;
}

export function usePullToRefresh(onRefresh: () => void, enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>('idle');

  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) {
      setStatus('idle');
      return;
    }

    const doc = element.ownerDocument;
    const scrollTop = () => doc.scrollingElement?.scrollTop ?? doc.defaultView?.scrollY ?? 0;
    let pull: Pull | null = null;
    let refreshing = false;

    function cancel() {
      pull = null;
      if (!refreshing) setStatus('idle');
    }

    function start(event: TouchEvent) {
      cancel();
      const target = event.target;
      if (refreshing || scrollTop() > 0 || event.touches.length !== 1 ||
          (target instanceof Element && target.closest('.theme-options'))) return;
      const touch = event.touches[0]!;
      pull = { id: touch.identifier, x: touch.clientX, y: touch.clientY, dragging: false, armed: false };
    }

    function move(event: TouchEvent) {
      if (!pull) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch || touch.identifier !== pull.id) return cancel();
      const dx = Math.abs(touch.clientX - pull.x);
      const dy = touch.clientY - pull.y;

      if (!pull.dragging) {
        if (Math.max(dx, Math.abs(dy)) < GESTURE_SLOP) return;
        if (dy <= dx || scrollTop() > 0) return cancel();
        pull.dragging = true;
      }
      // Leave the rest of the gesture to the browser if it already owns the scroll.
      if (!event.cancelable) return cancel();
      event.preventDefault();
      pull.armed = dy >= REFRESH_DISTANCE && dy > dx;
      setStatus(pull.armed ? 'armed' : dy > 0 ? 'pulling' : 'idle');
    }

    function end(event: TouchEvent) {
      const current = pull;
      if (!current?.dragging) return cancel();
      if (event.cancelable) event.preventDefault();
      const touch = event.changedTouches[0];
      if (!current.armed || event.touches.length !== 0 || touch?.identifier !== current.id) return cancel();
      const dy = touch.clientY - current.y;
      if (dy < REFRESH_DISTANCE || dy <= Math.abs(touch.clientX - current.x)) return cancel();

      pull = null;
      refreshing = true;
      setStatus('refreshing');
      onRefresh();
    }

    element.addEventListener('touchstart', start, { passive: true });
    element.addEventListener('touchmove', move, { passive: false });
    element.addEventListener('touchend', end, { passive: false });
    element.addEventListener('touchcancel', cancel);
    return () => {
      element.removeEventListener('touchstart', start);
      element.removeEventListener('touchmove', move);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', cancel);
    };
  }, [onRefresh, enabled]);

  return { ref, status };
}
