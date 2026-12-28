// 按需运行一次，只把解析后的额度通过管道交回网关。不要输出原始错误或账号信息。
import { queryCli } from './cli.js';

const kind = process.argv[2];
if (process.argv.length !== 3 || (kind !== 'codex' && kind !== 'agy' && kind !== 'claude')) {
  process.exitCode = 2;
} else {
  try {
    const groups = await queryCli(kind, undefined, 14_000);
    process.stdout.write(JSON.stringify({ kind, groups }));
  } catch {
    process.exitCode = 1;
  }
}
