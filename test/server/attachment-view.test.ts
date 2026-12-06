import { describe, it, expect } from 'vitest';
import { attachmentView } from '../../src/server/transcripts/images.js';
import type { ChatItem } from '../../src/shared/types.js';

const root = '/tmp/herdr-web-1000/uploads';
const scope = { paneId: 'w1:p1', cwd: '/repo/p', format: 'claude' as const, transcriptId: 't1', uploadRoot: root };
const user = (text: string): ChatItem => ({ kind: 'user', id: 'u1', ts: null, text });

describe('attachments in user messages', () => {
  it('replaces attachment lines with image and file entries, without exposing paths', () => {
    const view = attachmentView(scope)!;
    const item = view(user(`看图\n\n附件：${root}/0123456789abcdef01234567/shot.png\n附件：${root}/89abcdef0123456789abcdef/notes.txt`));
    expect(item).toMatchObject({ text: '看图', files: [{ name: 'notes.txt' }], images: [{ label: 'shot.png', attachment: true }] });
    expect(JSON.stringify(item)).not.toContain(root);
    const other = attachmentView({ ...scope, transcriptId: 't2' })!(user(`附件：${root}/0123456789abcdef01234567/shot.png`));
    expect(other.images![0]!.id).not.toBe(item.images![0]!.id);
  });

  it('leaves other messages and lines outside the upload directory alone', () => {
    const view = attachmentView(scope)!;
    const plain = user('附件：/etc/passwd');
    expect(view(plain)).toBe(plain);
    const reply: ChatItem = { kind: 'assistant', id: 'a1', ts: null, markdown: `附件：${root}/0123456789abcdef01234567/x.png` };
    expect(view(reply)).toBe(reply);
    expect(attachmentView({ ...scope, uploadRoot: undefined })).toBeNull();
  });
});
