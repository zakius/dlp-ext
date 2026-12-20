if (typeof globalThis.browser === "undefined") {
    globalThis.browser = globalThis.chrome;
}
// Firefox loads fallbacks.js from the manifest; a Chromium service worker loads it here.
if (typeof importScripts === "function") {
    importScripts("fallbacks.js");
}

const NATIVE_HOST_NAME = "ytdlp_connector";
// 2.5.0 is the first to read pageHtml, pageUrl, headers and title, and 2.5.3 audioUrl; older ones
// ignore them silently.
const MIN_CONNECTOR_VERSION = "2.5.3";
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
            // A fallback being prepared isn't in the connector; it fails or starts on its own.
            if ((d.status === "starting" && !d.preparing) || d.status === "downloading") {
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
            // A cancel can cross a failure the connector already sent.
            if (d?.cancelRequested) msg.cancelled = true;
            // Errors with a code come from the connector (no yt-dlp, bad options), and local ones
            // (disk, post-processing, no network) from this machine: no other way to the media helps.
            if (d && !msg.cancelled && !msg.code && !msg.localError && d.fallbackSteps?.length > 0) {
                runFallbacks(d, { error: msg.error || "", accessError: Boolean(msg.accessError) });
                break;
            }
            if (d && msg.cancelled) {
                d.status = "cancelled";
                d.error = null;
                d.speed = "";
                d.eta = "";
            } else if (d) {
                d.errorCode = msg.code || "";
                const failure = { error: msg.error || "", accessError: Boolean(msg.accessError) };
                // This machine's own failure is the one to report: cookies wouldn't help it.
                const local = msg.code || msg.localError;
                failDownload(d, local ? failure : d.firstFailure || failure);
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

// Marks d failed, then offers or uses cookies as the cookie setting says.
function failDownload(d, failure) {
    d.status = "error";
    d.accessError = Boolean(failure.accessError);
    d.error = failure.error || "";
    d.speed = "";
    d.eta = "";
    updateBadge("!", "#dc2626");
    if (d.accessError && !d.usedCookies) {
        getSettings().then(async (settings) => {
            if (settings.cookieMode === "auto") {
                const cookieText = await exportNetscapeCookies(d.url, d.cookieStoreId);
                // The user may have dismissed the download or turned cookies off meanwhile.
                const { cookieMode } = await getSettings();
                if (findDownload(d.id) !== d) return;
                if (cookieText && cookieMode === "auto") {
                    // Remove failed attempt and immediately retry once with cookies.
                    state.downloads = state.downloads.filter((x) => x.id !== d.id);
                    await startDownload(d.url, d.preset, {
                        useCookies: true,
                        playlist: Boolean(d.playlist),
                        cookieStoreId: d.cookieStoreId,
                        cookiesText: cookieText,
                        tabId: d.tabId,
                        incognito: d.incognito,
                    });
                    return;
                }
            }
            maybeNotify(bgT("notifFailed"), `${d.title || d.url}${d.error ? `\n${d.error}` : ""}`);
        });
    } else {
        // bgT needs the UI language, which getSettings loads.
        getSettings().then(() => {
            maybeNotify(bgT("notifFailed"), `${d.title || d.url}${d.error ? `\n${d.error}` : ""}`);
        });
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
    const sourceTab = tabId == null ? null : await browser.tabs.get(tabId).catch(() => null);

    // A fallback must not load a private page outside a private window. A retry passes what the
    // first attempt knew; a tab that closed before anything read it counts as private.
    const incognito = sourceTab ? sourceTab.incognito : options.incognito ?? tabId != null;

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
        incognito,
        method: useCookies ? "cookies" : "plain",
        // Only the cookie setting sends cookies; a download that has them needs no fallbacks.
        fallbackSteps: useCookies ? [] : [...FALLBACK_STEPS],
        createdAt: Date.now(),
    });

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

    sendToConnector(findDownload(id), settings, { url: rawUrl, cookies: cookiesText });
    updateBadge();
    await persistSessionState();
    broadcastState();
    return { ok: true, id };
}

// Starts one yt-dlp run for download d. job.url is d.url, or a media URL a fallback found.
function sendToConnector(d, settings, job) {
    try {
        port.postMessage({
            type: "download",
            id: d.id,
            url: job.url,
            preset: d.preset,
            playlist: d.playlist,
            ytdlpPath: settings.ytdlpPath,
            downloadDir: settings.downloadDir,
            ytdlpArgs: settings.ytdlpArgs,
            cookies: job.cookies || undefined,
            pageHtml: job.pageHtml || undefined,
            pageUrl: job.pageUrl || undefined,
            audioUrl: job.audioUrl || undefined,
            headers: job.headers,
            title: job.title || undefined,
        });
    } catch (err) {
        d.status = "error";
        d.error = err?.message || bgT("disconnected");
        updateBadge("!", "#dc2626");
    }
}

// Writes a fallback step's result to the connector's log, the only trace a failure leaves. The
// connector cuts queries off URLs there.
function logStep(d, job) {
    let result = `trying ${job.url}`;
    if (job.pageHtml) result += ` with the browser's page, ${job.pageHtml.length} characters from ${job.pageUrl}`;
    if (job.audioUrl) result += ` with the sound from ${job.audioUrl}`;
    if (job.checked) result += ` (${job.checked})`;
    if (job.skipped) result = `skipped: ${job.skipped}`;
    try {
        port?.postMessage({ type: "log", message: `Download ${d.id}, ${d.method} step ${result}` });
    } catch {
        // The connector is gone; sendToConnector reports that.
    }
}

// yt-dlp failed on d: try the next fallback step that has something to offer (see fallbacks.js),
// and report the first failure once none is left.
async function runFallbacks(d, failure) {
    d.firstFailure = d.firstFailure || failure;
    Object.assign(d, { status: "starting", percent: 0, speed: "", eta: "", preparing: true });
    const isCancelled = () => {
        const current = findDownload(d.id);
        return current !== d || d.status !== "starting" || !d.preparing;
    };
    while (d.fallbackSteps.length > 0) {
        d.method = d.fallbackSteps.shift();
        updateBadge();
        persistSessionState();
        broadcastState();
        // A step that breaks on something unexpected must not leave the download preparing.
        const job = await prepareFallback(d.method, d, isCancelled).catch((err) => ({
            skipped: `failed: ${err?.message || err}`,
        }));
        if (isCancelled()) return;
        logStep(d, job);
        if (job.skipped) continue;
        const settings = await getSettings();
        if (isCancelled()) return;
        if (!ensureNativeConnection(settings)) break;
        delete d.preparing;
        sendToConnector(d, settings, job);
        persistSessionState();
        broadcastState();
        return;
    }
    delete d.preparing;
    d.method = "plain";
    failDownload(d, d.firstFailure);
    persistSessionState();
    broadcastState();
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
                    incognito: prev.incognito,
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
                    incognito: prev.incognito,
                });
            }

            case "cancel": {
                const d = findDownload(message.id);
                if (d?.preparing) {
                    // A fallback is being prepared, not running in the connector; it sees this and stops.
                    delete d.preparing;
                    d.status = "cancelled";
                    updateBadge();
                    await persistSessionState();
                    broadcastState();
                    return { ok: true };
                }
                if (d) d.cancelRequested = true;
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
