// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { loadMath } from '../../src/web/math.js';
import { renderMarkdown } from '../../src/web/markdown.js';

describe('renderMarkdown', () => {
  it('sanitizes', () => {
    expect(renderMarkdown('<script>alert(1)</script>hi')).not.toContain('<script');
    const js = renderMarkdown('[x](javascript:alert(1))');
    expect(js).not.toContain('javascript:');
    expect(renderMarkdown('<img src=x onerror=alert(1)>')).not.toMatch(/<img|onerror/);
    expect(renderMarkdown('[d](data:text/html,abc)')).not.toContain('data:');
  });

  it('formats', () => {
    expect(renderMarkdown('**粗**')).toContain('<strong>粗</strong>');
    const link = renderMarkdown('[报告](https://example.com/r)');
    expect(link).toContain('href="https://example.com/r"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(link).toContain('target="_blank"');
    expect(renderMarkdown('`rm -rf dist`')).toContain('<code>rm -rf dist</code>');
  });

  it('renders inline and standalone TeX with both delimiter styles', async () => {
    await loadMath();
    const html = renderMarkdown([
      String.raw`**行内** $x_1^2$ 和 \(\sqrt{y}\)。`,
      '$$',
      String.raw`\begin{aligned} a &= \frac{1}{2} \\ b &= 3 \end{aligned}`,
      '$$',
      String.raw`\[z = x + y\]`,
      '公式之后',
    ].join('\n'));
    const message = document.createElement('div');
    message.innerHTML = html;
    expect(message.querySelectorAll('p math:not([display])')).toHaveLength(2);
    expect(message.querySelector('msubsup')).toBeTruthy();
    expect(message.querySelector('msqrt')).toBeTruthy();
    expect(message.querySelectorAll('math[display="block"]')).toHaveLength(2);
    expect(message.querySelectorAll('mtable mtr')).toHaveLength(2);
    expect(message.querySelector('mfrac')).toBeTruthy();
    expect(message.lastElementChild?.textContent).toBe('公式之后');
  });

  it('keeps code, escaped dollars, prices, and incomplete or invalid TeX readable', () => {
    const code = renderMarkdown(['`$x$`', '', '```sh', '$$y$$', String.raw`\(z\)`, '```'].join('\n'));
    expect(code).toContain('<code>$x$</code>');
    expect(code).toContain('$$y$$');
    expect(code).toContain(String.raw`\(z\)`);
    expect(code).not.toContain('<math');
    const text = renderMarkdown(String.raw`\$x\$，$5–$10，$\frac{x$，\(y`);
    expect(text).toContain(String.raw`$x$，$5–$10，$\frac{x$，\(y`);
    expect(text).not.toContain('<math');
  });

  it('keeps unsafe markup and TeX resource commands inert', () => {
    const html = renderMarkdown(String.raw`$\includegraphics{https://example.com/image.png}$

<math href="https://example.com/" style="color: red"><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml><mi>x</mi></math>`);
    expect(html).not.toMatch(/<img|<annotation-xml|\b(?:src|href|style|onerror)=/);
  });
});
