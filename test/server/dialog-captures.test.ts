// 契约测试：用本机存下的真实确认框画面（herdr-web capture-dialog）核对解析结果。
// 画面里有真实对话内容，只放在本地私有目录，不进仓库；没有截图时整组跳过。
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readDialog } from '../../src/server/dialog.js';

const dir = process.env.HERDR_WEB_DIALOG_CAPTURES ?? resolve(import.meta.dirname, '../../private/dialog-captures');
const names = existsSync(dir)
  ? readdirSync(dir).filter((f) => f.endsWith('.txt')).map((f) => f.slice(0, -4)).filter((n) => existsSync(join(dir, `${n}.expected.json`)))
  : [];

describe.skipIf(names.length === 0)('dialog captures from real agents', () => {
  it.each(names)('%s', (name) => {
    const expected = JSON.parse(readFileSync(join(dir, `${name}.expected.json`), 'utf8'));
    const parsed = readDialog(readFileSync(join(dir, `${name}.txt`), 'utf8'));
    expect({ dialog: parsed?.dialog ?? null, focused: parsed?.focused ?? null, digitOnlyFocuses: parsed?.digitOnlyFocuses ?? false })
      .toEqual({ dialog: expected.dialog, focused: expected.focused, digitOnlyFocuses: expected.digitOnlyFocuses });
  });
});
