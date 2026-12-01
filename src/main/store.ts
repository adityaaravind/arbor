import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/** Tiny debounced JSON persistence in the user-data dir (atomic write via rename). */
export class JsonStore<T extends object> {
  readonly file: string;
  data: T;
  /** True when the file was there when the store loaded (false on a fresh profile). */
  readonly existed: boolean;
  /** What the file held, before defaults were filled in. Lets callers tell "never saved" from "saved as default". */
  readonly loaded: Partial<T>;
  private timer?: NodeJS.Timeout;

  constructor(name: string, defaults: T) {
    this.file = path.join(app.getPath('userData'), `${name}.json`);
    let loaded: Partial<T> = {};
    this.existed = fs.existsSync(this.file);
    try { loaded = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.loaded = loaded && typeof loaded === 'object' ? loaded : {};
    this.data = { ...defaults, ...this.loaded };
  }

  save(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 400);
  }

  flush(): void {
    clearTimeout(this.timer);
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}
