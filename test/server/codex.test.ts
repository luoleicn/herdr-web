import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCodexRecords, isCodexPromptRecord, codexToolRefs, codexScriptSummary, findCodexThread, resetCodexStateWarning } from '../../src/server/transcripts/codex.js';

const records = readFileSync(resolve(import.meta.dirname, '../fixtures/codex/rollout-basic.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as unknown);

describe('codex transcript', () => {
  it('hides the side chat boundary from the chat and prompt detector, keeping the actual question', () => {
    const row = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } });
    const marker = row('Side conversation boundary.\n\nEverything before this boundary is inherited history. Fixture only.');
    expect(isCodexPromptRecord(marker)).toBe(false);
    expect(parseCodexRecords([marker])).toEqual([]);
    expect(parseCodexRecords([marker, row('Side conversation boundary. What is it?')])).toMatchObject([
      { kind: 'user', text: 'Side conversation boundary. What is it?' },
    ]);
  });

  it('parses basic rollout', () => {
    const items = parseCodexRecords(records);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(items[0]).toMatchObject({ kind: 'user', text: '补充 API 文档', id: 'm-u1' });
    const tools = items.filter((i) => i.kind === 'tool');
    expect(tools[0]).toMatchObject({ id: 'call_1', status: 'ok', output: 'api.md', summary: 'exec_command · ls docs' });
    expect(tools[1]).toMatchObject({ id: 'call_2', status: 'ok', output: 'Success', summary: 'apply_patch' });
    expect(items[4]).toMatchObject({ kind: 'assistant', markdown: '文档已更新，见 docs/api.md' });
  });

  it('skips wrappers', () => {
    const texts = parseCodexRecords(records).flatMap((i) => (i.kind === 'user' ? [i.text] : []));
    expect(texts.some((t) => t.startsWith('<environment_context>'))).toBe(false);
  });

  it('prompt detection', () => {
    const idx = records.map((r, i) => (isCodexPromptRecord(r) ? i : -1)).filter((i) => i >= 0);
    expect(idx).toEqual([3]);
  });

  it('locates function and custom tool boundaries', () => {
    const refs = (type: string) => codexToolRefs({ type: 'response_item', payload: { type, call_id: 'c1' } });
    for (const type of ['function_call', 'custom_tool_call']) expect(refs(type)).toEqual({ calls: ['c1'], results: [] });
    for (const type of ['function_call_output', 'custom_tool_call_output']) expect(refs(type)).toEqual({ calls: [], results: ['c1'] });
    expect(refs('message')).toEqual({ calls: [], results: [] });
  });

  it('warns once when the Codex state database cannot be read', async () => {
    const root = join(mkdtempSync(join(tmpdir(), 'hw-nostate-')), 'sessions');
    mkdirSync(root);
    writeFileSync(join(root, '..', 'state_7.sqlite'), 'not a database');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      resetCodexStateWarning();
      const id = '0190aaaa-bbbb-7ccc-8ddd-000000000001';
      expect(await findCodexThread(id, '/w/p', root)).toEqual({ status: 'ambiguous' });
      expect(await findCodexThread(id, '/w/p', root)).toEqual({ status: 'ambiguous' });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('codex script summary', () => {
  const s = (input: string) => codexScriptSummary('exec', input);

  it('names the first command a script runs', () => {
    expect(s('text(await tools.exec_command({cmd:"npm test -- --run\\nsecond"}))')).toBe('exec_command · npm test -- --run');
    expect(s('tools.exec_command({workdir:"/repo/x",cmd:"git status"})')).toBe('exec_command · git status');
    expect(s('tools.exec_command({cmd:"echo \\"hi\\""})')).toBe('exec_command · echo "hi"');
  });

  it('reads commands written as template or single-quoted strings', () => {
    expect(s('text(await tools.exec_command({cmd:`python3 - <<\'PY\'\nprint(1)\nPY`}))')).toBe("exec_command · python3 - <<'PY'");
    expect(s('tools.exec_command({cmd:`grep -n ${pattern} src`})')).toBe('exec_command · grep -n ${pattern} src');
    expect(s("tools.exec_command({cmd:'ls \\'a b\\''})")).toBe("exec_command · ls 'a b'");
    expect(s("tools.view_image({path:'/tmp/shot.png'})")).toBe('view_image · shot.png');
  });

  it('counts the other calls in one script', () => {
    expect(s('await Promise.allSettled([tools.exec_command({cmd:"ls docs"}), tools.exec_command({cmd:"cat a.md"}), tools.view_image({path:"/tmp/a.png"})])'))
      .toBe('exec_command · ls docs +2');
  });

  it('names files for patches and images', () => {
    expect(s('tools.apply_patch("*** Begin Patch\\n*** Update File: /repo/my-project/src/app.ts\\n@@\\n-a\\n+b\\n*** End Patch")')).toBe('apply_patch · app.ts');
    expect(s('tools.view_image({path:"/tmp/shot.png"})')).toBe('view_image · shot.png');
    expect(s('text(await tools.write_stdin({session_id:3,chars:"y"}))')).toBe('write_stdin');
  });

  it('shows the command passed to a function Codex stored earlier', () => {
    expect(s('await eval(load("sh"))("cd /repo && npm test\\nsecond")')).toBe('exec · cd /repo && npm test');
    expect(s("store('sh', 'async (c) => tools.exec_command({cmd: c})')\nawait eval( load('sh') )(`git status`)")).toBe('exec · git status');
    // 前半段另外存着：只显示这条记录里有的部分
    expect(s('await eval(load("sh"))(load("prefix") + " && rg \\"x y\\" src")')).toBe('exec · … && rg "x y" src');
    expect(s('await eval(load("sh"))("ls a"); await eval(load("sh"))("ls b")')).toBe('exec · ls a +1');
  });

  it('keeps the tool name when the stored call has no readable text', () => {
    expect(s('await eval(load("sh"))(load("cmd"))')).toBe('exec');
    expect(s('await eval(load("sh"))(cmd)')).toBe('exec');
    expect(s('await eval(load("sh"))(" ")')).toBe('exec');
    expect(s('text("eval(load(\\"sh\\"))(\\"rm -rf /\\")")')).toBe('exec');
  });

  it('falls back to the tool name', () => {
    expect(s('const x = 1')).toBe('exec');
    expect(s('tools.exec_command({cmd:"' + 'a'.repeat(80) + '"})')).toBe(`exec_command · ${'a'.repeat(60)}…`);
  });

  it('parses exec tool rows with the script summary', () => {
    const rec = {
      type: 'response_item', timestamp: '2026-12-05T06:00:00.000Z',
      payload: { type: 'custom_tool_call', call_id: 'c9', name: 'exec', input: 'text(await tools.exec_command({cmd:"ls docs"}))' },
    };
    expect(parseCodexRecords([rec])[0]).toMatchObject({ kind: 'tool', summary: 'exec_command · ls docs' });
  });

  it('shows a patch inside an exec script as its diff', () => {
    const patch = '*** Begin Patch\\n*** Update File: /repo/my-project/src/app.ts\\n@@\\n-a\\n+b\\n*** End Patch';
    const only = { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: `text(await tools.apply_patch("${patch}"))` } };
    const mixed = { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', name: 'exec',
      input: `text(await tools.apply_patch(\`${patch.replaceAll('\\n', '\n')}\`)); text(await tools.exec_command({cmd:"npm test"}))` } };
    const [a, b] = parseCodexRecords([only, mixed]);
    const diff = [{ path: '/repo/my-project/src/app.ts', op: 'edit', added: 1, removed: 1, hunks: [{ oldStart: null, newStart: null, lines: ['-a', '+b'] }] }];
    expect(a).toMatchObject({ kind: 'tool', input: '', diff });
    expect(b).toMatchObject({ kind: 'tool', diff });
    expect(b!.kind === 'tool' && b!.input).toContain('exec_command');
  });

  it('shows a direct apply_patch call as its diff', () => {
    const rec = { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c3', name: 'apply_patch',
      input: '*** Begin Patch\n*** Add File: /repo/my-project/n.md\n+新\n*** End Patch' } };
    expect(parseCodexRecords([rec])[0]).toMatchObject({ input: '', diff: [{ path: '/repo/my-project/n.md', op: 'add', added: 1 }] });
  });

  it('ignores tools.* mentions inside string literals when summarizing and parsing patches', () => {
    const patch = '*** Begin Patch\\n*** Update File: /repo/my-project/src/a.ts\\n@@\\n-old\\n+tools.exec_command({cmd:"x"}); tools.apply_patch("nested")\\n*** End Patch';
    const script = `text(await tools.apply_patch("${patch}"))`;
    expect(s(script)).toBe('apply_patch · a.ts');
    const rec = { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c4', name: 'exec', input: script } };
    const [parsed] = parseCodexRecords([rec]);
    expect(parsed).toMatchObject({ kind: 'tool', input: '', diff: [{ path: '/repo/my-project/src/a.ts', op: 'edit', added: 1, removed: 1 }] });
  });
});
