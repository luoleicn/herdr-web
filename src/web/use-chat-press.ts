import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';

export type ChatActionOrigin =
  | { source: 'press'; x: number; y: number }
  | { source: 'header' | 'model'; button: HTMLButtonElement };

/** 回复段落占满整行。只量落点两侧的字，避免把行末空白也当作正文。 */
function onBlank(target: Element, { clientX: x, clientY: y }: Touch) {
  if (target.matches('.msgs')) return true;
  // 工具调用占满整行，旁边没有留白。轻点是展开，长按当作按在空白处。
  if (target.closest('.tool-head')) return true;
  if (!target.matches('.ai, .ai p, .ai li, .msgs > div.div') || target.closest('button, .tool, .compact')) return false;
  const doc = target.ownerDocument;
  const caret = doc.caretPositionFromPoint?.(x, y);
  const legacy = caret ? null : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? legacy?.startContainer;
  const offset = caret?.offset ?? legacy?.startOffset;
  if (!(node instanceof Text) || !target.contains(node) || offset === undefined) return false;
  const range = doc.createRange();
  range.setStart(node, Math.max(0, offset - 1));
  range.setEnd(node, Math.min(node.length, offset + 1));
  const rects = Array.from(range.getClientRects());
  return rects.length > 0 && !rects.some((r) => x >= r.left - 5 && x <= r.right + 5 && y >= r.top - 5 && y <= r.bottom + 5);
}

function preventSelection(event: Event) {
  event.preventDefault();
}

/** 只在空白处按住时拦截系统选词，滑动、松手或切换页面即恢复。 */
export function useChatPress(scope: string | null) {
  const [origin, setOrigin] = useState<ChatActionOrigin | null>(null);
  const hold = useRef<{ start: Touch; box: Element; timer: number; opened: boolean } | null>(null);

  const clearAutoSelection = useCallback(() => {
    const box = hold.current?.box;
    const selection = window.getSelection();
    if (box && selection && !selection.isCollapsed && box.contains(selection.anchorNode) && box.contains(selection.focusNode)) {
      selection.removeAllRanges();
    }
  }, []);

  function cancel() {
    if (!hold.current) return;
    const { box, timer } = hold.current;
    window.clearTimeout(timer);
    box.removeAttribute('data-blank-press');
    box.removeEventListener('selectstart', preventSelection, true);
    document.removeEventListener('selectionchange', clearAutoSelection);
    hold.current = null;
  }

  useLayoutEffect(() => {
    setOrigin(null);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      document.removeEventListener('visibilitychange', cancel);
      cancel();
    };
  }, [scope]);

  function start(e: TouchEvent) {
    cancel();
    if (!scope || origin || e.touches.length !== 1 || !(e.target instanceof Element)) return;
    const box = e.target.closest('.msgs');
    const first = e.touches[0]!;
    if (!box || window.getSelection()?.isCollapsed === false || !onBlank(e.target, first)) return;
    // iOS 可能在 500ms 之前选中最近的词。立即保护本次手势，不取消 touchstart，以保留原生滚动。
    box.setAttribute('data-blank-press', '');
    box.addEventListener('selectstart', preventSelection, true);
    document.addEventListener('selectionchange', clearAutoSelection);
    const timer = window.setTimeout(() => {
      clearAutoSelection();
      if (!hold.current || !box.isConnected || document.hidden || window.getSelection()?.isCollapsed === false) return cancel();
      hold.current.opened = true;
      setOrigin({ source: 'press', x: first.clientX, y: first.clientY });
    }, 500);
    hold.current = { start: first, box, timer, opened: false };
  }

  function move(e: TouchEvent) {
    const press = hold.current;
    if (!press || press.opened) return;
    const touch = e.touches[0];
    if (e.touches.length !== 1 || !touch || touch.identifier !== press.start.identifier ||
        Math.hypot(touch.clientX - press.start.clientX, touch.clientY - press.start.clientY) > 10) cancel();
  }

  return {
    enabled: !!scope,
    origin: scope ? origin : null,
    open(source: 'header' | 'model', button: HTMLButtonElement) {
      if (!scope) return;
      cancel();
      setOrigin({ source, button });
    },
    close: () => { cancel(); setOrigin(null); },
    handlers: {
      onTouchStart: start,
      onTouchMove: move,
      onTouchEnd: (e: TouchEvent) => {
        // 抬手不能触发刚弹出的按钮。
        if (hold.current?.opened && e.cancelable) e.preventDefault();
        cancel();
      },
      onTouchCancel: cancel,
      onScrollCapture: () => { if (!hold.current?.opened) cancel(); },
      onContextMenu: (e: MouseEvent) => {
        if (hold.current && e.target instanceof Node && hold.current.box.contains(e.target)) e.preventDefault();
      },
    },
  };
}
