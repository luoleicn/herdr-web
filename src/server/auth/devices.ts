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
