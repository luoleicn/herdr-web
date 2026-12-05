// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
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
});
