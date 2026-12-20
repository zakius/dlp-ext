# yt-dlp Firefox Extension

A Firefox extension and single-binary static Go native connector for downloading videos with `yt-dlp`.

## Prerequisites

- Firefox (115+)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation)
- Recommended: `ffmpeg` (merging high-res video+audio, MP3 extraction) and a JS runtime (`deno` recommended by yt-dlp, or `quickjs`/`node`) for full YouTube format support.
- For building from source: Go 1.24+ (and Bun/Node for packaging the `.zip` via `web-ext`).

## Build

```bash
bun install
bun run build
```

This produces:
- `dist/*.zip` — Firefox extension package
- `dist/native/ytdlp_connector_<os>_<arch>` — fully static (`CGO_ENABLED=0`) native connector binaries for Linux, macOS, and Windows

## Installation

1. **Install the Native Connector:**
   Run the binary for your platform with `install`:
   ```bash
   # Linux / macOS
   ./dist/native/ytdlp_connector_linux_amd64 install

   # Windows
   .\dist\native\ytdlp_connector_windows_amd64.exe install
   ```
   It copies itself to Firefox's `NativeMessagingHosts` directory, writes `ytdlp_connector.json`, and registers the Windows HKCU registry key on Windows.

2. **Verify your environment:**
   ```bash
   ~/.mozilla/native-messaging-hosts/ytdlp_connector doctor
   ```

3. **Install the Firefox Add-on:**
   - Open `about:addons` → gear icon → **Install Add-on From File...** → select `dist/*.zip`.
   - For development: `about:debugging` → **This Firefox** → **Load Temporary Add-on** → select `extension/manifest.json`.

## Connector CLI Subcommands

All operations live in the single static binary:
- `ytdlp-connector install` — install binary, manifest, and (on Windows) HKCU registry key
- `ytdlp-connector uninstall` — remove manifest, registry key, and installed binary
- `ytdlp-connector doctor` — verify `yt-dlp`, `ffmpeg`, JS runtime (`deno`/`quickjs`/`node`), and manifest
- `ytdlp-connector update` — run `yt-dlp --update` immediately
- `ytdlp-connector version` — print connector version

## Features

- Parallel downloads with live progress, speed, ETA, and toolbar badge
- Fast starts: while Firefox is open, the connector keeps one idle, pre-loaded `yt-dlp` ready (about 70 MB of RAM), so a download starts in about 50 ms instead of about 0.5 s
- Quick format presets in the popup (*Best*, *1080p*, *Audio MP3*, *Custom*)
- Right-click context menu (*Download link with yt-dlp* / *Download page with yt-dlp*)
- Downloads without your cookies when yt-dlp alone can't get in: after a failed attempt the extension retries with the page as your browser gets it, then with the media the page's player requested (whole files, with picture and sound merged when the player fetched them separately; needs `ffmpeg`). A small script in each page notes which fetched files its players play, so the extension takes exactly those; it reads nothing else and sends nothing anywhere. After that it tries reloading the page in a hidden tab for fresh links. yt-dlp gets your browser's headers but never your cookies; only the cookie setting can send those. `e2e/` tests each step in headless Firefox and Chromium
- Persistent download state across popup close/reopen + optional desktop notifications
- Automatic `PATH` enrichment and JS runtime detection (`deno` → `quickjs` → `node`)
- Non-blocking daily `yt-dlp` update check (gracefully skips package-manager installs)
- One-click diagnostics copy & rotating log file (`~/ytdlp_connector.log`)
- English and Polish UI

## License

MIT License
