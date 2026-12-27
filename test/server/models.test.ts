import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyModels, CLAUDE_MODELS, codexModels, ModelCatalog } from '../../src/server/models/catalog.js';
import { describeCurrent, readCurrentModel } from '../../src/server/models/current.js';
import { modelCommands, newReply, replies } from '../../src/server/models/switch.js';
import { openTranscript } from '../../src/server/transcripts/file.js';
import { agyReply } from '../helpers/agyGen.js';
import { prompt, turns } from '../helpers/claudeGen.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function file(name: string, text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hw-models-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}

const codexCache = {
  models: [
    { slug: 'gpt-b', display_name: 'GPT-B', visibility: 'list', priority: 2, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0, supported_reasoning_levels: [] },
    { slug: 'gpt-a', display_name: 'GPT-A', visibility: 'list', priority: 1, default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'persistent' }] },
    { slug: 'bad slug; rm', display_name: 'Bad', visibility: 'list', priority: 3, supported_reasoning_levels: [] },
  ],
};
const agyList = [
  'Fetching available models...',
  'gemini-neon-high\tGemini Neon (High)', 'gemini-neon-xhigh\tGemini Neon (XHigh)', 'gemini-neon-low\tGemini Neon (Low)',
  'gemini-orchestrator\tOrchestrator (Carbon)', 'not a model line',
].join('\n');

describe('model lists', () => {
  it('lists visible Codex models in order with the levels each supports', () => {
    expect(codexModels(codexCache)).toEqual([
      { id: 'gpt-a', label: 'GPT-A', efforts: ['medium', 'persistent'], defaultEffort: 'medium' },
      { id: 'gpt-b', label: 'GPT-B', efforts: ['low', 'high'], defaultEffort: 'low' },
    ]);
    for (const bad of [null, {}, { models: 'x' }, { models: [null, 1] }]) expect(codexModels(bad)).toEqual([]);
  });

  it('groups AGY variants into one model with ordered levels and keeps fixed models separate', () => {
    expect(agyModels(agyList)).toEqual([
      { id: 'gemini-neon', label: 'Gemini Neon', efforts: ['low', 'high', 'xhigh'] },
      { id: 'gemini-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
    ]);
  });

  it('asks AGY once and shares requests in flight', async () => {
    const clock = { now: 0 };
    const query = vi.fn(async () => agyList);
    const catalog = new ModelCatalog({ codexCache: '/nonexistent', queryAgy: query, now: () => clock.now });
    await Promise.all([catalog.list('agy'), catalog.list('agy')]);
    clock.now += 9 * 60_000;
    expect(await catalog.list('agy')).toHaveLength(2);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('shows the known AGY list while refreshing an old one, and keeps it when the refresh fails', async () => {
    const clock = { now: 0 };
    let answer: (text: string) => void = () => {};
    const query = vi.fn(async () => agyList);
    const catalog = new ModelCatalog({ codexCache: '/nonexistent', queryAgy: query, now: () => clock.now });
    await catalog.list('agy');
    clock.now += 11 * 60_000;
    query.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    expect(await catalog.list('agy')).toHaveLength(2);
    answer('gemini-new\tGemini New');
    await vi.waitFor(async () => expect((await catalog.list('agy')).map((m) => m.id)).toEqual(['gemini-new']));
    clock.now += 11 * 60_000;
    query.mockRejectedValueOnce(new Error('offline'));
    await catalog.list('agy');
    await Promise.resolve();
    expect((await catalog.list('agy')).map((m) => m.id)).toEqual(['gemini-new']);
  });

  it('asks AGY again soon after a failure', async () => {
    const clock = { now: 0 };
    const query = vi.fn(async () => agyList).mockRejectedValueOnce(new Error('offline'));
    const catalog = new ModelCatalog({ codexCache: '/nonexistent', queryAgy: query, now: () => clock.now });
    expect(await catalog.list('agy')).toEqual([]);
    clock.now += 10_000;
    expect(await catalog.list('agy')).toHaveLength(2);
  });

  it('reads the Codex cache file and treats a missing one as no list', async () => {
    const path = file('models_cache.json', JSON.stringify(codexCache));
    expect(await new ModelCatalog({ codexCache: path }).list('codex')).toHaveLength(2);
    expect(await new ModelCatalog({ codexCache: path + '.none' }).list('codex')).toEqual([]);
    expect((await new ModelCatalog({ codexCache: path }).list('claude')).map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
  });
});

describe('current model', () => {
  const claudeReply = (model: string, effort: string | undefined, extra: object = {}) => JSON.stringify({
    type: 'assistant', uuid: 'x', timestamp: '2026-12-05T06:00:00Z', isSidechain: false, ...(effort ? { effort } : {}),
    message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }] }, ...extra,
  });
  const read = async (format: 'claude' | 'codex' | 'agy', ...lines: string[]) => {
    const opened = await openTranscript(file('t.jsonl', lines.join('\n') + '\n'));
    try { return await readCurrentModel(opened, format); } finally { await opened.file.close(); }
  };

  it('uses the last real reply of the main Claude conversation', async () => {
    expect(await read('claude', claudeReply('claude-haiku-5-5', 'low'), claudeReply('claude-opus-5-6', 'xhigh'),
      claudeReply('<synthetic>', undefined), claudeReply('claude-sonnet-5-6', 'low', { isSidechain: true }), prompt('继续')))
      .toEqual({ model: 'claude-opus-5-6', effort: 'xhigh', at: Date.parse('2026-12-05T06:00:00Z') });
  });

  it('uses the last Codex turn context and AGY reply', async () => {
    const context = (model: string, effort?: string) => JSON.stringify({ type: 'turn_context', timestamp: '2026-12-05T06:00:00Z', payload: { model, effort } });
    expect(await read('codex', context('gpt-a', 'medium'), context('gpt-b'))).toMatchObject({ model: 'gpt-b', effort: null });
    const agy = JSON.stringify({ ...JSON.parse(agyReply(1, 'ok')), model: 'gemini-neon-high', created_at: '2026-12-05T06:00:00Z' });
    expect(await read('agy', agy, agyReply(2, 'no model'))).toMatchObject({ model: 'gemini-neon-high' });
  });

  it('has no current model before the first reply', async () => {
    expect(await read('claude', turns(2).trimEnd())).toBeNull();
  });

  it('matches the current model to the list and still names one that is not on it', () => {
    const at = null;
    expect(describeCurrent('claude', { model: 'claude-opus-5-6', effort: 'xhigh', at }, CLAUDE_MODELS)).toEqual({ id: 'opus', label: 'Opus 5.6', effort: 'xhigh' });
    expect(describeCurrent('claude', { model: 'claude-haiku-5-5-20261001', effort: null, at }, CLAUDE_MODELS)).toEqual({ id: 'haiku', label: 'Haiku 5.5', effort: null });
    const codex = codexModels(codexCache);
    expect(describeCurrent('codex', { model: 'gpt-a', effort: 'medium', at }, codex)).toEqual({ id: 'gpt-a', label: 'GPT-A', effort: 'medium' });
    expect(describeCurrent('codex', { model: 'gpt-hidden', effort: 'low', at }, codex)).toEqual({ id: null, label: 'gpt-hidden', effort: 'low' });
    const agy = agyModels(agyList);
    expect(describeCurrent('agy', { model: 'gemini-neon-xhigh', effort: null, at }, agy)).toEqual({ id: 'gemini-neon', label: 'Gemini Neon', effort: 'xhigh' });
    expect(describeCurrent('agy', { model: 'gemini-orchestrator', effort: null, at }, agy)).toEqual({ id: 'gemini-orchestrator', label: 'Orchestrator (Carbon)', effort: null });
    expect(describeCurrent('agy', { model: 'gemini-old-high', effort: null, at }, agy)).toEqual({ id: null, label: 'gemini-old-high', effort: null });
    expect(describeCurrent('agy', null, agy)).toBeNull();
  });
});

describe('switch commands', () => {
  const opus = CLAUDE_MODELS.find((m) => m.id === 'opus')!;
  const codex = codexModels(codexCache)[1]!;
  const [neon, fixed] = agyModels(agyList) as [ReturnType<typeof agyModels>[0], ReturnType<typeof agyModels>[0]];

  it('sends one command to Codex and AGY and separate ones to Claude', () => {
    expect(modelCommands('codex', null, codex, 'high')).toEqual(['/model gpt-b --reasoning=high']);
    expect(modelCommands('codex', null, { ...codex, efforts: [] }, null)).toEqual(['/model gpt-b']);
    expect(modelCommands('agy', null, neon, 'xhigh')).toEqual(['/model gemini-neon-xhigh']);
    expect(modelCommands('agy', null, fixed, null)).toEqual(['/model gemini-orchestrator']);
    expect(modelCommands('claude', { id: 'haiku' }, opus, 'max')).toEqual(['/model opus', '/effort max']);
  });

  it('leaves the Claude model alone when only the effort changes', () => {
    expect(modelCommands('claude', { id: 'opus' }, opus, 'low')).toEqual(['/effort low']);
  });
});

describe('command replies', () => {
  const claude = [
    '❯ /effort xhigh', '  ⎿  Set effort level to xhigh (saved as your default for new sessions): Deeper reasoning than high, just',
    '     below maximum (on supported models)', '', '❯ /model opus', '  ⎿  Set model to Opus 5.6 and saved as your default for new sessions',
    '❯ /model nope', "  ⎿  Model 'nope' not found", '❯ /effort turbo', '  ⎿  Unknown option: turbo. Options: low, medium, high, xhigh, max, auto',
    '❯ /model opus', '  ⎿  Kept model as Haiku 5.5', '❯ ls', '  ⎿  Set model to something in tool output',
  ].join('\n');

  it('reads what Claude, Codex and AGY answered', () => {
    expect(replies('claude', claude).map((r) => r.ok)).toEqual([true, true, false, false, false]);
    expect(replies('codex', [
      '• Model changed to gpt-a xhigh for this session only', "■ Model 'nope' is unavailable. Use /model to see available models.",
      "■ Reasoning level 'ultra' is unavailable for gpt-b. Available: low, high.", '■ Conversation interrupted',
    ].join('\n')).map((r) => r.ok)).toEqual([true, false, false]);
    expect(replies('agy', [
      '> /model', '  ⎿  Model already set to Gemini Neon (XHigh)', '> /model', '  ⎿  Model set to Gemini Neon (High)',
      '> /model', '  ⎿  Invalid model "nope" (available: gemini-neon-high,', '     gemini-neon-low)', '> /model', '  ⎿  Run /upgrade to unlock.',
    ].join('\n')).map((r) => r.ok)).toEqual([true, true, false, false]);
  });

  it('does not mistake an earlier identical answer for a new one', () => {
    const before = replies('codex', '• Model changed to gpt-a high for this session only');
    expect(newReply(before, before)).toBeUndefined();
    expect(newReply(before, [...before, ...before])).toMatchObject({ ok: true });
    expect(newReply(before, replies('codex', "■ Model 'nope' is unavailable."))).toMatchObject({ ok: false });
    expect(newReply(before, [])).toBeUndefined();
  });
});
