import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { opaqueIdentity } from '../identity.js';

export type TranscriptFile = string | { path: string; root?: string };

export function insideDirectory(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function resolveTranscriptFile(path: string, root: string): Promise<string | null> {
  if (!isAbsolute(path)) return null;
  try {
    const canonical = await realpath(path);
    return insideDirectory(root, canonical) && (await stat(canonical)).isFile() ? canonical : null;
  } catch {
    return null;
  }
}

export async function openTranscript(source: TranscriptFile) {
  const { path, root } = typeof source === 'string' ? { path: source, root: undefined } : source;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Expected a regular transcript file');
    if (root) {
      // Resolve the opened descriptor, so moving or replacing a parent directory cannot redirect a read.
      const actual = await realpath(`/proc/self/fd/${file.fd}`);
      if (!insideDirectory(root, actual)) throw new Error('Transcript outside the project directory');
    }
    const transcriptId = opaqueIdentity('transcript', [path, info.dev, info.ino, info.birthtimeMs]);
    return { file, size: info.size, mtimeMs: info.mtimeMs, transcriptId };
  } catch (err) {
    await file.close();
    throw err;
  }
}

export type OpenTranscript = Awaited<ReturnType<typeof openTranscript>>;

export async function transcriptState(source: TranscriptFile) {
  const { file, ...state } = await openTranscript(source);
  await file.close();
  return state;
}
