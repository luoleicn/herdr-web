import { expect, it } from 'vitest';
import { AgentFeed } from '../../src/server/live/feed.js';
import { mergeAgents } from '../../src/web/state.js';
import { snapshot, summary } from './fixtures.js';

it('round-trips changes, moves, removals and renames, preserving unaffected rows', () => {
  const feed = new AgentFeed();
  let current = snapshot();
  expect(JSON.parse(feed.update(current)!)).toEqual({ type: 'agents', snapshot: current });
  expect(feed.update(structuredClone(current))).toBeNull();
  const next = structuredClone(current);
  next.groups[0]!.agents[1]!.title = 'updated';
  const updated = mergeAgents(current, JSON.parse(feed.update(next)!));
  expect(updated).toEqual(next);
  expect(updated.groups[0]!.agents[0]).toBe(current.groups[0]!.agents[0]);
  current = updated;
  next.groups[0]!.agents.shift();
  next.groups[0]!.agents.reverse();
  next.groups[1]!.label = 'renamed';
  next.groups[1]!.agents.push(summary({ workspaceId: 'w2', paneId: 'w2:p1' }));
  const delta = JSON.parse(feed.update(next)!);
  expect(delta.changed).toHaveLength(1);
  expect(mergeAgents(current, delta)).toEqual(next);
  expect(JSON.parse(feed.update({ ...next, herdr: 'unavailable', groups: [] })!).type).toBe('agents');
});

it('keeps the machine of remote workspaces through changes and resends everything when a machine changes state', () => {
  const feed = new AgentFeed();
  let current = snapshot();
  current.machines = [{ name: 'build-box', state: 'ok' }];
  current.groups.push({
    workspaceId: 'build-box~w1', label: 'render', machine: 'build-box',
    agents: [summary({ workspaceId: 'build-box~w1', paneId: 'build-box~w1:p1' })],
  });
  feed.update(current);
  const next = structuredClone(current);
  next.groups[2]!.agents.push(summary({ workspaceId: 'build-box~w1', paneId: 'build-box~w1:p2' }));
  const delta = JSON.parse(feed.update(next)!);
  expect(delta.type).toBe('agents_delta');
  current = mergeAgents(current, delta);
  expect(current).toEqual(next);
  expect(current.groups[2]!.machine).toBe('build-box');
  expect(current.groups[0]).not.toHaveProperty('machine');

  const down = { ...next, groups: next.groups.slice(0, 2), machines: [{ name: 'build-box', state: 'unreachable' as const }] };
  expect(JSON.parse(feed.update(down)!)).toEqual({ type: 'agents', snapshot: down });
  // 列表没变，只是机器恢复了：手机也要知道
  expect(JSON.parse(feed.update({ ...down, machines: [{ name: 'build-box', state: 'connecting' }] })!).type).toBe('agents');
});

it('rejects an entire inconsistent delta without discarding the last good snapshot', () => {
  const current = snapshot();
  const a = current.groups[0]!.agents[0]!;
  for (const panes of [[a.paneId, 'unknown'], [a.paneId, a.paneId]]) {
    expect(mergeAgents(current, { type: 'agents_delta', changed: [{ ...a, title: 'ignore' }],
      layout: [{ workspaceId: 'w1', label: 'Test', panes }] })).toBe(current);
  }
  expect(mergeAgents(current, { type: 'agents_delta', changed: [summary({ paneId: 'absent' })] })).toBe(current);
});
