// Ways to get a download without handing yt-dlp any cookies, tried in order after yt-dlp on its
// own fails. Each step gives yt-dlp something the browser has and yt-dlp can't get by itself:
//   page:     the page as the browser gets it, fetched again from the tab, with the browser's
//             User-Agent, Accept-Language and Referer (see native/page_plugin.py)
//   captured: the media the tab's player requested, with the headers the browser sent
//   fresh:    the page loaded again in a hidden tab for new links: what its player requests,
//             else its markup after its scripts ran
// The browser uses its own cookies to load pages here, as it would for the user, but no cookie or
// login header reaches yt-dlp from these steps: only the cookie setting may send them.
const FALLBACK_STEPS = ["page", "captured", "fresh"];

const MAX_PAGE_BYTES = 8 << 20; // the connector skips messages over 16 MiB
const MAX_MANIFESTS_PER_TAB = 10;
const MAX_FILES_PER_TAB = 30;
const HIDDEN_LOAD_TIMEOUT_MS = 20000;
const HIDDEN_SETTLE_MS = 6000; // after the hidden page loads, how long its player gets to ask for media
const HIDDEN_MORE_MEDIA_MS = 2000; // after a file shows up, how long a playlist or the main video gets

// Request headers that yt-dlp sets itself, or that carry a login: those stay in the browser.
// yt-dlp sends the headers it gets to every host, so anything named like a credential stays too.
const DROPPED_HEADERS = new Set([
    "host",
    "connection",
    "content-length",
    "range",
    "accept-encoding",
    "if-none-match",
    "if-modified-since",
    "if-range",
]);
const CREDENTIAL_HEADER = /cookie|auth|token|session|csrf|xsrf|api[-_]?key|secret|password/i;

// --- Media the tabs' players request -------------------------------------------------------

const sentRequests = new Map(); // requestId -> {headers, sentAt}, until the response arrives
const captures = new Map(); // tabId -> {manifests: [...], files: [...]}, each {url, size, headers, sentAt}

function headerValue(headers, name) {
    const h = (headers || []).find((x) => x.name.toLowerCase() === name);
    return h ? h.value || "" : "";
}

function keptHeaders(headers) {
    const kept = {};
    for (const h of headers || []) {
        const name = h.name.toLowerCase();
        if (!DROPPED_HEADERS.has(name) && !CREDENTIAL_HEADER.test(name) && h.value != null) {
            kept[h.name] = h.value;
        }
    }
    return kept;
}

// "manifest" for an HLS/DASH playlist, "file" for audio or video, null for the rest. Segments
// that look like segments are left out here; bestCapture spots the ones that look like files.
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
    if (/^(video|audio)\//.test(type)) return "file";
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
        // A new page: the old page's media is no use. A prerendered page isn't shown yet.
        if (details.documentLifecycle !== "prerender") {
            captures.delete(details.tabId);
            // Firefox may report this after a pushState on the new page; keep the later change.
            const previous = tabUrls.get(details.tabId);
            if (!previous || previous.changedAt < details.timeStamp) {
                tabUrls.set(details.tabId, { url: details.url, changedAt: details.timeStamp });
            }
        }
        return;
    }
    sentRequests.set(details.requestId, { headers: details.requestHeaders || [], sentAt: details.timeStamp });
    if (sentRequests.size > 1000) {
        sentRequests.delete(sentRequests.keys().next().value); // a request whose response never came
    }
}

function onMediaResponse(details) {
    const sent = sentRequests.get(details.requestId);
    sentRequests.delete(details.requestId);
    if (details.tabId < 0 || details.statusCode >= 300) return;
    const kind = mediaKind(details.url, headerValue(details.responseHeaders, "content-type"));
    if (!kind) return;
    const tab = captures.get(details.tabId) || { manifests: [], files: [] };
    const list = kind === "manifest" ? tab.manifests : tab.files;
    if (list.some((c) => c.url === details.url)) return;
    const capture = {
        url: details.url,
        size: mediaSize(details.responseHeaders),
        headers: keptHeaders(sent?.headers),
        sentAt: sent?.sentAt ?? details.timeStamp,
    };
    if (kind === "manifest") {
        // Keep the first ones: the main playlist comes before the variants and refreshes.
        if (list.length < MAX_MANIFESTS_PER_TAB) list.push(capture);
    } else {
        list.push(capture);
        if (list.length > MAX_FILES_PER_TAB) list.shift();
    }
    captures.set(details.tabId, tab);
}

// In-page navigation (pushState) sends no main_frame request, so media requested before the URL
// changed belongs to the previous video. Its response may still arrive after the change (Firefox
// reports the change first), so captures are told apart by when their request was sent.
const tabUrls = new Map(); // tabId -> {url, changedAt}
function onTabUrlChanged(tabId, changeInfo) {
    if (!changeInfo.url) return;
    const previous = tabUrls.get(tabId);
    if (!previous || !sameDocument(previous.url, changeInfo.url)) {
        tabUrls.set(tabId, { url: changeInfo.url, changedAt: Date.now() });
    }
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
    browser.webRequest.onErrorOccurred.addListener((d) => sentRequests.delete(d.requestId), filter);
    browser.tabs.onRemoved.addListener((tabId) => {
        captures.delete(tabId);
        tabUrls.delete(tabId);
    });
    browser.tabs.onUpdated.addListener(onTabUrlChanged);
}

// The capture of tabId most likely to be the video it shows now: the first playlist (the main one
// comes before the variants it lists), else the largest whole file, which skips short clips like
// ads. Files that share a folder with two others are segments of a stream, not whole files.
function bestCapture(tabId) {
    const tab = captures.get(tabId);
    if (!tab) return null;
    const since = tabUrls.get(tabId)?.changedAt ?? 0;
    const current = (list) => list.filter((c) => c.sentAt >= since);
    const manifests = current(tab.manifests);
    if (manifests.length > 0) return manifests[0];
    const files = current(tab.files);
    const folder = (url) => url.split("?")[0].replace(/[^/]*$/, "");
    const perFolder = new Map();
    for (const c of files) perFolder.set(folder(c.url), (perFolder.get(folder(c.url)) || 0) + 1);
    const whole = files.filter((c) => perFolder.get(folder(c.url)) < 3);
    return whole.sort((a, b) => b.size - a.size)[0] || null;
}

// --- Reading a tab ---------------------------------------------------------------------------

// Runs in the extension's isolated world, where the page can't swap out fetch, and the request
// still carries the tab's cookies and container. Fetches again rather than reading the DOM: after
// in-page navigation the DOM still holds the first page's data, and scripts have rewritten what
// extractors look for. Anything but HTML (a link to a video file) yields no html.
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
        finalUrl: null,
    };
    if (!url) return info;
    // In Firefox's isolated world fetch hands back the page's objects, which Promise.race, an
    // AbortSignal or a typed array made here may not touch (Permission denied); .then, await and
    // TextDecoder may.
    const ours = (promise) => new Promise((resolve, reject) => promise.then(resolve, reject));
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), 5000);
    });
    try {
        const res = await Promise.race([ours(fetch(url, { credentials: "include" })), timeout]);
        const type = res.headers.get("content-type") || "";
        if (!res.ok || !/html/i.test(type) || Number(res.headers.get("content-length")) > maxBytes) {
            res.body?.cancel().catch(() => {}); // stops a video file from downloading on
            return info;
        }
        const bytes = await Promise.race([ours(res.arrayBuffer()), timeout]);
        // One character per byte, so its length is the byte count.
        const latin1 = new TextDecoder("latin1").decode(bytes);
        if (latin1.length > maxBytes) return info;
        // fetch decodes text as UTF-8 only; honor a charset from the header or a <meta> tag.
        const head = latin1.slice(0, 4096);
        const charset = (/charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
        try {
            info.html = new TextDecoder(charset || "utf-8").decode(bytes);
        } catch {
            info.html = new TextDecoder("utf-8").decode(bytes);
        }
        info.finalUrl = res.url;
    } catch {
        // Blocked, offline or too slow: the step goes without the page.
    } finally {
        clearTimeout(timer);
    }
    return info;
}

// Reads the tab, and fetches url from it when url is given. Null without access to the tab
// (closed, a privileged page).
async function readTab(tabId, url = null) {
    try {
        const [injection] = await browser.scripting.executeScript({
            target: { tabId },
            func: readTabInPage,
            args: [url, MAX_PAGE_BYTES],
        });
        return injection?.result || null;
    } catch (err) {
        console.warn("Cannot read tab:", err?.message || err);
        return null;
    }
}

// The page's markup, if it fits in a message to the connector once encoded: a legacy charset or
// non-Latin text takes more bytes as UTF-8 than as it came.
function fittingPage(html) {
    return typeof html === "string" && new TextEncoder().encode(html).length <= MAX_PAGE_BYTES ? html : null;
}

function acceptLanguage(languages) {
    return languages.map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}`)).join(",");
}

// The headers a browser sends with every request from the page. Referer is the origin only, as a
// browser sends it to other sites: yt-dlp sends the same headers to every host.
function browserHeaders(info) {
    const headers = { "User-Agent": info.userAgent, Referer: new URL(info.href).origin + "/" };
    if (info.languages.length > 0) headers["Accept-Language"] = acceptLanguage(info.languages);
    return headers;
}

function sameDocument(a, b) {
    return a.split("#")[0] === b.split("#")[0];
}

// What a tab offers beyond its page: what its player requested, else what its <video> plays.
function mediaJob(tabId, info) {
    const capture = bestCapture(tabId);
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

// Hidden tabs and windows that are open, kept across a background restart so it can close them.
async function trackHidden(change) {
    try {
        const { hiddenOpen = [] } = await browser.storage.session.get("hiddenOpen");
        const next = change(hiddenOpen);
        await browser.storage.session.set({ hiddenOpen: next });
    } catch (err) {
        console.warn("Cannot track hidden tabs:", err?.message || err);
    }
}

async function closeHidden(entry) {
    try {
        if (entry.windowId != null) await browser.windows.remove(entry.windowId);
        else await browser.tabs.remove(entry.tabId);
    } catch {
        // Already closed.
    }
}

// Opens url where the user doesn't see it: in Firefox a hidden copy of the source tab, which
// keeps its window and container (so the page sees the same login) without the cookies
// permission that tabs.create needs for a container; elsewhere a minimized window, private when
// the source was. Null when the page would load with another login than the source tab had.
async function openHidden(url, source, d) {
    let entry = null;
    try {
        if (browser.tabs.hide) {
            let tab;
            if (source) {
                tab = await browser.tabs.duplicate(source.id, { active: false });
            } else if (d.incognito || (d.cookieStoreId && d.cookieStoreId !== "firefox-default")) {
                return null; // its private window or container is gone
            } else {
                tab = await browser.tabs.create({ url, active: false });
            }
            entry = { tabId: tab.id };
            await trackHidden((open) => [...open, entry]);
            if (source && !sameDocument(tab.url || source.url || "", url)) {
                await browser.tabs.update(tab.id, { url });
            }
            await browser.tabs.hide(tab.id).catch(() => {});
            await browser.tabs.update(tab.id, { muted: true }).catch(() => {});
            return entry;
        }
        const win = await browser.windows.create({
            url,
            focused: false,
            state: "minimized",
            incognito: Boolean(source?.incognito ?? d.incognito),
        });
        entry = { tabId: win.tabs[0].id, windowId: win.id };
        await trackHidden((open) => [...open, entry]);
        await browser.tabs.update(entry.tabId, { muted: true }).catch(() => {});
        return entry;
    } catch (err) {
        console.warn("Cannot open a hidden tab:", err?.message || err);
        if (entry) await forgetHidden(entry);
        return null;
    }
}

async function forgetHidden(entry) {
    await closeHidden(entry);
    await trackHidden((open) => open.filter((e) => e.tabId !== entry.tabId));
}

// A background restart in the middle of loadFresh leaves its hidden tab or window open.
async function closeLeftoverHidden() {
    let open = [];
    try {
        ({ hiddenOpen: open = [] } = await browser.storage.session.get("hiddenOpen"));
    } catch {
        return;
    }
    for (const entry of open) await closeHidden(entry);
    await trackHidden(() => []);
}
closeLeftoverHidden();

function startPlayersInPage() {
    for (const el of document.querySelectorAll("video, audio")) {
        el.muted = true;
        el.play()?.catch(() => {});
    }
}

// Loads url in a hidden tab, waits for its player to ask for media or for the page to settle,
// and returns what a media or page step can use. isCancelled stops the wait early.
async function loadFresh(url, source, d, isCancelled) {
    const hidden = await openHidden(url, source, d);
    if (!hidden) return null;
    const { tabId } = hidden;
    try {
        const deadline = Date.now() + HIDDEN_LOAD_TIMEOUT_MS;
        let loadedAt = 0;
        let fileSeenAt = 0;
        while (Date.now() < deadline && !isCancelled()) {
            await sleep(250);
            const found = captures.get(tabId);
            if (found?.manifests.length > 0) break;
            if (found?.files.length > 0) {
                // Fresh links may expire soon, but the first file may be an ad: give a playlist
                // or the main video a moment to show up.
                fileSeenAt = fileSeenAt || Date.now();
                if (Date.now() - fileSeenAt > HIDDEN_MORE_MEDIA_MS) break;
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
            if (loadedAt && !fileSeenAt && Date.now() - loadedAt > HIDDEN_SETTLE_MS) break;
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
        const html = fittingPage(rendered?.result);
        return html ? { url, pageHtml: html, pageUrl: info.href, headers: browserHeaders(info) } : null;
    } finally {
        captures.delete(tabId);
        await forgetHidden(hidden);
    }
}

// --- The steps ---------------------------------------------------------------------------------

// What yt-dlp gets for step on download d: {url, pageHtml?, pageUrl?, headers?, title?}, or null
// when the step has nothing to offer for this download.
async function prepareFallback(step, d, isCancelled) {
    const tab = d.tabId == null ? null : await browser.tabs.get(d.tabId).catch(() => null);
    if (step === "page") {
        if (!tab) return null;
        const info = await readTab(tab.id, d.url);
        const html = fittingPage(info?.html);
        if (!html) return null;
        return { url: d.url, pageHtml: html, pageUrl: info.finalUrl, headers: browserHeaders(info) };
    }
    if (step === "captured") {
        // The tab's media belongs to the page it shows, not to a link on it.
        if (!tab || !sameDocument(tab.url || "", d.url)) return null;
        const info = await readTab(tab.id);
        return info ? mediaJob(tab.id, info) : null;
    }
    if (step === "fresh") {
        return loadFresh(d.url, tab, d, isCancelled);
    }
    return null;
}
