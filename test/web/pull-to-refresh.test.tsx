// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePullToRefresh } from '../../src/web/use-pull-to-refresh.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Fixture(props: { onRefresh(): void; enabled?: boolean }) {
  const { ref, status } = usePullToRefresh(props.onRefresh, props.enabled ?? true);
  return <div ref={ref} role="status">{status}</div>;
}

const point = (clientX: number, clientY: number, identifier = 1) => ({ clientX, clientY, identifier });

function emit(target: HTMLElement, type: string, touches: ReturnType<typeof point>[], changedTouches = touches) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
  fireEvent(target, event);
  return event;
}

describe('homepage pull to refresh', () => {
  it('refreshes once on release after crossing the threshold', () => {
    const refresh = vi.fn();
    const page = render(<Fixture onRefresh={refresh} />);
    const target = page.getByRole('status');
    emit(target, 'touchstart', [point(120, 60)]);
    expect(emit(target, 'touchmove', [point(120, 160)]).defaultPrevented).toBe(true);
    expect(target.textContent).toBe('pulling');
    emit(target, 'touchend', [], [point(120, 160)]);
    expect(target.textContent).toBe('idle');
    expect(refresh).not.toHaveBeenCalled();

    emit(target, 'touchstart', [point(120, 60)]);
    emit(target, 'touchmove', [point(125, 170)]);
    expect(target.textContent).toBe('armed');
    expect(refresh).not.toHaveBeenCalled();
    expect(emit(target, 'touchend', [], [point(125, 170)]).defaultPrevented).toBe(true);
    expect(target.textContent).toBe('refreshing');
    emit(target, 'touchstart', [point(120, 60)]);
    emit(target, 'touchmove', [point(120, 170)]);
    emit(target, 'touchend', [], [point(120, 170)]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('cancels when the pull retreats, another finger joins, or the browser cancels it', () => {
    const refresh = vi.fn();
    const target = render(<Fixture onRefresh={refresh} />).getByRole('status');
    for (const action of ['retract', 'multitouch', 'cancel']) {
      emit(target, 'touchstart', [point(100, 40)]);
      emit(target, 'touchmove', [point(100, 150)]);
      expect(target.textContent).toBe('armed');
      if (action === 'retract') {
        emit(target, 'touchmove', [point(100, 63)]);
        emit(target, 'touchend', [], [point(100, 63)]);
      } else if (action === 'multitouch') {
        emit(target, 'touchstart', [point(100, 150), point(200, 140, 2)]);
        emit(target, 'touchend', [], [point(100, 150)]);
      } else {
        emit(target, 'touchcancel', []);
        emit(target, 'touchend', [], [point(100, 150)]);
      }
      expect(target.textContent).toBe('idle');
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it('leaves taps, horizontal swipes and scrolling from below the top alone', () => {
    const refresh = vi.fn();
    const target = render(<Fixture onRefresh={refresh} />).getByRole('status');
    emit(target, 'touchstart', [point(100, 40)]);
    expect(emit(target, 'touchend', [], [point(100, 40)]).defaultPrevented).toBe(false);
    for (const [from, to, scrollY] of [
      [point(100, 40), point(220, 70), 0],
      [point(100, 160), point(100, 45), 0],
      [point(100, 40), point(100, 160), 150],
    ] as const) {
      vi.stubGlobal('scrollY', scrollY);
      emit(target, 'touchstart', [from]);
      expect(emit(target, 'touchmove', [to]).defaultPrevented).toBe(false);
      emit(target, 'touchend', [], [to]);
      expect(target.textContent).toBe('idle');
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it('resets and releases the gesture when the home menu disables it', () => {
    const refresh = vi.fn();
    const page = render(<Fixture onRefresh={refresh} />);
    const target = page.getByRole('status');
    emit(target, 'touchstart', [point(100, 40)]);
    emit(target, 'touchmove', [point(100, 150)]);
    page.rerender(<Fixture onRefresh={refresh} enabled={false} />);
    expect(target.textContent).toBe('idle');
    expect(emit(target, 'touchend', [], [point(100, 150)]).defaultPrevented).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });
});
