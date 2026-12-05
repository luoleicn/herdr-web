// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderAnsi } from '../../src/web/ansi.js';

function render(text: string): HTMLElement {
  const el = document.createElement('div');
  renderAnsi(text, el);
  return el;
}

describe('renderAnsi', () => {
  it('escapes html and colors text', () => {
    const el = render('<script>x</script>\x1b[31mred\x1b[0m');
    expect(el.innerHTML).toContain('&lt;script&gt;');
    expect(el.querySelector('script')).toBeNull();
    const red = [...el.querySelectorAll('span')].find((s) => s.textContent === 'red')!;
    expect(red).toBeTruthy();
    expect(red.style.color).not.toBe('');
  });

  it('handles truecolor, bold and reset', () => {
    const el = render('\x1b[1;38;2;10;20;30mA\x1b[22mB\x1b[0mC');
    const spans = [...el.querySelectorAll('span')];
    const a = spans.find((s) => s.textContent === 'A')!;
    expect(a.style.color).toBe('rgb(10, 20, 30)');
    expect(a.style.fontWeight).toBe('700');
    const b = spans.find((s) => s.textContent === 'B')!;
    expect(b.style.fontWeight).toBe('');
    expect(el.textContent).toBe('ABC');
  });

  it('strips non-SGR escape sequences', () => {
    const el = render('\x1b]0;title\x07\x1b[2Kline\x1b[?25l');
    expect(el.textContent).toBe('line');
  });

  it('replaces previous content', () => {
    const el = document.createElement('div');
    renderAnsi('one', el);
    renderAnsi('two', el);
    expect(el.textContent).toBe('two');
  });
});
