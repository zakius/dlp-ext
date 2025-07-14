# yt-dlp Firefox Extension

A Firefox extension that allows you to download videos using yt-dlp directly from your browser.

## Prerequisites

- Firefox browser
- [Bun](https://bun.sh/) (for building the project)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) installed and available in your system's PATH
- `git` and `web-ext` (`npm install --global web-ext`) for the build script.

## Installation

The installation is a two-step process: building the project and then installing the generated components.

### 1. Build the Project

This command packages the extension and compiles the native connector for all supported platforms.

```bash
# First, install dependencies
bun install

# Then, run the build script
bun run build
```

After the build is complete, you will find all the necessary files in the `dist/` directory.

### 2. Install the Extension and Connector

1.  **Install the Native Connector:**
    The build script creates executables for the native connector in the `dist/native/` directory. Simply run the appropriate executable for your platform. The connector will automatically copy itself to the required directory and set up the necessary manifest files for Firefox.

    **Note for Windows users:** The installer attempts to create a registry key. If you encounter errors, please try running the installer as an administrator.

    ```bash
    # On Windows (from a terminal in the project root)
    ./dist/native/ytdlp_connector_windows_x64.exe

    # On Linux/macOS (from a terminal in the project root)
    ./dist/native/ytdlp_connector_linux_x64
    ```

2.  **Install the Firefox Add-on:**
    The packaged extension is a `.zip` file located in the `dist/` directory (e.g., `yt_dlp_downloader-1.0.0.zip`).
    - Open Firefox and navigate to `about:addons`.
    - Click the gear icon and select "Install Add-on From File...".
    - Select the `.zip` file from the `dist/` directory.

## Usage

1.  Navigate to any video page.
2.  Click the extension icon in your toolbar.
3.  Click "Download Current Page".
4.  Monitor the download progress in the popup.
5.  (Optional) Configure the `yt-dlp` executable path and custom arguments by clicking the "Options" button in the popup or by managing the extension from `about:addons`.

## Features

- Download videos directly from your browser
- Real-time progress updates and error reporting
- Cancel downloads
- Configurable `yt-dlp` path and arguments
- Cross-platform support (Windows, Linux, macOS)
- Single-file native connector for easy distribution
- Automatic `yt-dlp` update check on startup

## Known Limitations
- **One download at a time:** The extension only supports one concurrent download. Please wait for the current download to finish before starting a new one.
- **Firefox only:** This extension is built specifically for Firefox and is not compatible with Chrome or other browsers.

## Troubleshooting

If you encounter any issues:

1.  Make sure `yt-dlp` is installed and available in your `PATH`, or the path is set correctly in the extension's options.
2.  Check the Browser Console for any error messages (`Ctrl+Shift+J` in Firefox).
3.  Verify that the native connector was installed correctly by checking for its files in the locations specified by the Mozilla documentation on [native messaging](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging#app_side).
4.  Try reinstalling both the extension and the native connector.
5.  Check for a log file named `ytdlp_connector_ts.log` in your home directory for detailed errors from the connector.

## Development

To modify the extension:

1.  Make your changes to the source files in the `extension/` or `native/` directories.
2.  Run `bun run build` to rebuild the project.
3.  Reload the extension in Firefox. You can do this from the `about:debugging` page ("This Firefox" > "Load Temporary Add-on" and select the `manifest.json` file from the `extension` directory) or by reinstalling the packaged `.zip` file.

## License

MIT License
