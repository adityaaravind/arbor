// Reads one browser profile's bookmarks and history. Runs in a worker thread (import-worker.ts) so the main
// process stays responsive; falls back to running in-process when a worker cannot be started.
//
// Safety rules, enforced here:
// - Only the files in IMPORT_FILES are read: "Bookmarks" and "History" (Chromium family), "places.sqlite" (Firefox).
//   Login Data, Cookies, Web Data, logins.json, key4.db, cookies.sqlite, formhistory.sqlite and extension storage
//   are never opened, copied or listed.
// - Source files are only ever read: fs.readFile and fs.copyFile (which opens the source read-only).
// - SQLite files are copied into a private temp directory first (the browser may be running and holding a lock),
//   opened there, and the temp directory is removed afterwards, whatever happens.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  IMPORT_FILES, parseChromiumBookmarks, chromiumHistoryRows, firefoxHistoryRows, parseFirefoxBookmarks,
  type BrowserFamily, type FirefoxBookmarkRow, type ImportedBookmark, type ImportedPage,
} from '../shared/import';

export interface ImportJob {
  family: BrowserFamily;
  /** Profile directory (resolved by the main process from the platform's standard locations). */
  profile: string;
  /** Display name for messages, e.g. "Google Chrome". */
  name: string;
  bookmarks: boolean;
  history: boolean;
  historyLimit: number;
}
export interface ImportJobResult { bookmarks?: ImportedBookmark[]; pages?: ImportedPage[]; errors: string[] }
export type JobPhase = 'copying' | 'bookmarks' | 'history';

const MAX_BOOKMARKS_FILE = 64 * 1024 * 1024;

/** A plain-words reason for a failure, per kind of data. */
function explain(err: unknown, what: 'Bookmarks' | 'History', browser: string): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  const msg = String((err as Error)?.message ?? err);
  if (code === 'ENOENT') return `${what}: nothing to import (no ${what.toLowerCase()} file in the default profile).`;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || /locked|busy/i.test(msg))
    return `${what}: ${browser} is using the file. Close ${browser} and try again.`;
  if (/not a database|malformed|corrupt|JSON|Unexpected token|Not a Chromium/i.test(msg))
    return `${what}: the file could not be read (it looks damaged).`;
  return `${what}: could not be read (${msg.slice(0, 120)}).`;
}

/** Copies a SQLite file and its journal/WAL (if any) into dir. The source is opened read-only by copyFile. */
async function copyDatabase(src: string, dir: string): Promise<string> {
  const dest = path.join(dir, path.basename(src));
  await fs.copyFile(src, dest);
  for (const suffix of ['-wal', '-journal']) {
    try { await fs.copyFile(src + suffix, dest + suffix); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return dest;
}

/** Opens a copied database, runs fn, and always closes it. */
function withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

export async function runImportJob(job: ImportJob, onPhase: (p: JobPhase) => void = () => {}): Promise<ImportJobResult> {
  const out: ImportJobResult = { errors: [] };
  if (!job.bookmarks && !job.history) return out;
  const files = IMPORT_FILES[job.family];
  let tmp: string | undefined;
  const tempDir = async () => (tmp ??= await fs.mkdtemp(path.join(os.tmpdir(), 'arbor-import-')));
  try {
    if (job.family === 'chromium') {
      if (job.bookmarks) {
        onPhase('bookmarks');
        try {
          const file = path.join(job.profile, files.bookmarks);
          const st = await fs.stat(file);
          if (st.size > MAX_BOOKMARKS_FILE) throw new Error('Bookmarks file is too large');
          out.bookmarks = parseChromiumBookmarks(JSON.parse(await fs.readFile(file, 'utf8')));
        } catch (e) { out.errors.push(explain(e, 'Bookmarks', job.name)); }
      }
      if (job.history) {
        try {
          onPhase('copying');
          const db = await copyDatabase(path.join(job.profile, files.history), await tempDir());
          onPhase('history');
          out.pages = withDb(db, d => {
            const st = d.prepare('SELECT url, title, visit_count, last_visit_time FROM urls WHERE hidden = 0 AND last_visit_time > 0 ORDER BY last_visit_time DESC LIMIT ?');
            st.setReadBigInts(true);   // WebKit microsecond times are larger than 2^53
            return chromiumHistoryRows(st.all(job.historyLimit) as Parameters<typeof chromiumHistoryRows>[0]);
          });
        } catch (e) { out.errors.push(explain(e, 'History', job.name)); }
      }
    } else {
      let db: string | undefined;
      try {
        onPhase('copying');
        db = await copyDatabase(path.join(job.profile, files.history), await tempDir());
      } catch (e) {
        if (job.bookmarks) out.errors.push(explain(e, 'Bookmarks', job.name));
        if (job.history) out.errors.push(explain(e, 'History', job.name));
      }
      if (db) {
        if (job.bookmarks) {
          onPhase('bookmarks');
          try {
            out.bookmarks = withDb(db, d => parseFirefoxBookmarks(d.prepare(
              'SELECT b.id AS id, b.type AS type, b.parent AS parent, b.title AS title, b.guid AS guid, b.dateAdded AS dateAdded, p.url AS url FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk',
            ).all() as unknown as FirefoxBookmarkRow[]));
          } catch (e) { out.errors.push(explain(e, 'Bookmarks', job.name)); }
        }
        if (job.history) {
          onPhase('history');
          try {
            out.pages = withDb(db, d => firefoxHistoryRows(d.prepare(
              'SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE hidden = 0 AND visit_count > 0 AND last_visit_date IS NOT NULL ORDER BY last_visit_date DESC LIMIT ?',
            ).all(job.historyLimit) as Parameters<typeof firefoxHistoryRows>[0]));
          } catch (e) { out.errors.push(explain(e, 'History', job.name)); }
        }
      }
    }
  } finally {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  return out;
}
