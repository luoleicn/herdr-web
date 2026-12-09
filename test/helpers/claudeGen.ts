// 合成 Claude 对话记录行（格式同真实文件），用于分页测试。
let n = 0;
const ts = () => new Date(Date.UTC(2026, 11, 5, 6, 0, 0) + n * 1000).toISOString();

export function prompt(text: string): string {
  n++;
  return JSON.stringify({ type: 'user', uuid: `u-${n}`, timestamp: ts(), isSidechain: false, message: { role: 'user', content: text } });
}

export function reply(text: string): string {
  n++;
  return JSON.stringify({
    type: 'assistant', uuid: `a-${n}`, timestamp: ts(), isSidechain: false,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
}

export function toolUse(id: string, command: string): string {
  n++;
  return JSON.stringify({
    type: 'assistant', uuid: `a-${n}`, timestamp: ts(), isSidechain: false,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
}

export function toolResult(id: string, output: string, isError = false): string {
  n++;
  return JSON.stringify({
    type: 'user', uuid: `u-${n}`, timestamp: ts(), isSidechain: false,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, ...(isError ? { is_error: true } : {}) }] },
  });
}

/** 一次 Edit：调用和带补丁的结果两行。lines 是 diff 行（' '、'+'、'-' 开头）。 */
export function edit(id: string, path: string, lines: string[], start = 1): string[] {
  n++;
  const use = JSON.stringify({
    type: 'assistant', uuid: `a-${n}`, timestamp: ts(), isSidechain: false,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: path, old_string: 'x', new_string: 'y' } }] },
  });
  n++;
  const result = JSON.stringify({
    type: 'user', uuid: `u-${n}`, timestamp: ts(), isSidechain: false,
    toolUseResult: { filePath: path, oldString: 'x', newString: 'y', structuredPatch: [{ oldStart: start, oldLines: 1, newStart: start, newLines: 1, lines }] },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'The file has been updated.' }] },
  });
  return [use, result];
}

/** 对话页不显示的记录（如 API 请求副本），占用指定字节数。 */
export function hidden(bytes: number): string {
  return JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(bytes) });
}

/** n 轮“提问 + 回答”。 */
export function turns(count: number, pad = ''): string {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) out.push(prompt(`问题 ${i}`), reply(`回答 ${i}${pad}`));
  return out.join('\n') + '\n';
}
