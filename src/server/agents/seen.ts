import { readJson, writeJsonAtomic } from '../jsonfile.js';

/** 手机端"已读"：记录每个 pane 已看过的 completion_seq（与 herdr 自己的已读状态无关）。 */
export class SeenStore {
  private data: Record<string, number>;

  constructor(private readonly file: string) {
    this.data = readJson<Record<string, number>>(file, {});
  }

  get(paneId: string): number {
    return this.data[paneId] ?? 0;
  }

  set(paneId: string, seq: number): void {
    if (this.data[paneId] === seq) return;
    this.data[paneId] = seq;
    writeJsonAtomic(this.file, this.data);
  }
}
