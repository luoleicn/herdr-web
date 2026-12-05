import { describe, it, expect } from 'vitest';
import { parseRoute, agentHash } from '../../src/web/router.js';

describe('router', () => {
  it('parses routes', () => {
    expect(parseRoute('')).toEqual({ name: 'list' });
    expect(parseRoute('#/')).toEqual({ name: 'list' });
    expect(parseRoute('#/agent/w1%3Ap3')).toEqual({ name: 'agent', paneId: 'w1:p3' });
    expect(parseRoute('#/login')).toEqual({ name: 'login' });
    expect(parseRoute('#/enroll')).toEqual({ name: 'enroll' });
    expect(parseRoute('#/whatever')).toEqual({ name: 'list' });
    expect(parseRoute('#/agent/%E0%A4%A')).toEqual({ name: 'list' });
  });

  it('builds agent hash', () => {
    expect(agentHash('w1:p3')).toBe('#/agent/w1%3Ap3');
  });
});
