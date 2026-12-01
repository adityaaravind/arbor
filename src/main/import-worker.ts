// Worker-thread entry for reading another browser's profile (see import-job.ts). Bundled to dist/import-worker.js.
import { parentPort, workerData } from 'node:worker_threads';
import { runImportJob, type ImportJob } from './import-job';

runImportJob(workerData as ImportJob, phase => parentPort?.postMessage({ type: 'phase', phase }))
  .then(result => parentPort?.postMessage({ type: 'result', result }))
  .catch(err => parentPort?.postMessage({ type: 'fail', message: String((err as Error)?.message ?? err) }));
