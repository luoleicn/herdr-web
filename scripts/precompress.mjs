// 工作站构建时串行预压缩，网关按 Accept-Encoding 选择，公网无需动态压缩或落盘。
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const root = new URL('../dist/web/', import.meta.url);
for (const file of await readdir(root, { recursive: true })) {
  if (!/\.(js|css|html|svg)$/.test(file)) continue;
  const bytes = await readFile(new URL(file, root));
  const compressed = gzipSync(bytes, { level: 9 });
  if (compressed.length < bytes.length) await writeFile(new URL(file + '.gz', root), compressed);
}
