import { readJson, writeJsonAtomic } from '../jsonfile.js';

export interface Device {
  id: string;
  name: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  createdAt: number;
}

export class DeviceStore {
  private devices: Device[];

  constructor(private readonly file: string) {
    this.devices = readJson<Device[]>(file, []);
  }

  list(): Device[] {
    return [...this.devices];
  }

  get(id: string): Device | null {
    return this.devices.find((d) => d.id === id) ?? null;
  }

  add(d: Device): void {
    this.devices = this.devices.filter((x) => x.id !== d.id).concat(d);
    this.save();
  }

  remove(idOrName: string): Device | null {
    const hit = this.devices.find((d) => d.id === idOrName || d.name === idOrName) ?? null;
    if (hit) {
      this.devices = this.devices.filter((d) => d !== hit);
      this.save();
    }
    return hit;
  }

  updateCounter(id: string, n: number): void {
    const d = this.devices.find((x) => x.id === id);
    if (d) {
      d.counter = n;
      this.save();
    }
  }

  private save(): void {
    writeJsonAtomic(this.file, this.devices);
  }
}
