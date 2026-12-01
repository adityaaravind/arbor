// Where other browsers keep their default profile, per platform. Pure (node:path only, no fs, no Electron):
// the platform and the base directories are parameters, so every platform can be unit-tested anywhere.
import path from 'node:path';
import { firefoxDefaultProfile, type BrowserId } from '../shared/import';

type Platform = 'linux' | 'darwin' | 'win32' | (string & {});

/** Base directories the profile paths are built from. */
export interface BaseDirs {
  home: string;
  /** Windows %APPDATA% (Roaming). */
  appData: string;
  /** Windows %LOCALAPPDATA%. */
  localAppData: string;
  /** Linux $XDG_CONFIG_HOME, else ~/.config. */
  xdgConfig: string;
  /** macOS ~/Library/Application Support. */
  appSupport: string;
}

/** The path module for a platform, so Windows paths are joined with backslashes even when tested on Linux. */
export const pathFor = (platform: Platform) => (platform === 'win32' ? path.win32 : path.posix);

/**
 * Base directories from the home directory (os.homedir()) and the environment. Environment values are used
 * only when they are absolute paths; otherwise each falls back to its standard location under home.
 */
export function baseDirs(platform: Platform, home: string, env: Record<string, string | undefined> = {}): BaseDirs {
  const p = pathFor(platform);
  const abs = (v: string | undefined) => (v && p.isAbsolute(v) ? v : undefined);
  return {
    home,
    appData: abs(env.APPDATA) ?? p.join(home, 'AppData', 'Roaming'),
    localAppData: abs(env.LOCALAPPDATA) ?? p.join(home, 'AppData', 'Local'),
    xdgConfig: abs(env.XDG_CONFIG_HOME) ?? p.join(home, '.config'),
    appSupport: p.join(home, 'Library', 'Application Support'),
  };
}

/**
 * Candidate data directories per browser, most likely first.
 * Chromium family: the "User Data" directory (the default profile is its "Default" subfolder).
 * Firefox: the directory that holds profiles.ini.
 * Linux also lists the Flatpak and Snap locations of each browser.
 */
export function browserRoots(platform: Platform, d: BaseDirs): Record<BrowserId, string[]> {
  const p = pathFor(platform);
  const j = (...parts: string[]) => p.join(...parts);
  if (platform === 'win32') {
    return {
      chrome: [j(d.localAppData, 'Google', 'Chrome', 'User Data')],
      chromium: [j(d.localAppData, 'Chromium', 'User Data')],
      brave: [j(d.localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')],
      edge: [j(d.localAppData, 'Microsoft', 'Edge', 'User Data')],
      vivaldi: [j(d.localAppData, 'Vivaldi', 'User Data')],
      firefox: [j(d.appData, 'Mozilla', 'Firefox')],
    };
  }
  if (platform === 'darwin') {
    const as = d.appSupport;
    return {
      chrome: [j(as, 'Google', 'Chrome')],
      chromium: [j(as, 'Chromium')],
      brave: [j(as, 'BraveSoftware', 'Brave-Browser')],
      edge: [j(as, 'Microsoft Edge')],
      vivaldi: [j(as, 'Vivaldi')],
      firefox: [j(as, 'Firefox')],
    };
  }
  // Linux and other Unix-likes.
  const cfg = d.xdgConfig, h = d.home;
  const flat = (appId: string, ...rest: string[]) => j(h, '.var', 'app', appId, ...rest);
  return {
    chrome: [j(cfg, 'google-chrome'), flat('com.google.Chrome', 'config', 'google-chrome')],
    chromium: [j(cfg, 'chromium'), j(h, 'snap', 'chromium', 'common', 'chromium'), flat('org.chromium.Chromium', 'config', 'chromium')],
    brave: [j(cfg, 'BraveSoftware', 'Brave-Browser'), j(h, 'snap', 'brave', 'current', '.config', 'BraveSoftware', 'Brave-Browser'), flat('com.brave.Browser', 'config', 'BraveSoftware', 'Brave-Browser')],
    edge: [j(cfg, 'microsoft-edge'), flat('com.microsoft.Edge', 'config', 'microsoft-edge')],
    vivaldi: [j(cfg, 'vivaldi'), flat('com.vivaldi.Vivaldi', 'config', 'vivaldi')],
    firefox: [j(h, '.mozilla', 'firefox'), j(cfg, 'mozilla', 'firefox'), j(h, 'snap', 'firefox', 'common', '.mozilla', 'firefox'), flat('org.mozilla.firefox', '.mozilla', 'firefox')],
  };
}

/** A Chromium-family browser's default profile directory inside its data directory. */
export function chromiumDefaultProfile(platform: Platform, root: string): string {
  return pathFor(platform).join(root, 'Default');
}

/** The default Firefox profile directory from profiles.ini text, resolved against the directory that holds it. */
export function firefoxProfileDir(platform: Platform, root: string, iniText: string): string | null {
  const prof = firefoxDefaultProfile(iniText);
  if (!prof) return null;
  const p = pathFor(platform);
  // profiles.ini always writes relative paths with forward slashes; normalize keeps them native on Windows.
  return prof.relative ? p.join(root, ...prof.path.split('/')) : p.normalize(prof.path);
}
