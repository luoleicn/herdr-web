// 新建 agent 后跳到对话页时带过去的一次性信息：顶部提示和没发出去的第一条消息。

export interface Handoff {
  notice: string;
  draft: string | null;
}

const pending = new Map<string, Handoff>();

export function setHandoff(paneId: string, h: Handoff): void {
  pending.set(paneId, h);
}

/** 取一次即清除；重新打开同一个对话页不会再显示。 */
export function takeHandoff(paneId: string): Handoff | null {
  const h = pending.get(paneId) ?? null;
  pending.delete(paneId);
  return h;
}
