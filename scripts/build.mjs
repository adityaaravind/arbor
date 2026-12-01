import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/ui', { recursive: true });
const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'es2023' };
await Promise.all([
  build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.js', platform: 'node', format: 'cjs',
    external: ['electron', '@ghostery/*', 'electron-chrome-web-store', 'electron-updater'] }),
  // Reads other browsers' profiles off the main thread (bookmark/history import). node:sqlite is built into Electron's Node.
  build({ ...common, entryPoints: ['src/main/import-worker.ts'], outfile: 'dist/import-worker.js', platform: 'node', format: 'cjs' }),
  build({ ...common, entryPoints: ['src/preload/ui.ts'], outfile: 'dist/preload-ui.js', platform: 'node', format: 'cjs',
    external: ['electron'] }),
  build({ ...common, entryPoints: ['src/renderer/app.ts'], outfile: 'dist/ui/app.js', platform: 'browser', format: 'iife' }),
  build({ ...common, entryPoints: ['src/pages/newtab.ts'], outfile: 'dist/pages/newtab.js', platform: 'browser', format: 'iife' }),
]);
cpSync('src/renderer/index.html', 'dist/ui/index.html');
cpSync('src/renderer/style.css', 'dist/ui/style.css');
cpSync('src/renderer/onboarding.css', 'dist/ui/onboarding.css');
// Page scripts are bundled above; only the .html/.css/assets are copied.
cpSync('src/pages', 'dist/pages', { recursive: true, filter: src => !src.endsWith('.ts') });
cpSync('src/fonts', 'dist/ui/fonts', { recursive: true });
cpSync('src/fonts', 'dist/pages/fonts', { recursive: true });
