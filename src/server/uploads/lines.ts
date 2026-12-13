// 消息里的附件行：发消息时追加，显示对话时再拿出来。没有其他依赖，对话记录和上传两边都能用。

const LINE = /^(?:附件|Attachment)\s*[:：]\s*(.+?)\s*$/;
const RELATIVE = /^([a-f0-9]{24})\/([^/]+)$/;

/** 消息里的附件行，标签跟随手机界面语言。 */
export function attachmentLine(lang: 'zh' | 'en', path: string): string {
  return lang === 'en' ? `Attachment: ${path}` : `附件：${path}`;
}

function rootPrefix(root: string): string {
  const clean = root.length > 1 ? root.replace(/\/+$/, '') || '/' : root;
  return clean === '/' ? '/' : `${clean}/`;
}

/** 从用户消息里拿出指向上传目录的附件行；其余文字原样保留。 */
export function splitAttachmentLines(text: string, root: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept: string[] = [];
  const prefix = rootPrefix(root);
  for (const line of text.split('\n')) {
    const path = LINE.exec(line)?.[1];
    if (path && path.startsWith(prefix) && RELATIVE.test(path.slice(prefix.length))) paths.push(path);
    else kept.push(line);
  }
  return { text: paths.length ? kept.join('\n').trimEnd() : text, paths };
}

/** 上传目录下的路径拆成随机目录名和文件名。 */
export function uploadParts(path: string, root: string): { dir: string; name: string } | null {
  const prefix = rootPrefix(root);
  const m = path.startsWith(prefix) ? RELATIVE.exec(path.slice(prefix.length)) : null;
  return m ? { dir: m[1]!, name: m[2]! } : null;
}
