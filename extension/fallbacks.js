// Ways to get a download without handing yt-dlp any cookies, tried in order after yt-dlp on its
// own fails. Each step gives yt-dlp something the browser has and yt-dlp can't get by itself:
//   page:     the page as the browser gets it, fetched again from inside the tab, with the
//             browser's User-Agent, Accept-Language and Referer (see native/page_plugin.py)
//   captured: the media the tab's player requested, with the headers the browser sent
//   fresh:    the page loaded again in a hidden tab for new links: what its player requests,
//             else its markup after its scripts ran
// The browser uses its own cookies to load pages here, as it would for the user, but cookies
// never reach yt-dlp from these steps: only the cookie setting may send them (startDownload).
const FALLBACK_STEPS = ["page", "captured", "fresh"];

const MAX_PAGE_BYTES = 8 << 20; // the connector refuses messages over 16 MiB
const MAX_CAPTURES_PER_TAB = 30;
const HIDDEN_LOAD_TIMEOUT_MS = 20000;
const HIDDEN_SETTLE_MS = 6000; // after the hidden page loads, how long its player gets to ask for media

// Request headers yt-dlp sets itself, or that carry the user's login: those stay in the browser.
const DROPPED_HEADERS = new Set([
    "cookie",
    "authorization",
    "host",
    "connection",
    "content-length",
    "range",
    "accept-encoding",
    "if-none-match",
    "if-modified-since",
    "if-range",
]);

// --- Media the tabs' players request -------------------------------------------------------

const sentHeaders = new Map(); // requestId -> request headers, until the response arrives
const captures = new Map(); // tabId -> [{url, kind, size, headers, at}]

function headerValue(headers, name) {
    const h = (headers || []).find((x) => x.name.toLowerCase() === name);
    return h ? h.value || "" : "";
}

function keptHeaders(headers) {
    const kept = {};
    for (const h of headers || []) {
        if (!DROPPED_HEADERS.has(h.name.toLowerCase()) && h.value != null) {
            kept[h.name] = h.value;
        }
    }
    return kept;
}

// "manifest" for an HLS/DASH playlist, "media" for a whole audio or video file, null for the rest,
// segments included: a segment alone is a few seconds of the video.
function mediaKind(url, contentType) {
    let path;
    try {
        path = new URL(url).pathname.toLowerCase();
    } catch {
        return null;
    }
    const type = contentType.split(";")[0].trim().toLowerCase();
    if (/mpegurl|dash\+xml/.test(type) || /\.(m3u8|mpd)$/.test(path)) return "manifest";
    if (type === "video/mp2t" || type === "video/iso.segment") return null;
    if (/\.(ts|m4s|m4f|cmfv|cmfa|aac|vtt|webvtt)$/.test(path)) return null;
    if (/^(video|audio)\//.test(type)) return "media";
    return null;
}

// The whole file's size, from "Content-Range: bytes 0-1023/123456" or Content-Length.
function mediaSize(responseHeaders) {
    const range = /\/(\d+)\s*$/.exec(headerValue(responseHeaders, "content-range"));
    return Number(range ? range[1] : headerValue(responseHeaders, "content-length")) || 0;
}

function onMediaRequestSent(details) {
    if (details.tabId < 0) return;
    if (details.type === "main_frame") {
        captures.delete(details.tabId); // a new page: the old page's media is no use
        return;
    }
    sentHeaders.set(details.requestId, details.requestHeaders || []);
    if (sentHeaders.size > 1000) {
        sentHeaders.delete(sentHeaders.keys().next().value); // a request whose response never came
    }
}

function onMediaResponse(details) {
    const headers = sentHeaders.get(details.requestId);
    sentHeaders.delete(details.requestId);
    if (details.tabId < 0 || details.statusCode >= 300) return;
    const kind = mediaKind(details.url, headerValue(details.responseHeaders, "content-type"));
    if (!kind) return;
    const list = captures.get(details.tabId) || [];
    if (list.some((c) => c.url === details.url)) return;
    list.push({
        url: details.url,
        kind,
        size: mediaSize(details.responseHeaders),
        headers: keptHeaders(headers),
        at: Date.now(),
    });
    if (list.length > MAX_CAPTURES_PER_TAB) list.shift();
    captures.set(details.tabId, list);
}

if (browser.webRequest) {
    const filter = { urls: ["<all_urls>"], types: ["main_frame", "media", "xmlhttprequest", "other"] };
    // Chromium hides Referer and Origin from listeners without "extraHeaders"; Firefox rejects it.
    const extra = browser.webRequest.OnSendHeadersOptions?.EXTRA_HEADERS;
    browser.webRequest.onSendHeaders.addListener(
        onMediaRequestSent,
        filter,
        extra ? ["requestHeaders", extra] : ["requestHeaders"]
    );
    browser.webRequest.onHeadersReceived.addListener(onMediaResponse, filter, ["responseHeaders"]);
    browser.webRequest.onErrorOccurred.addListener((d) => sentHeaders.delete(d.requestId), filter);
    browser.tabs.onRemoved.addListener((tabId) => captures.delete(tabId));
}

// The capture most likely to be the video itself: a playlist before a file (the first playlist,
// as the main one comes before the quality variants it lists), and the largest file, which skips
// short clips like ads.
function bestCapture(list) {
    const manifests = list.filter((c) => c.kind === "manifest");
    if (manifests.length > 0) return manifests[0];
    const files = list.filter((c) => c.kind === "media").sort((a, b) => b.size - a.size);
    return files[0] || null;
}

// --- Reading a tab ---------------------------------------------------------------------------

// Runs in the page's world, so the request carries the page's cookies (container included). A
// cross-origin URL fails CORS and yields no html, as does anything but HTML (a link to a video).
// Fetches again rather than reading the DOM: after in-page navigation the DOM still holds the
// first page's data, and scripts have rewritten what extractors look for.
async function readTabInPage(url, maxBytes) {
    const media = [];
    for (const el of document.querySelectorAll("video, audio")) {
        const src = el.currentSrc || el.src;
        if (/^https?:/.test(src)) media.push(src);
    }
    const info = {
        href: location.href,
        title: document.title,
        userAgent: navigator.userAgent,
        languages: [...navigator.languages],
        media,
        html: null,
    };
    if (!url) return info;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
        const res = await fetch(url, { credentials: "include", signal: ctrl.signal });
        const type = res.headers.get("content-type") || "";
        if (!res.ok || !/html/i.test(type) || Number(res.headers.get("content-length")) > maxBytes) {
            ctrl.abort();
            return info;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > maxBytes) return info;
        // fetch decodes text as UTF-8 only; honor a charset from the header or a <meta> tag.
        const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
        const charset = (/charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
        try {
            info.html = new TextDecoder(charset || "utf-8").decode(bytes);
        } catch {
            info.html = new TextDecoder("utf-8").decode(bytes);
        }
    } catch {
        // Blocked, offline or too slow: the step goes without the page.
    } finally {
        clearTimeout(timer);
    }
    return info;
}

// Reads the tab, and fetches url from inside it when url is given. Null without access to the
// tab (closed, a privileged page).
async function readTab(tabId, url = null) {
    try {
        const [injection] = await browser.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            func: readTabInPage,
            args: [url, MAX_PAGE_BYTES],
        });
        return injection?.result || null;
    } catch (err) {
        console.warn("Cannot read tab:", err?.message || err);
        return null;
    }
}

function acceptLanguage(languages) {
    return languages.map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}`)).join(",");
}

function browserHeaders(info) {
    const headers = { "User-Agent": info.userAgent, Referer: info.href };
    if (info.languages.length > 0) headers["Accept-Language"] = acceptLanguage(info.languages);
    return headers;
}

function sameDocument(a, b) {
    return a.split("#")[0] === b.split("#")[0];
}

// What a tab offers beyond its page: what its player requested, else what its <video> plays.
function mediaJob(tabId, info) {
    const capture = bestCapture(captures.get(tabId) || []);
    if (capture) {
        return { url: capture.url, headers: { ...browserHeaders(info), ...capture.headers }, title: info.title };
    }
    if (info.media.length > 0) {
        return { url: info.media[0], headers: browserHeaders(info), title: info.title };
    }
    return null;
}

// --- Loading the page again, out of sight ---------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Opens url where the user doesn't see it: in Firefox a hidden copy of the source tab, which
// keeps its window and container (so the page sees the same login) without the cookies
// permission that tabs.create needs for a container; elsewhere a minimized window.
async function openHidden(url, source) {
    if (browser.tabs.hide) {
        let tab;
        if (source?.id != null) {
            tab = await browser.tabs.duplicate(source.id, { active: false });
            if (!sameDocument(tab.url || source.url || "", url)) {
                await browser.tabs.update(tab.id, { url });
            }
        } else {
            tab = await browser.tabs.create({ url, active: false });
        }
        await browser.tabs.hide(tab.id).catch(() => {});
        await browser.tabs.update(tab.id, { muted: true }).catch(() => {});
        return { tabId: tab.id, close: () => browser.tabs.remove(tab.id) };
    }
    const win = await browser.windows.create({ url, focused: false, state: "minimized" });
    const tabId = win.tabs[0].id;
    await browser.tabs.update(tabId, { muted: true }).catch(() => {});
    return { tabId, close: () => browser.windows.remove(win.id) };
}

function startPlayersInPage() {
    for (const el of document.querySelectorAll("video, audio")) {
        el.muted = true;
        el.play()?.catch(() => {});
    }
}

// Loads url in a hidden tab, waits for its player to ask for media or for the page to settle,
// and returns what a media or page step can use. isCancelled stops the wait early.
async function loadFresh(url, source, isCancelled) {
    let hidden;
    try {
        hidden = await openHidden(url, source);
    } catch (err) {
        console.warn("Cannot open a hidden tab:", err?.message || err);
        return null;
    }
    const { tabId } = hidden;
    try {
        const deadline = Date.now() + HIDDEN_LOAD_TIMEOUT_MS;
        let loadedAt = 0;
        while (Date.now() < deadline && !isCancelled()) {
            await sleep(250);
            const found = captures.get(tabId) || [];
            if (found.length > 0) {
                // Fresh links may expire soon; a playlist that follows a file comes right after it.
                if (!found.some((c) => c.kind === "manifest")) await sleep(500);
                break;
            }
            const tab = await browser.tabs.get(tabId).catch(() => null);
            if (!tab) return null;
            if (tab.status === "complete" && !loadedAt) {
                loadedAt = Date.now();
                // Background tabs may not autoplay; asking costs nothing.
                await browser.scripting
                    .executeScript({ target: { tabId }, func: startPlayersInPage })
                    .catch(() => {});
            }
            if (loadedAt && Date.now() - loadedAt > HIDDEN_SETTLE_MS) break;
        }
        if (isCancelled()) return null;
        const info = await readTab(tabId);
        if (!info) return null;
        const job = mediaJob(tabId, info);
        if (job) return job;
        // No media requested: the markup after scripts ran may still hold the links.
        const [rendered] = await browser.scripting
            .executeScript({ target: { tabId }, func: () => document.documentElement.outerHTML })
            .catch(() => []);
        const html = rendered?.result;
        if (typeof html === "string" && html.length <= MAX_PAGE_BYTES) {
            return { url, pageHtml: html, headers: browserHeaders(info) };
        }
        return null;
    } finally {
        captures.delete(tabId);
        await hidden.close().catch(() => {});
    }
}

// --- The steps ---------------------------------------------------------------------------------

// What yt-dlp gets for step on download d: {url, pageHtml?, headers?, title?}, or null when the
// step has nothing to offer for this download.
async function prepareFallback(step, d, isCancelled) {
    const tab = d.tabId == null ? null : await browser.tabs.get(d.tabId).catch(() => null);
    if (step === "page") {
        if (!tab) return null;
        const info = await readTab(tab.id, d.url);
        if (!info?.html) return null;
        return { url: d.url, pageHtml: info.html, headers: browserHeaders(info) };
    }
    if (step === "captured") {
        // The tab's media belongs to the page it shows, not to a link on it.
        if (!tab || !sameDocument(tab.url || "", d.url)) return null;
        const info = await readTab(tab.id);
        return info ? mediaJob(tab.id, info) : null;
    }
    if (step === "fresh") {
        return loadFresh(d.url, tab, isCancelled);
    }
    return null;
}
