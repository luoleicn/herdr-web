import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, type Config } from '../../src/server/config.js';

const example = readFileSync(resolve(import.meta.dirname, '../../config.example.toml'), 'utf8');

/** 基于 config.example.toml 的测试配置；dataDir/stateDir 指向临时目录。 */
export function testConfig(edit: (toml: string) => string = (t) => t): Config {
  const dir = mkdtempSync(join(tmpdir(), 'hw-cfg-'));
  const file = join(dir, 'config.toml');
  writeFileSync(file, edit(example));
  const c = loadConfig(file);
  c.paths.dataDir = join(dir, 'data');
  c.paths.stateDir = join(dir, 'state');
  return c;
}
