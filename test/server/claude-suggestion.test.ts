import { describe, expect, it } from 'vitest';
import { readClaudeSuggestion } from '../../src/server/agents/claude-suggestion.js';

const E = '\x1b[';
const rule = `${E}0m${E}38;2;136;136;136m${'─'.repeat(60)}${E}0m`;
const dim = (text: string) => `${E}0m${E}2m${text}${E}0m`;
const screen = (input: string[], above: string[] = ['● 改好了。', '', '✻ Crunched for 1m 13s']) => [
  ...above, rule, ...input, rule,
  `  ${E}0m${E}2m${E}38;2;168;168;168m5h --${E}0m`, `  ${E}38;2;255;193;7m⏵⏵ auto mode on${E}0m`,
].join('\r\n');

describe('Claude 的下一句建议', () => {
  it('读出输入框里的暗色文字', () => {
    expect(readClaudeSuggestion(screen([`❯ ${dim('运行一下测试')}`]))).toBe('运行一下测试');
    expect(readClaudeSuggestion(screen([`❯ ${E}2m${E}38;2;168;168;168mrun the tests${E}22m`]))).toBe('run the tests');
  });

  it('光标停在第一个字上时也完整', () => {
    expect(readClaudeSuggestion(screen([`❯ ${E}7m运${E}27m${dim('行一下测试')}`]))).toBe('运行一下测试');
  });

  it('折行时接起来：英文补空格，中文不补', () => {
    expect(readClaudeSuggestion(screen([`❯ ${E}2mrun the unit`, `  tests again${E}0m`]))).toBe('run the unit tests again');
    expect(readClaudeSuggestion(screen([`❯ ${dim('把刚才的改动')}`, `  ${dim('提交推送')}`]))).toBe('把刚才的改动提交推送');
  });

  it('空输入框、草稿和固定提示都不算', () => {
    expect(readClaudeSuggestion(screen(['❯ ']))).toBeNull();
    expect(readClaudeSuggestion(screen(['❯ 先别动配置']))).toBeNull();
    expect(readClaudeSuggestion(screen([`❯ ${E}7m好${E}27m`]))).toBeNull();
    expect(readClaudeSuggestion(screen([`❯ 先别${dim('动配置')}`]))).toBeNull();
    // 真彩色和 256 色参数里的 2 不是暗色
    expect(readClaudeSuggestion(screen([`❯ ${E}38;2;2;2;2m草稿${E}0m`]))).toBeNull();
    expect(readClaudeSuggestion(screen([`❯ ${E}38;5;2m草稿${E}0m`]))).toBeNull();
    expect(readClaudeSuggestion(screen([`❯ ${dim('Try "fix lint errors"')}`]))).toBeNull();
  });

  it('不是输入框的暗色文字不读', () => {
    expect(readClaudeSuggestion('')).toBeNull();
    expect(readClaudeSuggestion(`❯ ${dim('没有边线')}`)).toBeNull();
    expect(readClaudeSuggestion(screen(['❯ '], [`❯ ${dim('上面的旧内容')}`]))).toBeNull();
    expect(readClaudeSuggestion([rule, ` ${dim('Do you want to proceed?')}`, ' ❯ 1. Yes', rule].join('\n'))).toBeNull();
  });
});
