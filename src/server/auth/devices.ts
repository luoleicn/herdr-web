import { CachedJson, withFileLock } from '../jsonfile.js';

export interface Device {
  id: string;
  name: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  createdAt: number;
}

function isDeviceList(v: unknown): v is Device[] {
  return Array.isArray(v) && v.every((d) => typeof d === 'object' && d !== null && typeof d.id === 'string' && typeof d.publicKey === 'string');
}

/** 带 stat(ino/mtime) 校验的内存缓存：CLI（如 revoke）原子替换文件后仍能被运行中的网关立即看到。 */
export class DeviceStore {
  private readonly store: CachedJson<Device[]>;

  constructor(private readonly file: string) {
    // 设备丢了只能重新绑定：文件损坏时报错，不当成空列表（否则下次绑定会把旧设备覆盖掉）
    this.store = new CachedJson<Device[]>(file, [], isDeviceList);
  }

  private mutate<T>(fn: (all: readonly Device[]) => { next?: Device[]; result: T }): T {
    return withFileLock(this.file, () => {
      this.store.invalidate();
      const { next, result } = fn(this.devices);
      if (next !== undefined) this.devices = next;
      return result;
    });
  }

  private get devices(): readonly Device[] {
    return this.store.read();
  }

  private set devices(v: Device[]) {
    this.store.write(v);
  }

  list(): Device[] {
    return this.devices.map((d) => ({ ...d }));
  }

  get(id: string): Device | null {
    const hit = this.devices.find((d) => d.id === id);
    return hit ? { ...hit } : null;
  }

  add(d: Device): void {
    this.mutate((all) => ({ next: all.filter((x) => x.id !== d.id).concat(d), result: undefined }));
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
    return this.mutate((all) => {
      const hit = all.find((d) => d.id === idOrName || d.name === idOrName) ?? null;
      return { next: hit ? all.filter((d) => d.id !== hit.id) : undefined, result: hit };
    });
  }

  updateCounter(id: string, n: number): void {
    this.mutate((all) => {
      if (!all.some((x) => x.id === id)) return { result: undefined };
      return { next: all.map((x) => (x.id === id ? { ...x, counter: n } : x)), result: undefined };
    });
  }
}
