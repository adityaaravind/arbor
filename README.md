<p align="center"><img src="assets/icon.png" width="96" alt="Arbor logo"></p>
<h1 align="center">Arbor</h1>
<p align="center"><b>A browser where your browsing is a graph, with security you can actually read.</b><br>
Chromium engine · vertical tabs · isolated spaces · live Trail Graph · built-in Security Center</p>

<p align="center">
<a href="https://github.com/adityaaravind/arbor/releases"><img src="https://img.shields.io/github/v/release/adityaaravind/arbor?include_prereleases&label=release" alt="Latest release"></a>
<a href="https://github.com/adityaaravind/arbor/actions/workflows/ci.yml"><img src="https://github.com/adityaaravind/arbor/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
<a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs welcome"></a>
</p>

<p align="center"><img src="docs/screenshots/browser.png" width="820" alt="Arbor"></p>

> **Status: beta. Free and open source (MIT).** Downloads for Linux, Windows and macOS (Apple Silicon and Intel) are on the [releases page](https://github.com/adityaaravind/arbor/releases). Arbor collects no telemetry. The only network requests it makes in the background are update checks, which you can turn off, and the tracker filter-list download.

## Welcome to Arbor

Arbor is a web browser built around one idea: your browsing is not a flat list of tabs, it is a tree that grows as you explore.

Every page you visit becomes a node. Every link you follow becomes a branch. Over a day or a month of research, those branches form a living map of how you got where you are, which you can open, search, replay and share. Arbor runs on the same stable Chromium engine as Chrome and Edge, so your sites, extensions and bookmarks work as you expect. Around that engine it adds the parts most browsers leave out:

- **A Trail Graph** that shows how your pages connect, with paths, pins, focus mode and a replay of your session.
- **A Security Center** that grades every site in plain language and blocks trackers, lookalike domains and risky downloads.
- **Isolated spaces** for work, personal and anything else, each with its own logins.
- **A calm, vertical-tab interface** with a command palette, Glance previews and side-by-side split view.

Arbor is free, open source (MIT), and collects no telemetry. It is in beta: the core browsing is solid, and the design is still growing. Feedback and contributions are welcome.

## Why Arbor?

I studied the most-upvoted issues and ideas in [Zen Browser](https://github.com/zen-browser/desktop). People love its calm, vertical-tab design, but they keep hitting the same walls: freezes and crashes on a fast-moving Gecko fork, no Chrome extensions, spaces that can't be exported, locked-in shortcuts, and `policies.json` getting overwritten on update.

Arbor keeps the calm design, moves to the stable Chromium engine, and adds two things no mainstream browser ships:

### Trail Graph

<p align="center"><img src="docs/screenshots/trail-graph.png" width="760" alt="Trail Graph"></p>

Every page you visit is a node, and every "came from" is an edge. Following a link draws a solid edge; opening it in a new tab draws a dashed one. Revisiting a page reuses its node, so a research session grows into a real graph, Obsidian-style. Pages cluster around site hubs and are colored by space.

- Click a node to jump to its tab, or reopen it if the tab is closed
- Filter by this session, the last 7 days, or all time; search to highlight
- Drag, zoom and pan. All data stays on your device.

### Saved Trails
Right-click any page in the graph and choose **Save trail from here** to keep that research path: the page plus everything you reached from it. Reopen it later as its own space of lazily loaded tabs, or **export it as a Markdown tree** to paste into Obsidian or your notes.

<p align="center"><img src="docs/screenshots/saved-trails.png" width="70%" alt="Saved trails"></p>

### Security Center
One panel for everyday users and for IT.

| | |
|---|---|
| **Shield score (A–F)** per site | HTTPS, trackers, lookalike risk and granted permissions, explained in plain language |
| **Tracker & ad blocking** | Network-level blocking (Ghostery engine, EasyList/EasyPrivacy-class lists) with per-site counts and an on/off switch per site |
| **Phishing & lookalike detection** | On-device: punycode/IDN homographs, Cyrillic look-alikes, digit swaps (`paypa1`), typo-squats (`gooogle`), brand-in-subdomain tricks (`paypal.com.verify.io`). 35 unit tests. |
| **HTTPS-only mode** | Upgrades every navigation and warns before falling back to HTTP |
| **Password breach check** | Have I Been Pwned with k-anonymity: only 5 hex characters of a SHA-1 hash leave the device, and responses are padded |
| **Permission prompts + audit log** | Camera, mic, location, notifications, clipboard and more. Remembered per origin and revocable, with a full log. |
| **Risky download warning** | Executables trigger a confirmation that flags insecure or suspicious sources |
| **Isolated spaces** | Each space is its own cookie jar (container), so Work logins never see Personal browsing |
| **Enterprise policies** | `/etc/arbor/policies.json` locks settings and blocks domains; updates never overwrite it |
| **Extension audit** | Plain-language risk rating for every installed extension; enterprise allowlist/blocklist |
| **Exportable report** | A JSON security report for audits, including extensions |

<p align="center"><img src="docs/screenshots/phishing-block.png" width="49%" alt="Phishing block"> <img src="docs/screenshots/security-center.png" width="49%" alt="Security Center"></p>

### Glance & Split View
**Shift-click** any link, or right-click and choose *Open Link in Glance*, to preview it in a floating window over a dimmed snapshot of your page. Press `Ctrl+Enter` to promote it to a real tab without reloading (the most-upvoted Zen request), `Ctrl+Shift+Enter` to open it **side by side**, or `Esc` to dismiss. Split any two tabs with `Ctrl+Shift+E` and drag the divider to resize.

<p align="center"><img src="docs/screenshots/glance.png" width="49%" alt="Glance preview"> <img src="docs/screenshots/split-view.png" width="49%" alt="Split view"></p>

### Search your way
Use any search engine: built-ins include DuckDuckGo (the default), Brave, Startpage, Kagi and Ecosia, or add your own by URL. Keyword shortcuts search one engine on the spot: `w mycelium` (Wikipedia), `gh arbor` (GitHub), `yt …` (YouTube). As you type, the address bar suggests your **open tabs, history and saved trails**, ranked entirely on your device. You can even [run your own search engine](docs/SEARCH.md#run-your-own-search-engine-searxng) with SearXNG.

<p align="center"><img src="docs/screenshots/suggestions.png" width="70%" alt="Address bar suggestions"></p>

### Chrome extensions, audited
Extension icons sit in the sidebar, and clicking one opens its popup. Install extensions straight from the **Chrome Web Store**, something Firefox-based browsers like Zen can't do. Before anything installs, Arbor shows in plain language what the extension will be able to do. **Security Center → Extensions** rates every installed extension as high, medium or low risk: *"Read and change all your data on every website"* or *"Read your browsing history"*, not raw permission names. Admins can set `extensionAllowlist`, `extensionBlocklist` or `extensionInstallBlocked` in `policies.json`.

<p align="center"><img src="docs/screenshots/extensions.png" width="70%" alt="Extension audit"></p>

> **Beta limits:** Electron implements only part of Chrome's extension API. Content-script extensions (Dark Reader, site customizers) work well. Popups open, but extensions that rely on missing APIs such as `chrome.tabs` may not fully work. This affects some password managers, and Dark Reader's own popup ([#4](https://github.com/adityaaravind/arbor/issues/4)). Electron also lacks `declarativeNetRequest`, so MV3 ad blockers won't run, but Arbor's built-in shield covers that. See [ADR-002](docs/ADR-002-extensions.md).

### Zen-class UX
Light and dark themes follow your system, or pick one in Security Center → Data.

<p align="center"><img src="docs/screenshots/light-theme.png" width="70%" alt="Light theme"></p>

Vertical tabs with pinned favicons, drag to reorder, **spaces** with emoji and color (the whole UI tints to match), **compact mode** (`Ctrl+\`, hover the left edge to peek), a **command palette** (`Ctrl+K`) over tabs, trail history and commands, **tab sleep** (idle tabs unload after 30 minutes; restored sessions load lazily), find in page, audio indicators and mute, and space export/import.

## Install

Arbor is free and open source. Every build comes from public GitHub Actions on each tag, with checksums in `SHA256SUMS-*.txt` on the [release](https://github.com/adityaaravind/arbor/releases).

**macOS** (Apple Silicon and Intel) with [Homebrew](https://brew.sh):
```bash
brew tap adityaaravind/arbor https://github.com/adityaaravind/arbor
brew install --cask arbor
```
Or download the `.dmg` for your chip (`arm64` for Apple Silicon, `x64` for Intel). Arbor is ad-hoc signed, not notarized, because notarization requires a paid Apple account. The first time, right-click Arbor in Applications and choose *Open*. The Homebrew cask skips this step.

**Windows** with [Scoop](https://scoop.sh):
```powershell
scoop bucket add arbor https://github.com/adityaaravind/arbor
scoop install arbor/arbor
```
Or run `Arbor-Setup-<version>-x64.exe`. The installer is unsigned, so SmartScreen may warn you: choose *More info → Run anyway*. The installer version updates itself; the Scoop version updates with `scoop update arbor`.

**Linux**
- **Debian / Ubuntu:** `sudo apt install ./arbor_<version>_amd64.deb`
- **Arch:** build the AUR recipe in [`packaging/aur`](packaging/aur/PKGBUILD) with `makepkg -si`
- **Any distro:** AppImage, which updates itself:
  ```bash
  chmod +x Arbor-<version>-x86_64.AppImage && ./Arbor-<version>-x86_64.AppImage
  # no libfuse2?  APPIMAGE_EXTRACT_AND_RUN=1 ./Arbor-<version>-x86_64.AppImage
  ```

## Keyboard

Every shortcut below can be changed or disabled in **Security Center → Shortcuts** (a top Zen request). Bindings need Ctrl or Alt (or an F-key), so typing is never hijacked, and conflicts are resolved by moving the key to the new command.


| Keys | Action | Keys | Action |
|---|---|---|---|
| `Ctrl T` / `Ctrl W` | new / close tab | `Ctrl Shift T` | reopen closed tab |
| `Ctrl L` | address bar | `Ctrl K` | command palette |
| `Ctrl Shift G` | Trail Graph | `Ctrl Shift S` | Security Center |
| `Ctrl \` | compact mode | `Ctrl F` | find in page |
| `Ctrl 1–9` | jump to tab | `Ctrl Alt 1–9` | switch space |
| `Ctrl Tab` | next tab | `Alt ← / →` | back / forward |
| `Shift click` | Glance a link | `Ctrl Enter` / `Ctrl Shift Enter` | Glance → tab / split |
| `Ctrl Shift E` | split view on/off | `Esc` | close Glance |

## Architecture

```
BaseWindow
├── UI view (WebContentsView)        src/renderer: sidebar, palette, graph, Security Center
│     └── preload: one allow-listed IPC method channel (contextBridge)
└── Tab views (WebContentsView × N)  sandboxed, contextIsolation, no preload, no node
Main process (src/main)
├── browser.ts        tabs, spaces, layout, sessions, keyboard, IPC surface
├── trail.ts          Trail Graph store (nodes = pages, edges = navigations)
├── policy.ts         enterprise policy loader (read-only)
└── security/
    ├── shield.ts     single composed webRequest pipeline: policy block → phishing screen → HTTPS upgrade → tracker blocking
    ├── lookalike.ts  on-device phishing heuristics
    ├── permissions.ts prompts, remembered decisions, audit log
    └── breach.ts     HIBP k-anonymity client
```

**Security model:** web content runs in sandboxed renderers with no preload and no IPC access. The UI bridge rejects calls from any sender but the UI view, and methods are looked up from a fixed table. `<webview>` attachment is blocked globally. Internal `arbor://` pages are served from a fixed directory with path-traversal checks. Each space uses its own persistent partition.

**Why Chromium and not a Gecko fork?** See [ADR-001](docs/ADR-001-engine.md): stability and extension compatibility were the top Zen complaints, and a fork would put all the effort into the build instead of the product.

## Enterprise policy example

```json
{
  "organization": "Acme Corp",
  "httpsOnly": true,
  "blockTrackers": true,
  "phishingProtection": true,
  "blockedDomains": ["example-gambling.com"],
  "disableDevTools": true,
  "extensionBlocklist": ["<extension-id>"],
  "extensionInstallBlocked": false,
  "homepage": "https://intranet.acme.example"
}
```

Put it at `/etc/arbor/policies.json` (system) or `~/.config/Arbor/policies.json` (user). Policy keys are applied, then shown as *Managed by your organization* in the Security Center.

## Develop

```bash
npm install
npm start          # build + run
npm test           # phishing detector, shortcuts, trails, extension risk (106 tests)
npm run typecheck
npm run dist       # AppImage → release/
ARBOR_SELFTEST=/tmp/arbor-shots npm start   # scripted UI run in a throwaway profile
scripts/composite.sh /tmp/arbor-shots        # stitch captured layers into full-window screenshots
```

## Roadmap

- **v0.2:** ~~split view~~, ~~Glance~~, ~~editable shortcuts~~, saved trails, policy-managed extension allowlist
- **v0.3:** ~~saved trails~~, ~~Windows and macOS builds~~
- **v0.4:** ~~Chrome extensions (Web Store installs) with an extension-permission audit~~
- **v0.5:** ~~extension toolbar popups~~, ~~automatic updates~~, ~~open-source contributor setup~~, ~~redesign (top address bar, native window controls, bundled Geist font, Lucide icons)~~
- **v0.6:** custom search engines and keyword shortcuts, local address-bar suggestions, free installs via Homebrew / Scoop / .deb / AUR, light theme
- **Later:** end-to-end encrypted sync, shareable trails

## Contributing

Arbor is open source and contributions are welcome: code, bug reports, phishing domains the detector misses, docs, design.

- Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup, project layout and the PR checklist
- Pick up a [`good first issue`](https://github.com/adityaaravind/arbor/labels/good%20first%20issue) or [`help wanted`](https://github.com/adityaaravind/arbor/labels/help%20wanted) issue
- Ask questions and share ideas in [Discussions](https://github.com/adityaaravind/arbor/discussions)
- Report vulnerabilities **privately**: see [SECURITY.md](SECURITY.md)

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Credits

- [Geist and Geist Mono](https://vercel.com/font) by Vercel: SIL Open Font License 1.1, bundled in `src/fonts/`
- [Lucide](https://lucide.dev) icons: ISC License
- [Ghostery adblocker](https://github.com/ghostery/adblocker): tracker blocking engine (MPL-2.0)
- [electron-chrome-web-store](https://github.com/samuelmaddock/electron-browser-shell): Chrome Web Store installs (MIT)

## License

[MIT](LICENSE) © Aditya Aravind
