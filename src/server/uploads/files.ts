import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
export class UploadExpired extends Error {}

const DIR_NAME = /^[a-f0-9]{24}$/;

/** 发送附件与读取原图共用期限。即使没有新上传触发清理，也不再提供过期文件。 */
export async function uploadFile(root: string, id: string, now = Date.now(), maxAge = MAX_AGE_MS): Promise<string | null> {
  if (!DIR_NAME.test(id)) return null;
  const dir = join(root, id);
  const st = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw new UploadExpired();
    throw err;
  });
  if (!st.isDirectory()) return null;
  if (now - st.mtimeMs >= maxAge) throw new UploadExpired();
  let path: string | null = null;
  for await (const entry of await opendir(dir)) {
    if (path || !entry.isFile()) return null;
    path = join(dir, entry.name);
  }
  return path;
}
