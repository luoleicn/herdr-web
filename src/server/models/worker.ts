// 按需运行一次，把 agy 的模型列表交回网关。不输出原始错误。
import { runAgyModels } from './agy-cli.js';

try {
  process.stdout.write(await runAgyModels());
} catch {
  process.exitCode = 1;
}
