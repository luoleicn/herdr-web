import { readJson, writeJsonAtomic } from '../jsonfile.js';

export interface Device {
  id: string;
  name: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  createdAt: number;
}

/** 每次操作都读盘：CLI（如 revoke）对文件的修改能立即被运行中的网关看到。 */
export class DeviceStore {
  constructor(private readonly file: string) {}

  private get devices(): Device[] {
    return readJson<Device[]>(this.file, []);
  }

  private set devices(v: Device[]) {
    writeJsonAtomic(this.file, v);
  }

  list(): Device[] {
    return [...this.devices];
  }

  get(id: string): Device | null {
    return this.devices.find((d) => d.id === id) ?? null;
  }

  add(d: Device): void {
    this.devices = this.devices.filter((x) => x.id !== d.id).concat(d);
  }

  /** 名称已被占用时追加序号：「我的手机 2」。 */
  uniqueName(name: string): string {
    const taken = new Set(this.devices.map((d) => d.name));
    if (!taken.has(name)) return name;
    for (let i = 2; ; i++) if (!taken.has(`${name} ${i}`)) return `${name} ${i}`;
  }

  /** 按完整 id、唯一名称或唯一 id 前缀找设备；不唯一时报错，避免吊销错设备。 */
  resolve(target: string): { device: Device } | { error: 'none' | 'ambiguous' } {
    const all = this.devices;
    const byId = all.find((d) => d.id === target);
    if (byId) return { device: byId };
    const byName = all.filter((d) => d.name === target);
    if (byName.length === 1) return { device: byName[0]! };
    if (byName.length > 1) return { error: 'ambiguous' };
    const byPrefix = target.length >= 4 ? all.filter((d) => d.id.startsWith(target)) : [];
    if (byPrefix.length === 1) return { device: byPrefix[0]! };
    return { error: byPrefix.length > 1 ? 'ambiguous' : 'none' };
  }

  remove(idOrName: string): Device | null {
    const all = this.devices;
    const hit = all.find((d) => d.id === idOrName || d.name === idOrName) ?? null;
    if (hit) this.devices = all.filter((d) => d.id !== hit.id);
    return hit;
  }

  updateCounter(id: string, n: number): void {
    const all = this.devices;
    const d = all.find((x) => x.id === id);
    if (d) {
      d.counter = n;
      this.devices = all;
    }
  }
}
