import { contextBridge, ipcRenderer } from 'electron';

const EVENTS = new Set(['state', 'command', 'permission', 'find', 'glance', 'extensions', 'update', 'import']);

/** The only bridge between Arbor's UI and the main process. Web pages never get a preload. */
contextBridge.exposeInMainWorld('arbor', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('arbor:call', method, ...args),
  on: (event: string, cb: (...args: unknown[]) => void) => {
    if (!EVENTS.has(event)) throw new Error(`unknown event ${event}`);
    ipcRenderer.on(event, (_e, ...args) => cb(...args));
  },
});
