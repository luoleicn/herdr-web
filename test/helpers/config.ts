import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, type Config } from '../../src/server/config.js';

const example = readFileSync(resolve(import.meta.dirname, '../../config.example.toml'), 'utf8');

/** 基于 config.example.toml 的测试配置，使用隔离的工作目录和 AGY 日志目录。 */
export function testConfig(edit: (toml: string) => string = (t) => t): Config {
  const dir = mkdtempSync(join(tmpdir(), 'hw-cfg-'));
  const file = join(dir, 'config.toml');
  writeFileSync(file, edit(example));
  const c = loadConfig(file);
  c.paths.dataDir = join(dir, 'data');
  c.paths.stateDir = join(dir, 'state');
  c.paths.agyBrain = join(dir, 'agy-brain');
  c.paths.uploadDir = join(dir, 'uploads');
  return c;
}
