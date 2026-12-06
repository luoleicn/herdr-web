import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadIdentityKey, opaqueIdentity, setIdentityKey } from '../../src/server/identity.js';
import { buildDeps } from '../../src/server/main.js';
import { testConfig } from '../helpers/config.js';

afterEach(() => setIdentityKey(null));

describe('identity key', () => {
  it('is created once with owner-only permissions and reused after a restart', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hw-id-')), 'identity.key');
    const first = loadIdentityKey(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadIdentityKey(file).equals(first)).toBe(true);
    setIdentityKey(first);
    const before = opaqueIdentity('agent', ['pane']);
    setIdentityKey(loadIdentityKey(file));
    expect(opaqueIdentity('agent', ['pane'])).toBe(before);
  });

  it('is loaded from the data directory when the gateway starts', () => {
    const config = testConfig();
    buildDeps(config);
    const file = join(config.paths.dataDir, 'identity.key');
    expect(existsSync(file)).toBe(true);
    const now = opaqueIdentity('agent', ['pane']);
    setIdentityKey(loadIdentityKey(file));
    expect(opaqueIdentity('agent', ['pane'])).toBe(now);
  });
});
