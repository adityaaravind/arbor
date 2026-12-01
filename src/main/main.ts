import { app, protocol } from 'electron';
import path from 'node:path';
import { Browser, cleanUA } from './browser';

protocol.registerSchemesAsPrivileged([
  { scheme: 'arbor', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.setName('Arbor');
// Self-test runs in a throwaway profile so it never touches real browsing data.
if (process.env.ARBOR_SELFTEST) app.setPath('userData', path.join(process.env.ARBOR_SELFTEST, 'profile'));
app.userAgentFallback = cleanUA(app.userAgentFallback);

const urlArg = (argv: string[]) => argv.slice(1).find(a => /^https?:\/\//.test(a));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let browser: Browser | undefined;
  app.on('second-instance', (_e, argv) => {
    const url = urlArg(argv);
    if (url) browser?.openExternalUrl(url); else browser?.win.focus();
  });
  app.on('web-contents-created', (_e, wc) => {
    // Defense in depth: nothing may attach <webview> or escalate its web preferences.
    wc.on('will-attach-webview', e => e.preventDefault());
  });
  app.whenReady().then(() => {
    browser = new Browser(path.join(__dirname, 'pages'), path.join(__dirname, 'ui'), path.join(__dirname, 'preload-ui.js'));
    const url = urlArg(process.argv);
    if (url) browser.openExternalUrl(url);
    if (process.env.ARBOR_ONBOARD_SHOTS) void browser.onboardingTest(process.env.ARBOR_ONBOARD_SHOTS);
    else if (process.env.ARBOR_SELFTEST) void browser.selfTest(process.env.ARBOR_SELFTEST);
  });
  // Pause the quit until every page is really destroyed (see Browser.shutdown).
  let pagesClosed = false;
  app.on('before-quit', e => {
    // An update install has already closed every page (Browser.shutdown), so it quits straight through.
    if (pagesClosed || !browser || browser.installingUpdate) return;
    e.preventDefault();
    void browser.shutdown().finally(() => { pagesClosed = true; app.quit(); });
  });
  app.on('window-all-closed', () => app.quit());
}
