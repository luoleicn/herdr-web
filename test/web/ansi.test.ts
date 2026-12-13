// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderAnsi } from '../../src/web/ansi.js';
import { codexInputVisible } from '../../src/shared/slash-command.js';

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

  it('handles ITU colon SGR subparameters without leaking raw escapes or misreading zero subparams', () => {
    const el = render('\x1b[1;4:3;38:2::12:34:56;58:2::255:0:0mCurly\x1b[4:0mPlainBold');
    const spans = [...el.querySelectorAll('span')];
    expect(el.textContent).toBe('CurlyPlainBold');
    expect(spans[0]!.style.color).toBe('rgb(12, 34, 56)');
    expect(spans[0]!.style.textDecoration).toBe('underline');
    expect(spans[0]!.style.fontWeight).toBe('700');
    // 4:0 disables underline without resetting bold (0) or color.
    expect(spans[1]!.style.textDecoration).toBe('');
    expect(spans[1]!.style.fontWeight).toBe('700');
    expect(spans[1]!.style.color).toBe('rgb(12, 34, 56)');
    expect(codexInputVisible('────────\n\x1b[38:2::120:120:120m› Ask Codex to do anything\x1b[0m\n────────')).toBe(true);
  });

  it('treats empty SGR parameters as reset (0)', () => {
    const el = render('\x1b[1mBold\x1b[;31mRedOnly');
    const spans = [...el.querySelectorAll('span')];
    expect(spans[0]!.style.fontWeight).toBe('700');
    expect(spans[1]!.style.fontWeight).toBe('');
    expect(spans[1]!.style.color).not.toBe('');
  });
});
