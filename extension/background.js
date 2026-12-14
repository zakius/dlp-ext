if (typeof globalThis.browser === "undefined") {
    globalThis.browser = globalThis.chrome;
}

const NATIVE_HOST_NAME = "ytdlp_connector";
const MIN_CONNECTOR_VERSION = "2.0.0";
const MAX_HISTORY_ITEMS = 25;

const DEFAULT_SETTINGS = {
    ytdlpPath: "yt-dlp",
    downloadDir: "",
    chromiumExtDir: "",
    defaultPreset: "best",
    cookieMode: "ask", // "never" | "ask" | "auto"
    ytdlpArgs: "",
    uiLanguage: "auto", // "auto" | "pl" | "en"
    notificationsEnabled: true,
    autoUpdateYtdlp: true,
};

const BG_I18N = {
    en: {
        menuDownloadLink: "Download link with yt-dlp",
        menuDownloadPage: "Download page with yt-dlp",
        notifComplete: "Download complete",
        notifAlreadyExists: "File already exists",
        notifFailed: "Download failed",
        notifConnectorUpdate: "Connector update available",
        notifConnectorUpdateBody: "A newer ytdlp-connector (v{version}) is available. Open the extension popup to update.",
        invalidUrl: "Only http:// and https:// URLs can be downloaded.",
        disconnected: "Native connector disconnected.",
        diagTimeout: "Timed out waiting for diagnostics from native connector.",
    },
    pl: {
        menuDownloadLink: "Pobierz link przez yt-dlp",
        menuDownloadPage: "Pobierz stronę przez yt-dlp",
        notifComplete: "Pobieranie zakończone",
        notifAlreadyExists: "Plik już istnieje",
        notifFailed: "Błąd pobierania",
        notifConnectorUpdate: "Dostępna aktualizacja konektora",
        notifConnectorUpdateBody: "Dostępna jest nowa wersja konektora (v{version}). Otwórz wtyczkę, aby zaktualizować.",
        invalidUrl: "Obsługiwane są tylko adresy http:// i https://.",
        disconnected: "Konektor natywny został rozłączony.",
        diagTimeout: "Przekroczono czas oczekiwania na diagnostykę z konektora.",
    },
};

let cachedUiLanguage = "auto";

function resolveLanguage(pref = cachedUiLanguage) {
    if (pref === "pl" || pref === "en") return pref;
    const candidates = [
        browser.i18n?.getUILanguage?.(),
        typeof navigator !== "undefined" ? navigator.language : "",
        ...(typeof navigator !== "undefined" && Array.isArray(navigator.languages) ? navigator.languages : []),
    ].filter(Boolean);
    for (const c of candidates) {
        const lower = String(c).toLowerCase();
        if (lower.startsWith("pl")) return "pl";
        if (lower.startsWith("en")) return "en";
    }
    return "en";
}

function bgT(key, vars = null) {
    const lang = resolveLanguage();
    let str = BG_I18N[lang][key] || BG_I18N.en[key] || key;
    if (vars) {
        for (const [k, v] of Object.entries(vars)) {
            str = str.replaceAll(`{${k}}`, String(v));
        }
    }
    return str;
}

function compareSemver(a, b) {
    const parse = (v) =>
        String(v || "0.0.0")
            .replace(/^v/, "")
            .split(/[-+]/)[0]
            .split(".")
            .map((n) => parseInt(n, 10) || 0);
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
}

let port = null;
let portHelloAcked = false;
let helloWatchdogTimer = null;
let badgeClearTimer = null;
let pendingDiagnosticsResolver = null;
let didCheckUpdateThisSession = false;
let didCheckConnectorUpdateThisSession = false;
let manualConnectorCheckPending = false;

let state = {
    connected: false,
    connectionError: null,
    connectorInfo: null,
    connectorOutdated: false,
    minConnectorVersion: MIN_CONNECTOR_VERSION,
    connectorUpdate: null,
    extensionUpdate: null,
    updateStatus: null,
    busyAction: null, // "self-update" | "setup-tools" | null
    busyProgress: null, // { action, tool, stage, percent, message }
    downloads: [],
};

const sessionStore = browser.storage.session || browser.storage.local;

async function loadSessionState() {
    try {
        const saved = await sessionStore.get("dlState");
        if (saved && saved.dlState) {
            state.downloads = Array.isArray(saved.dlState.downloads) ? saved.dlState.downloads : [];
            state.connectorInfo = saved.dlState.connectorInfo || null;
            state.connectorUpdate = saved.dlState.connectorUpdate || null;
            state.updateStatus = saved.dlState.updateStatus || null;
            if (!port) {
                for (const d of state.downloads) {
                    if (d.status === "starting" || d.status === "downloading") {
                        d.status = "error";
                        d.error = bgT("disconnected");
                    }
                }
            }
        }
    } catch (err) {
        console.error("Failed to load session state:", err);
    }
}

async function persistSessionState() {
    try {
        await sessionStore.set({
            dlState: {
                downloads: state.downloads.slice(0, MAX_HISTORY_ITEMS),
                connectorInfo: state.connectorInfo,
                connectorUpdate: state.connectorUpdate,
                updateStatus: state.updateStatus,
            },
        });
    } catch (err) {
        console.error("Failed to persist session state:", err);
    }
}

async function getSettings() {
    const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
    const merged = { ...DEFAULT_SETTINGS, ...stored };
    cachedUiLanguage = merged.uiLanguage || "auto";
    return merged;
}

function broadcastState() {
    browser.runtime.sendMessage({ type: "state-update", state }).catch(() => {
        // Popup is closed; ignore expected error.
    });
}

function updateBadge(flashText = null, flashColor = null) {
    if (badgeClearTimer) {
        clearTimeout(badgeClearTimer);
        badgeClearTimer = null;
    }

    const active = state.downloads.filter(
        (d) => d.status === "starting" || d.status === "downloading" || d.status === "processing"
    );
    if (active.length === 1) {
        const pct = Math.round(active[0].percent || 0);
        browser.action.setBadgeText({ text: pct > 0 ? `${pct}%` : "..." });
        browser.action.setBadgeBackgroundColor({ color: "#2563eb" });
        return;
    }
    if (active.length > 1) {
        browser.action.setBadgeText({ text: String(active.length) });
        browser.action.setBadgeBackgroundColor({ color: "#2563eb" });
        return;
    }

    if (flashText) {
        browser.action.setBadgeText({ text: flashText });
        browser.action.setBadgeBackgroundColor({ color: flashColor || "#16a34a" });
        badgeClearTimer = setTimeout(() => {
            if (state.connectorOutdated || state.connectorUpdate?.available) {
                browser.action.setBadgeText({ text: "↑" });
                browser.action.setBadgeBackgroundColor({ color: "#d97706" });
            } else {
                browser.action.setBadgeText({ text: "" });
            }
            badgeClearTimer = null;
        }, 4000);
        return;
    }

    if (state.connectorOutdated || state.connectorUpdate?.available) {
        browser.action.setBadgeText({ text: "↑" });
        browser.action.setBadgeBackgroundColor({ color: "#d97706" });
        return;
    }

    browser.action.setBadgeText({ text: "" });
}

async function maybeNotify(title, message) {
    try {
        const settings = await getSettings();
        if (!settings.notificationsEnabled) return;
        await browser.notifications.create({
            type: "basic",
            iconUrl: browser.runtime.getURL("icons/icon-48.png"),
            title,
            message: message.slice(0, 240),
        });
    } catch (err) {
        console.error("Notification error:", err);
    }
}

function findDownload(id) {
    return state.downloads.find((d) => d.id === id);
}

function upsertDownload(entry) {
    const idx = state.downloads.findIndex((d) => d.id === entry.id);
    if (idx === -1) {
        state.downloads.unshift(entry);
        if (state.downloads.length > MAX_HISTORY_ITEMS) {
            state.downloads = state.downloads.slice(0, MAX_HISTORY_ITEMS);
        }
    } else {
        state.downloads[idx] = { ...state.downloads[idx], ...entry };
    }
}

function ensureNativeConnection(settings) {
    if (port) return true;

    portHelloAcked = false;
    if (helloWatchdogTimer) {
        clearTimeout(helloWatchdogTimer);
        helloWatchdogTimer = null;
    }

    try {
        port = browser.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
        port = null;
        state.connected = false;
        state.connectorInfo = null;
        state.connectionError = err?.message || bgT("disconnected");
        broadcastState();
        return false;
    }

    state.connectionError = null;
    const currentPort = port;

    helloWatchdogTimer = setTimeout(() => {
        if (port === currentPort && !portHelloAcked) {
            state.connected = false;
            state.connectorInfo = null;
            state.connectionError = bgT("disconnected");
            broadcastState();
        }
    }, 8000);

    currentPort.onMessage.addListener(handleNativeMessage);
    currentPort.onDisconnect.addListener((disconnectedPort) => {
        if (helloWatchdogTimer) {
            clearTimeout(helloWatchdogTimer);
            helloWatchdogTimer = null;
        }
        const rawErr =
            disconnectedPort?.error?.message ||
            browser.runtime.lastError?.message ||
            "";
        const errMsg = rawErr || bgT("disconnected");
        const wasSelfUpdating = state.busyAction === "self-update";
        const failedHandshake = !portHelloAcked;

        if (port === currentPort) {
            port = null;
        }
        portHelloAcked = false;
        state.connected = false;

        let hadActive = false;
        for (const d of state.downloads) {
            if (d.status === "starting" || d.status === "downloading") {
                hadActive = true;
                d.status = "error";
                d.error = errMsg;
            }
        }
        if (!wasSelfUpdating && (failedHandshake || hadActive || Boolean(rawErr))) {
            state.connectionError = errMsg;
            if (failedHandshake) {
                state.connectorInfo = null;
            }
        }
        if (pendingDiagnosticsResolver) {
            pendingDiagnosticsResolver({ error: errMsg });
            pendingDiagnosticsResolver = null;
        }
        updateBadge(hadActive ? "!" : null, "#dc2626");
        persistSessionState();
        broadcastState();
    });

    try {
        currentPort.postMessage({ type: "hello", ytdlpPath: settings.ytdlpPath });
        if (settings.autoUpdateYtdlp && !didCheckUpdateThisSession) {
            didCheckUpdateThisSession = true;
            currentPort.postMessage({ type: "check_update", ytdlpPath: settings.ytdlpPath, force: false });
        }
        if (!didCheckConnectorUpdateThisSession) {
            didCheckConnectorUpdateThisSession = true;
            currentPort.postMessage({ type: "check_connector_update" });
        }
    } catch (err) {
        if (helloWatchdogTimer) {
            clearTimeout(helloWatchdogTimer);
            helloWatchdogTimer = null;
        }
        port = null;
        state.connected = false;
        state.connectorInfo = null;
        state.connectionError = err?.message || bgT("disconnected");
        broadcastState();
        return false;
    }

    return true;
}

function handleNativeMessage(msg) {
    switch (msg.type) {
        case "hello_ack": {
            portHelloAcked = true;
            if (helloWatchdogTimer) {
                clearTimeout(helloWatchdogTimer);
                helloWatchdogTimer = null;
            }
            state.connected = true;
            state.connectionError = null;
            state.busyAction = null;
            state.connectorInfo = {
                version: msg.version,
                defaultDownloadDir: msg.defaultDownloadDir,
                tools: msg.tools,
            };
            state.connectorOutdated = compareSemver(msg.version, MIN_CONNECTOR_VERSION) < 0;
            if (state.connectorUpdate?.latestVersion && compareSemver(state.connectorUpdate.latestVersion, msg.version) <= 0) {
                state.connectorUpdate = null;
            }
            updateBadge();
            persistSessionState();
            broadcastState();
            break;
        }

        case "connector_update_info": {
            state.connectorUpdate = msg.info || null;
            const extVer = browser.runtime.getManifest?.()?.version || "0.0.0";
            if (msg.info?.latestVersion && compareSemver(msg.info.latestVersion, extVer) > 0) {
                state.extensionUpdate = {
                    available: true,
                    currentVersion: extVer,
                    latestVersion: msg.info.latestVersion,
                    chromiumZipUrl: msg.info.chromiumZipUrl || "",
                    firefoxXpiUrl: msg.info.firefoxXpiUrl || "",
                    releaseUrl: msg.info.releaseUrl || "",
                };
            } else {
                state.extensionUpdate = null;
            }
            if (msg.info?.available && msg.info?.latestVersion) {
                maybeNotify(
                    bgT("notifConnectorUpdate"),
                    bgT("notifConnectorUpdateBody", { version: msg.info.latestVersion })
                );
            } else if (manualConnectorCheckPending && !state.extensionUpdate?.available) {
                state.updateStatus = {
                    status: "up_to_date",
                    code: "all_up_to_date",
                    version: extVer,
                    message: `Extension & connector are up to date (v${extVer}).`,
                    at: Date.now(),
                };
            }
            manualConnectorCheckPending = false;
            updateBadge();
            persistSessionState();
            broadcastState();
            break;
        }

        case "ext_update_result": {
            state.busyAction = null;
            state.busyProgress = null;
            state.updateStatus = {
                status: msg.status,
                code: msg.code || (msg.status === "updated" ? "ext_updated" : "ext_update_failed"),
                version: msg.version || "",
                message: msg.message,
                at: Date.now(),
            };
            if (msg.status === "updated") {
                state.extensionUpdate = null;
                persistSessionState();
                broadcastState();
                setTimeout(() => {
                    browser.runtime.reload();
                }, 400);
                break;
            }
            persistSessionState();
            broadcastState();
            break;
        }

        case "self_update_result": {
            state.busyProgress = null;
            state.updateStatus = {
                status: msg.status,
                code: msg.code || "",
                version: msg.version || "",
                message: msg.message,
                at: Date.now(),
            };
            if (msg.status === "updated") {
                state.connectorUpdate = null;
                state.connectorOutdated = false;
                if (msg.restartRequired) {
                    setTimeout(async () => {
                        state.busyAction = null;
                        const settings = await getSettings();
                        ensureNativeConnection(settings);
                    }, 700);
                } else {
                    state.busyAction = null;
                }
            } else {
                state.busyAction = null;
            }
            updateBadge();
            persistSessionState();
            broadcastState();
            break;
        }

        case "setup_progress": {
            state.busyProgress = {
                action: msg.action || state.busyAction,
                tool: msg.tool || "",
                stage: msg.stage || "",
                percent: typeof msg.percent === "number" ? msg.percent : 0,
                message: msg.message || "",
            };
            broadcastState();
            break;
        }

        case "setup_result": {
            state.busyAction = null;
            state.busyProgress = null;
            if (msg.tools && state.connectorInfo) {
                state.connectorInfo.tools = msg.tools;
            }
            state.updateStatus = {
                status: msg.status,
                code: msg.code || (msg.status === "ok" ? "setup_ok" : "setup_failed"),
                message: msg.message,
                at: Date.now(),
            };
            persistSessionState();
            broadcastState();
            break;
        }

        case "download_started": {
            const existing = findDownload(msg.id);
            if (existing) {
                existing.status = "downloading";
                existing.error = null;
            }
            updateBadge();
            persistSessionState();
            broadcastState();
            break;
        }

        case "download_progress": {
            const d = findDownload(msg.id);
            if (d) {
                d.status = msg.phase === "processing" ? "processing" : "downloading";
                d.percent = typeof msg.percent === "number" ? msg.percent : d.percent;
                d.speed = msg.phase === "processing" ? "" : (msg.speed || d.speed);
                d.eta = msg.phase === "processing" ? "" : (msg.eta || d.eta);
                if (msg.title) d.title = msg.title;
            }
            updateBadge();
            broadcastState();
            break;
        }

        case "download_complete": {
            const d = findDownload(msg.id);
            if (d) {
                d.status = "complete";
                d.alreadyExists = Boolean(msg.alreadyExists);
                d.completedAt = Date.now();
                d.percent = 100;
                d.speed = "";
                d.eta = "";
                if (msg.title) d.title = msg.title;
                if (msg.filepath) d.filepath = msg.filepath;
                getSettings().then(() => {
                    maybeNotify(
                        bgT(d.alreadyExists ? "notifAlreadyExists" : "notifComplete"),
                        d.title || d.url
                    );
                });
            }
            updateBadge("✓", d?.alreadyExists ? "#d97706" : "#16a34a");
            persistSessionState();
            broadcastState();
            break;
        }

        case "download_error": {
            const d = findDownload(msg.id);
            if (d) {
                d.status = msg.cancelled ? "cancelled" : "error";
                d.errorCode = msg.code || "";
                d.accessError = Boolean(msg.accessError);
                d.error = msg.cancelled ? null : (msg.error || "");
                d.speed = "";
                d.eta = "";

                if (!msg.cancelled && d.accessError && !d.usedCookies) {
                    getSettings().then(async (settings) => {
                        if (settings.cookieMode === "auto") {
                            const cookieText = await exportNetscapeCookies(d.url, d.cookieStoreId);
                            if (cookieText) {
                                // Remove failed attempt and immediately retry once with cookies.
                                state.downloads = state.downloads.filter((x) => x.id !== d.id);
                                await startDownload(d.url, d.preset, {
                                    useCookies: true,
                                    playlist: Boolean(d.playlist),
                                    cookieStoreId: d.cookieStoreId,
                                    cookiesText: cookieText,
                                    tabId: d.tabId,
                                });
                                return;
                            }
                        }
                        maybeNotify(bgT("notifFailed"), `${d.title || d.url}${d.error ? `\n${d.error}` : ""}`);
                    });
                } else if (!msg.cancelled) {
                    getSettings().then(() => {
                        maybeNotify(bgT("notifFailed"), `${d.title || d.url}${d.error ? `\n${d.error}` : ""}`);
                    });
                }
            }
            updateBadge(msg.cancelled ? null : "!", "#dc2626");
            persistSessionState();
            broadcastState();
            break;
        }

        case "update_status": {
            state.updateStatus = {
                status: msg.status,
                code: msg.code || "",
                message: msg.message,
                at: Date.now(),
            };
            persistSessionState();
            broadcastState();
            break;
        }

        case "diagnostics": {
            if (pendingDiagnosticsResolver) {
                pendingDiagnosticsResolver({ report: msg.report, logTail: msg.logTail });
                pendingDiagnosticsResolver = null;
            }
            break;
        }

        case "status": {
            if (msg.error) {
                state.connectionError = msg.error;
                broadcastState();
            }
            break;
        }
    }
}

async function exportNetscapeCookies(rawUrl, cookieStoreId) {
    if (!browser.cookies?.getAll) return "";
    try {
        const query = { url: rawUrl };
        if (cookieStoreId) {
            query.storeId = cookieStoreId;
        }
        const cookies = await browser.cookies.getAll(query);
        if (!Array.isArray(cookies) || cookies.length === 0) return "";

        const lines = ["# Netscape HTTP Cookie File"];
        for (const c of cookies) {
            const domain = c.domain || "";
            const includeSubdomains = domain.startsWith(".") ? "TRUE" : "FALSE";
            const path = c.path || "/";
            const secure = c.secure ? "TRUE" : "FALSE";
            const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
            lines.push([domain, includeSubdomains, path, secure, expiry, c.name, c.value].join("\t"));
        }
        return lines.join("\n") + "\n";
    } catch (err) {
        console.warn("Cookie export unavailable:", err);
        return "";
    }
}

// Sites often put signed media URLs in their markup, so the page as the browser gets it, with its
// own cookies, can stand in for exporting cookies to yt-dlp (see native/page_plugin.py). This
// fetches url again from inside the tab rather than reading the DOM: after in-page navigation the
// DOM still holds the first page's data, and scripts have rewritten what extractors look for.
// Runs in the page's world so the request carries the page's cookies (container included); a
// cross-origin URL fails CORS and yields null, as do non-HTML responses (a link to a video file).
const MAX_PAGE_BYTES = 8 << 20; // the connector refuses messages over 16 MiB

async function fetchPageInTab(url, maxBytes) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
        const res = await fetch(url, { credentials: "include", signal: ctrl.signal });
        const type = res.headers.get("content-type") || "";
        if (!res.ok || !/html/i.test(type) || Number(res.headers.get("content-length")) > maxBytes) {
            ctrl.abort();
            return null;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > maxBytes) return null;
        // fetch decodes text as UTF-8 only; honor a charset from the header or a <meta> tag.
        const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
        const charset = (/charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
        try {
            return new TextDecoder(charset || "utf-8").decode(bytes);
        } catch {
            return new TextDecoder("utf-8").decode(bytes);
        }
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchPageCopy(tabId, url) {
    if (tabId == null || !browser.scripting?.executeScript) return "";
    try {
        const [injection] = await browser.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            func: fetchPageInTab,
            args: [url, MAX_PAGE_BYTES],
        });
        return typeof injection?.result === "string" ? injection.result : "";
    } catch (err) {
        // No access to the tab (closed, privileged page, no activeTab grant): yt-dlp fetches it.
        console.warn("Page copy unavailable:", err?.message || err);
        return "";
    }
}

function isValidHttpUrl(raw) {
    try {
        const u = new URL(raw);
        return u.protocol === "http:" || u.protocol === "https:";
    } catch {
        return false;
    }
}

async function startDownload(rawUrl, presetOverride, options = {}) {
    if (!isValidHttpUrl(rawUrl)) {
        return { ok: false, error: bgT("invalidUrl") };
    }

    const settings = await getSettings();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const preset = presetOverride || settings.defaultPreset || "best";
    const useCookies = Boolean(options.useCookies);
    const playlist = Boolean(options.playlist);
    const cookieStoreId = options.cookieStoreId || "";
    const tabId = options.tabId ?? null;

    // Duplicate click guard: avoid spawning two yt-dlp jobs for the same active URL/preset.
    const dup = state.downloads.find(
        (d) =>
            (d.status === "starting" || d.status === "downloading" || d.status === "processing") &&
            d.url === rawUrl &&
            d.preset === preset &&
            Boolean(d.playlist) === playlist
    );
    if (dup) {
        return { ok: false, duplicate: true };
    }

    let cookiesText = options.cookiesText || "";
    if (useCookies && !cookiesText) {
        cookiesText = await exportNetscapeCookies(rawUrl, cookieStoreId);
    }

    upsertDownload({
        id,
        url: rawUrl,
        preset,
        playlist,
        title: "",
        status: "starting",
        percent: 0,
        speed: "",
        eta: "",
        filepath: "",
        error: null,
        errorCode: "",
        accessError: false,
        usedCookies: useCookies && Boolean(cookiesText),
        cookieStoreId,
        tabId,
        awaitingPage: true,
        createdAt: Date.now(),
    });
    broadcastState();

    const pageHtml = await fetchPageCopy(tabId, rawUrl);
    const pending = findDownload(id);
    if (!pending || pending.status !== "starting") {
        return { ok: true, id }; // cancelled or dismissed while the page loaded
    }
    delete pending.awaitingPage;

    if (!ensureNativeConnection(settings)) {
        const d = findDownload(id);
        if (d) {
            d.status = "error";
            d.error = state.connectionError || bgT("disconnected");
        }
        updateBadge("!", "#dc2626");
        await persistSessionState();
        broadcastState();
        return { ok: false, error: state.connectionError };
    }

    try {
        port.postMessage({
            type: "download",
            id,
            url: rawUrl,
            preset,
            playlist,
            ytdlpPath: settings.ytdlpPath,
            downloadDir: settings.downloadDir,
            ytdlpArgs: settings.ytdlpArgs,
            cookies: cookiesText || undefined,
            pageHtml: pageHtml || undefined,
        });
    } catch (err) {
        const d = findDownload(id);
        if (d) {
            d.status = "error";
            d.error = err?.message || bgT("disconnected");
        }
        updateBadge("!", "#dc2626");
    }

    updateBadge();
    await persistSessionState();
    broadcastState();
    return { ok: true, id };
}

// Startup calls this several times at once (top level, onStartup/onInstalled, after
// settings load). Each rebuild waits for the previous one: two overlapping
// removeAll-then-create runs both create after both removes, duplicating the IDs.
let contextMenuRebuild = Promise.resolve();

function setupContextMenus() {
    contextMenuRebuild = contextMenuRebuild
        .then(rebuildContextMenus)
        .catch((err) => console.warn("context menu rebuild failed:", err));
    return contextMenuRebuild;
}

async function rebuildContextMenus() {
    await new Promise((resolve) => {
        // Chromium calls the callback; Firefox may return a Promise instead.
        const res = browser.contextMenus.removeAll(resolve);
        if (res && typeof res.then === "function") res.then(resolve, resolve);
    });
    createContextMenu({
        id: "ytdlp-download-link",
        title: bgT("menuDownloadLink"),
        contexts: ["link"],
    });
    createContextMenu({
        id: "ytdlp-download-page",
        title: bgT("menuDownloadPage"),
        contexts: ["page", "video", "audio"],
    });
}

function createContextMenu(props) {
    browser.contextMenus.create(props, () => {
        const err = browser.runtime.lastError;
        if (err) console.warn(`context menu ${props.id}:`, err.message);
    });
}

browser.runtime.onInstalled.addListener(setupContextMenus);
browser.runtime.onStartup.addListener(setupContextMenus);
setupContextMenus();

browser.contextMenus.onClicked.addListener(async (info, tab) => {
    const cookieStoreId = tab?.cookieStoreId || "";
    const tabId = tab?.id;
    if (info.menuItemId === "ytdlp-download-link" && info.linkUrl) {
        await startDownload(info.linkUrl, null, { cookieStoreId, tabId });
    } else if (info.menuItemId === "ytdlp-download-page") {
        const targetUrl = info.srcUrl || info.pageUrl || tab?.url;
        if (targetUrl) {
            await startDownload(targetUrl, null, { cookieStoreId, tabId });
        }
    }
});

async function handleRuntimeMessage(message) {
    switch (message.type) {
            case "get-state": {
                const settings = await getSettings();
                if (!port) {
                    ensureNativeConnection(settings);
                }
                return { state, settings };
            }

            case "download":
                return startDownload(message.url, message.preset, {
                    playlist: Boolean(message.playlist),
                    cookieStoreId: message.cookieStoreId || "",
                    tabId: message.tabId,
                });

            case "retry": {
                const prev = findDownload(message.id);
                if (!prev) return { ok: false };
                return startDownload(prev.url, prev.preset, {
                    playlist: Boolean(prev.playlist),
                    cookieStoreId: prev.cookieStoreId || "",
                    tabId: prev.tabId,
                });
            }

            case "retry-with-cookies": {
                const prev = findDownload(message.id);
                if (!prev) return { ok: false };
                state.downloads = state.downloads.filter((d) => d.id !== prev.id);
                return startDownload(prev.url, prev.preset, {
                    useCookies: true,
                    playlist: Boolean(prev.playlist),
                    cookieStoreId: prev.cookieStoreId || "",
                    tabId: prev.tabId,
                });
            }

            case "cancel": {
                const d = findDownload(message.id);
                if (d?.awaitingPage) {
                    // Not sent to the connector yet; startDownload sees this and stops.
                    delete d.awaitingPage;
                    d.status = "cancelled";
                    updateBadge();
                    await persistSessionState();
                    broadcastState();
                    return { ok: true };
                }
                if (port) {
                    port.postMessage({ type: "cancel", id: message.id || "" });
                }
                return { ok: true };
            }

            case "dismiss": {
                state.downloads = state.downloads.filter((d) => d.id !== message.id);
                await persistSessionState();
                broadcastState();
                return { ok: true };
            }

            case "clear-history": {
                state.downloads = state.downloads.filter(
                    (d) => d.status === "starting" || d.status === "downloading"
                );
                state.connectionError = null;
                await persistSessionState();
                broadcastState();
                return { ok: true };
            }

            case "open-folder": {
                const settings = await getSettings();
                if (ensureNativeConnection(settings)) {
                    port.postMessage({ type: "open_folder", path: message.path || settings.downloadDir || "" });
                }
                return { ok: true };
            }

            case "check-update": {
                const settings = await getSettings();
                if (ensureNativeConnection(settings)) {
                    if (message.force) {
                        manualConnectorCheckPending = true;
                    }
                    port.postMessage({
                        type: "check_update",
                        ytdlpPath: settings.ytdlpPath,
                        force: Boolean(message.force),
                    });
                    port.postMessage({ type: "check_connector_update" });
                }
                return { ok: true };
            }

            case "self-update": {
                const settings = await getSettings();
                if (ensureNativeConnection(settings)) {
                    state.busyAction = "self-update";
                    broadcastState();
                    port.postMessage({ type: "self_update" });
                }
                return { ok: true };
            }

            case "update-chromium-ext": {
                const settings = await getSettings();
                if (ensureNativeConnection(settings)) {
                    state.busyAction = "ext-update";
                    broadcastState();
                    port.postMessage({ type: "update_chromium_ext", path: settings.chromiumExtDir || "" });
                }
                return { ok: true };
            }

            case "setup-tools": {
                const settings = await getSettings();
                if (ensureNativeConnection(settings)) {
                    state.busyAction = "setup-tools";
                    broadcastState();
                    port.postMessage({
                        type: "setup_tools",
                        ytdlpPath: settings.ytdlpPath,
                        runtime: message.runtime || "",
                    });
                }
                return { ok: true };
            }

            case "get-diagnostics": {
                const settings = await getSettings();
                if (!ensureNativeConnection(settings)) {
                    return { error: state.connectionError || bgT("disconnected") };
                }
                return new Promise((resolve) => {
                    const timer = setTimeout(() => {
                        if (pendingDiagnosticsResolver) {
                            pendingDiagnosticsResolver = null;
                            resolve({ error: bgT("diagTimeout") });
                        }
                    }, 8000);
                    pendingDiagnosticsResolver = (result) => {
                        clearTimeout(timer);
                        resolve(result);
                    };
                    port.postMessage({ type: "get_diagnostics", ytdlpPath: settings.ytdlpPath });
                });
            }

            case "shutdown-native-app": {
                if (port) {
                    try {
                        port.postMessage({ type: "shutdown" });
                    } catch {
                        // ignore
                    }
                    port = null;
                }
                state.connected = false;
                broadcastState();
                return { ok: true };
            }

            default:
                return undefined;
    }
}

// Use sendResponse + return true so async responses work identically in both Firefox and Chromium MV3.
browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type === "state-update") return false;
    handleRuntimeMessage(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
});

browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.uiLanguage) {
        cachedUiLanguage = changes.uiLanguage.newValue || "auto";
        setupContextMenus();
    }
});

getSettings().then(() => {
    setupContextMenus();
    return loadSessionState();
}).then(() => updateBadge());
