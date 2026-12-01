// Finds other browsers' default profiles on this machine and reads them off the main thread.
// No Electron imports: the main process passes in the platform, base directories and the worker script path.
import fs from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { browserRoots, chromiumDefaultProfile, firefoxProfileDir, pathFor, type BaseDirs } from './browser-paths';
import { runImportJob, type ImportJob, type ImportJobResult, type JobPhase } from './import-job';
import { IMPORT_BROWSERS, IMPORT_FILES, type BrowserFamily, type DetectedBrowser } from '../shared/import';

/** A detected browser, with the profile path the main process keeps to itself (the UI never sees or sends paths). */
export interface FoundBrowser extends DetectedBrowser { family: BrowserFamily; profile?: string }

const isFile = (p: string) => fs.stat(p).then(s => s.isFile(), () => false);
const isDir = (p: string) => fs.stat(p).then(s => s.isDirectory(), () => false);

/** Browsers whose data directory exists, with which data their default profile can give. Never throws. */
export async function detectBrowsers(platform: string, dirs: BaseDirs): Promise<FoundBrowser[]> {
  const roots = browserRoots(platform, dirs);
  const p = pathFor(platform);
  const found: FoundBrowser[] = [];
  for (const b of IMPORT_BROWSERS) {
    for (const root of roots[b.id]) {
      if (!(await isDir(root))) continue;
      let profile: string | null = null;
      if (b.family === 'chromium') profile = chromiumDefaultProfile(platform, root);
      else {
        const ini = await fs.readFile(p.join(root, 'profiles.ini'), 'utf8').catch(() => '');
        profile = ini ? firefoxProfileDir(platform, root, ini) : null;
      }
      if (!profile || !(await isDir(profile))) {
        found.push({ id: b.id, name: b.name, family: b.family, bookmarks: false, history: false, note: 'No default profile found.' });
        break;
      }
      const f = IMPORT_FILES[b.family];
      const bookmarks = await isFile(p.join(profile, f.bookmarks));
      const history = await isFile(p.join(profile, f.history));
      const note = !bookmarks && !history ? 'No bookmarks or history found.' : !bookmarks ? 'No bookmarks found.' : !history ? 'No history found.' : undefined;
      found.push({ id: b.id, name: b.name, family: b.family, profile, bookmarks, history, ...(note ? { note } : {}) });
      break;
    }
  }
  return found;
}

/**
 * Reads a profile in a worker thread. If a worker cannot be started (for example a packaging quirk), the same job
 * runs in-process: its file reads are async, and its SQLite queries are short (bounded by the history limit).
 */
export function readProfile(job: ImportJob, workerFile: string, onPhase: (p: JobPhase) => void): Promise<ImportJobResult> {
  let worker: Worker;
  try { worker = new Worker(workerFile, { workerData: job }); }
  catch { return runImportJob(job, onPhase); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; fn(); void worker.terminate(); } };
    worker.on('message', (m: { type: string; phase?: JobPhase; result?: ImportJobResult; message?: string }) => {
      if (m.type === 'phase' && m.phase) onPhase(m.phase);
      else if (m.type === 'result' && m.result) done(() => resolve(m.result!));
      else if (m.type === 'fail') done(() => reject(new Error(m.message)));
    });
    worker.on('error', err => {
      // A worker that failed to load its script falls back to running in-process.
      if (!settled) { settled = true; runImportJob(job, onPhase).then(resolve, reject); }
      void err;
    });
    worker.on('exit', code => done(() => reject(new Error(`import worker exited (${code})`))));
  });
}
