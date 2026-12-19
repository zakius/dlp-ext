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

const MAX_PAGE_BYTES = 8 << 20;
const MAX_PAGE_JSON_BYTES = 15 << 20; // the connector skips messages over 16 MiB
const MAX_MANIFESTS_PER_TAB = 10;
const MAX_FILES_PER_TAB = 30;
const HIDDEN_LOAD_TIMEOUT_MS = 20000;
const HIDDEN_SETTLE_MS = 6000; // after the hidden page loads, how long its player gets to ask for media
const HIDDEN_MORE_MEDIA_MS = 2000; // after a file shows up, how long a playlist or the main video gets

// The request headers yt-dlp gets. It sends them to every host, and a site may name a login header
// anything, so only headers known to carry no login are on the list. native/downloader.go has the
// same list.
const SENT_HEADERS = /^(accept|accept-language|origin|referer|user-agent|sec-ch-ua[a-z-]*|sec-fetch-[a-z]+)$/;

// --- Media the tabs' players request -------------------------------------------------------

const sentRequests = new Map(); // requestId -> {headers, frameId, sentAt}, until the response arrives
const captures = new Map(); // tabId -> {manifests: [...], files: [...]}, each {url, size, headers, frameId, sentAt}

function headerValue(headers, name) {
    const h = (headers || []).find((x) => x.name.toLowerCase() === name);
    return h ? h.value || "" : "";
}

// Only the site of a URL: its path and query may be private.
function originOf(url) {
    return new URL(url).origin + "/";
}

function keptHeaders(headers) {
    const kept = {};
    for (const h of headers || []) {
        const name = h.name.toLowerCase();
        if (!SENT_HEADERS.test(name) || !h.value) continue;
        kept[h.name] = name === "referer" ? originOf(h.value) : h.value;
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
    sentRequests.set(details.requestId, {
        headers: keptHeaders(details.requestHeaders),
        frameId: details.frameId,
        sentAt: details.timeStamp,
    });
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
    const sentAt = sent?.sentAt ?? details.timeStamp;
    const since = shownSince(details.tabId);
    if (sentAt < since) return;
    const tab = captures.get(details.tabId) || { manifests: [], files: [] };
    // Drop the previous video's captures, which would fill the list up.
    tab.manifests = tab.manifests.filter((c) => c.sentAt >= since);
    tab.files = tab.files.filter((c) => c.sentAt >= since);
    const list = kind === "manifest" ? tab.manifests : tab.files;
    if (list.some((c) => c.url === details.url)) return;
    const capture = {
        url: details.url,
        size: mediaSize(details.responseHeaders),
        headers: sent?.headers ?? {},
        frameId: details.frameId,
        sentAt,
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

// When the page the tab shows now started.
function shownSince(tabId) {
    return tabUrls.get(tabId)?.changedAt ?? 0;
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

// The capture most likely to be the video that tabId shows now. player is the tab's main player
// (see mainPlayer), or null. Ads often load in frames of their own, so only one frame's captures
// count: the player's, else the page's own, which may load media for a player in a frame. Without
// a player on the page, a frame that is the only one with media will do.
function bestCapture(tabId, player) {
    const tab = captures.get(tabId);
    if (!tab) return null;
    const since = shownSince(tabId);
    const current = [...tab.manifests, ...tab.files].filter((c) => c.sentAt >= since);
    const frames = new Set(current.map((c) => c.frameId));
    let frame = null;
    if (player && frames.has(player.frameId)) frame = player.frameId;
    else if (player?.src) return null; // what the player itself plays is the better answer
    else if (frames.has(0)) frame = 0;
    else if (!player && frames.size === 1) [frame] = frames;
    return bestOf(current.filter((c) => c.frameId === frame), tab.manifests);
}

// The first playlist (the main one comes before the variants it lists), else the largest whole
// file, which skips short clips like ads. Files that share a folder with two others are segments
// of a stream, not whole files.
function bestOf(list, manifests) {
    const manifest = list.find((c) => manifests.includes(c));
    if (manifest) return manifest;
    const folder = (url) => url.split("?")[0].replace(/[^/]*$/, "");
    const perFolder = new Map();
    for (const c of list) perFolder.set(folder(c.url), (perFolder.get(folder(c.url)) || 0) + 1);
    const whole = list.filter((c) => perFolder.get(folder(c.url)) < 3);
    return whole.sort((a, b) => b.size - a.size)[0] || null;
}

// --- Reading a tab ---------------------------------------------------------------------------

// Runs in the extension's isolated world, where the page can't swap out fetch, and the request
// still carries the tab's cookies and container. Fetches again rather than reading the DOM: after
// in-page navigation the DOM still holds the first page's data, and scripts have rewritten what
// extractors look for. Anything but HTML (a link to a video file) yields no html.
async function readTabInPage(url, maxBytes) {
    const info = {
        href: location.href,
        title: document.title,
        userAgent: navigator.userAgent,
        languages: [...navigator.languages],
        html: null,
        finalUrl: null,
        problem: null, // why there is no html
    };
    if (!url) return info;
    // In Firefox's isolated world fetch hands back the page's objects, which Promise.race, an
    // AbortSignal or a typed array made here may not touch (Permission denied); await, .then and
    // TextDecoder may.
    let timedOut = false;
    let stop = () => {};
    const fetchPage = async () => {
        const res = await fetch(url, { credentials: "include" });
        const type = res.headers.get("content-type") || "";
        info.problem = `HTTP ${res.status}, ${type || "no content type"}`;
        if (!res.body) return;
        const reader = res.body.getReader();
        stop = () => reader.cancel().catch(() => {}); // stops a video file from downloading on
        if (timedOut || !res.ok || !/html/i.test(type)) return stop();
        const chunks = [];
        let size = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) {
                info.problem = "page too large";
                return stop();
            }
            chunks.push(value);
        }
        if (timedOut) return;
        const decode = (charset) => {
            const decoder = new TextDecoder(charset);
            return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
        };
        // fetch decodes text as UTF-8 only; honor a charset from the header or a <meta> tag.
        const head = decode("latin1").slice(0, 4096);
        const charset = (/charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
        try {
            info.html = decode(charset || "utf-8");
        } catch {
            info.html = decode("utf-8"); // an unknown charset name
        }
        info.finalUrl = res.url;
    };
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
            timedOut = true;
            info.problem = "timed out";
            stop();
            resolve();
        }, 5000);
    });
    try {
        await Promise.race([fetchPage(), timeout]);
    } catch (err) {
        info.problem = String(err); // blocked or offline: the step goes without the page
    } finally {
        clearTimeout(timer);
    }
    return info;
}

// The largest player in this frame, one that has loaded something before one that hasn't.
function playerInPage() {
    let best = null;
    for (const el of document.querySelectorAll("video, audio")) {
        const { width, height } = el.getBoundingClientRect();
        const src = el.currentSrc || el.src;
        const player = {
            loaded: Boolean(src || el.srcObject),
            area: width * height,
            src: /^https?:/.test(src) ? src : null,
        };
        if (!best || player.loaded > best.loaded || (player.loaded === best.loaded && player.area > best.area)) {
            best = player;
        }
    }
    return best;
}

// The main player of all the tab's frames, as {frameId, src}; src is null when a script feeds it.
async function mainPlayer(tabId) {
    const frames = await browser.scripting
        .executeScript({ target: { tabId, allFrames: true }, func: playerInPage })
        .catch(() => []);
    const players = frames.filter((f) => f.result).map((f) => ({ frameId: f.frameId, ...f.result }));
    players.sort((a, b) => b.loaded - a.loaded || b.area - a.area);
    return players[0] || null;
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

// The page's markup, if it fits in a message to the connector. JSON escapes make it longer, and
// Chromium also writes each "<" as \u003C.
function fittingPage(html) {
    if (typeof html !== "string") return null;
    const bytes = new TextEncoder().encode(JSON.stringify(html)).length + 5 * (html.split("<").length - 1);
    return bytes <= MAX_PAGE_JSON_BYTES ? html : null;
}

function acceptLanguage(languages) {
    return languages.map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}`)).join(",");
}

// The headers a browser sends with every request from the page.
function browserHeaders(info) {
    const headers = { "User-Agent": info.userAgent, Referer: originOf(info.href) };
    if (info.languages.length > 0) headers["Accept-Language"] = acceptLanguage(info.languages);
    return headers;
}

function sameDocument(a, b) {
    return a.split("#")[0] === b.split("#")[0];
}

// What a tab offers beyond its page: what its player requested, else what the player plays.
async function mediaJob(tabId, info) {
    const player = await mainPlayer(tabId);
    const capture = bestCapture(tabId, player);
    if (capture) {
        return { url: capture.url, headers: { ...browserHeaders(info), ...capture.headers }, title: info.title };
    }
    return player?.src ? { url: player.src, headers: browserHeaders(info), title: info.title } : null;
}

// --- Loading the page again, out of sight ---------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Hidden tabs that are open, kept across a background restart so it can close them. One change at
// a time: two at once would each write a list without the other's change.
let hiddenChange = Promise.resolve();
function trackHidden(change) {
    hiddenChange = hiddenChange.then(async () => {
        try {
            const { hiddenOpen = [] } = await browser.storage.session.get("hiddenOpen");
            await browser.storage.session.set({ hiddenOpen: await change(hiddenOpen) });
        } catch (err) {
            console.warn("Cannot track hidden tabs:", err?.message || err);
        }
    });
    return hiddenChange;
}

// Closes only the tab: a minimized window goes with its last tab, and the user may have restored
// it and opened tabs of their own there.
async function closeHidden(tabId) {
    try {
        await browser.tabs.remove(tabId);
    } catch {
        // Already closed.
    }
}

// Opens url where the user doesn't see it: in Firefox a hidden copy of the source tab, which
// keeps its window and container (so the page sees the same login) without the cookies
// permission that tabs.create needs for a container; elsewhere a minimized window, private when
// the source was. Null when the page would load with another login than the source tab had.
async function openHidden(url, source, d) {
    let tabId = null;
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
            tabId = tab.id;
            await trackHidden((open) => [...open, tabId]);
            if (source && !sameDocument(tab.url || source.url || "", url)) {
                await browser.tabs.update(tabId, { url });
            }
            await browser.tabs.hide(tabId).catch(() => {});
        } else {
            const win = await browser.windows.create({
                url,
                focused: false,
                state: "minimized",
                incognito: Boolean(source?.incognito ?? d.incognito),
            });
            tabId = win.tabs[0].id;
            await trackHidden((open) => [...open, tabId]);
        }
        await browser.tabs.update(tabId, { muted: true }).catch(() => {});
        return tabId;
    } catch (err) {
        console.warn("Cannot open a hidden tab:", err?.message || err);
        if (tabId != null) await forgetHidden(tabId);
        return null;
    }
}

async function forgetHidden(tabId) {
    await closeHidden(tabId);
    await trackHidden((open) => open.filter((id) => id !== tabId));
}

// A background restart in the middle of loadFresh leaves its hidden tab open.
trackHidden(async (open) => {
    for (const tabId of open) await closeHidden(tabId);
    return [];
});

function startPlayersInPage() {
    for (const el of document.querySelectorAll("video, audio")) {
        el.muted = true;
        el.play()?.catch(() => {});
    }
}

// Loads url in a hidden tab, waits for its player to ask for media or for the page to settle,
// and returns what a media or page step can use, or {skipped: why}. isCancelled stops the wait early.
async function loadFresh(url, source, d, isCancelled) {
    const tabId = await openHidden(url, source, d);
    if (tabId == null) return { skipped: "could not open a hidden tab" };
    try {
        const deadline = Date.now() + HIDDEN_LOAD_TIMEOUT_MS;
        let loadedAt = 0;
        let mediaSeenAt = 0;
        while (Date.now() < deadline && !isCancelled()) {
            await sleep(250);
            // One video can't stand in for a playlist, which needs the page alone.
            const found = d.playlist ? null : captures.get(tabId);
            if (found?.manifests.some((c) => c.frameId === 0)) break;
            if (found) {
                // Fresh links may expire soon, but a file or a frame's playlist may be an ad: give
                // the main video a moment to show up.
                mediaSeenAt = mediaSeenAt || Date.now();
                if (Date.now() - mediaSeenAt > HIDDEN_MORE_MEDIA_MS) break;
            }
            const tab = await browser.tabs.get(tabId).catch(() => null);
            if (!tab) return { skipped: "the hidden tab was closed" };
            if (tab.status === "complete" && !loadedAt) {
                loadedAt = Date.now();
                // Background tabs may not autoplay; asking costs nothing.
                await browser.scripting
                    .executeScript({ target: { tabId }, func: startPlayersInPage })
                    .catch(() => {});
            }
            if (loadedAt && !mediaSeenAt && Date.now() - loadedAt > HIDDEN_SETTLE_MS) break;
        }
        if (isCancelled()) return { skipped: "cancelled" };
        const info = await readTab(tabId);
        if (!info) return { skipped: "could not read the hidden tab" };
        const job = d.playlist ? null : await mediaJob(tabId, info);
        if (job) return job;
        // No media requested: the markup after scripts ran may still hold the links.
        const [rendered] = await browser.scripting
            .executeScript({
                target: { tabId },
                func: (max) => {
                    const html = document.documentElement.outerHTML;
                    return html.length <= max ? html : null;
                },
                args: [MAX_PAGE_BYTES],
            })
            .catch(() => []);
        const html = fittingPage(rendered?.result);
        if (!html) return { skipped: "no media requested, and the page is unreadable or too large" };
        return { url, pageHtml: html, pageUrl: info.href, headers: browserHeaders(info) };
    } finally {
        captures.delete(tabId);
        await forgetHidden(tabId);
    }
}

// --- The steps ---------------------------------------------------------------------------------

// What yt-dlp gets for step on download d: {url, pageHtml?, pageUrl?, headers?, title?}, or
// {skipped: why} when the step has nothing to offer for this download.
async function prepareFallback(step, d, isCancelled) {
    const tab = d.tabId == null ? null : await browser.tabs.get(d.tabId).catch(() => null);
    if (step === "page") {
        if (!tab) return { skipped: "the tab is closed" };
        const info = await readTab(tab.id, d.url);
        if (!info) return { skipped: "could not read the tab" };
        const html = fittingPage(info.html);
        if (!html) return { skipped: info.html ? "page too large" : info.problem };
        return { url: d.url, pageHtml: html, pageUrl: info.finalUrl, headers: browserHeaders(info) };
    }
    if (step === "captured") {
        // The tab's media belongs to the page it shows, not to a link on it, and one video can't
        // stand in for a playlist.
        if (d.playlist) return { skipped: "a playlist" };
        if (!tab || !sameDocument(tab.url || "", d.url)) return { skipped: "the tab doesn't show this page" };
        const info = await readTab(tab.id);
        if (!info) return { skipped: "could not read the tab" };
        return (await mediaJob(tab.id, info)) || { skipped: "the tab requested no media" };
    }
    if (step === "fresh") {
        return loadFresh(d.url, tab, d, isCancelled);
    }
}
