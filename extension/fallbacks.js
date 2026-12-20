// Ways to get a download without handing yt-dlp any cookies, tried in order after yt-dlp on its
// own fails. Each step gives yt-dlp something the browser has and yt-dlp can't get by itself:
//   page:     the page as the browser gets it, fetched again from the tab, with the browser's
//             User-Agent, Accept-Language and Referer (see native/page_plugin.py)
//   captured: the media the tab's player requested, with the headers the browser sent
//   fresh:    the page loaded again in a hidden tab for new links: what its player requests,
//             else its markup after its scripts ran
// The browser uses its own cookies to load pages here, as it would for the user, but no cookie or
// login header reaches yt-dlp from these steps: only the cookie setting may send them. Keep the
// browser's own logged-in requests to a minimum too: prefer what the tab already loaded over
// fetching anything again with the login, and never replay a site's API calls.
const FALLBACK_STEPS = ["page", "captured", "fresh"];

const MAX_PAGE_BYTES = 8 << 20;
const MAX_PAGE_JSON_BYTES = 15 << 20; // the connector skips messages over 16 MiB
const MAX_MANIFESTS_PER_TAB = 10;
const MAX_FILES_PER_TAB = 30;
const HIDDEN_LOAD_TIMEOUT_MS = 20000;
const HIDDEN_SETTLE_MS = 6000; // after the hidden page loads, how long its player gets to ask for media
const HIDDEN_MORE_MEDIA_MS = 2000; // after a file shows up, how long a playlist or the main video gets
const TRACK_PROBE_BYTES = 64 << 10; // enough for the track list at the start of a streamed MP4
const MAX_TRACK_PROBES = 16; // the largest files the player fetched, checked for their tracks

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

// A player may ask for part of a file by naming the byte range in the query instead of a Range
// header: Facebook's bytestart=X&byteend=Y, YouTube's range=X-Y. The server answers 200 with only
// those bytes, so the URL as asked names a fragment. Returns the URL without the range, which
// names the whole file, or null when no query parameters span exactly the body's length, or
// several sets of them do and nothing tells which is the range.
function wholeFileUrl(url, bodyBytes) {
    if (!bodyBytes) return null;
    const noFragment = url.split("#")[0];
    const at = noFragment.indexOf("?");
    if (at < 0) return null;
    const base = noFragment.slice(0, at);
    // Taken apart by hand: re-encoding the query could break a signature over it.
    const params = noFragment
        .slice(at + 1)
        .split("&")
        .map((raw) => ({ raw, value: raw.slice(raw.indexOf("=") + 1 || raw.length) }));
    const spans = (start, end) => end - start + 1 === bodyBytes || end - start === bodyBytes;
    let ranges = []; // each a list of indexes into params
    params.forEach((p, i) => {
        const m = /^(\d+)-(\d+)$/.exec(p.value);
        if (m && spans(Number(m[1]), Number(m[2]))) ranges.push([i]);
    });
    params.forEach((start, i) => {
        params.forEach((end, j) => {
            if (i !== j && /^\d+$/.test(start.value) && /^\d+$/.test(end.value) && spans(Number(start.value), Number(end.value))) {
                ranges.push([i, j]);
            }
        });
    });
    // A start and an end are written side by side, start first.
    if (ranges.length > 1) ranges = ranges.filter((r) => r.length === 1 || r[1] === r[0] + 1);
    if (ranges.length !== 1) return null;
    const rest = params.filter((_, i) => !ranges[0].includes(i)).map((p) => p.raw);
    return rest.length > 0 ? `${base}?${rest.join("&")}` : base;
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
    const fragmentBytes = Number(headerValue(details.responseHeaders, "content-length")) || 0;
    const whole = kind === "file" && details.statusCode === 200 ? wholeFileUrl(details.url, fragmentBytes) : null;
    const url = whole || details.url;
    const seen = list.find((c) => c.url === url);
    if (seen) {
        // The player fetching more of a file is what makes it the main video, not an ad.
        if (whole) seen.size += fragmentBytes;
        return;
    }
    const capture = {
        url,
        kind,
        // For a file fetched in fragments, how much of it the player fetched so far.
        size: whole ? fragmentBytes : mediaSize(details.responseHeaders),
        fragmented: Boolean(whole),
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
    const list = playerCaptures(tabId, player);
    return list && bestOf(list);
}

// The captures of the one frame bestCapture takes them from, or null.
function playerCaptures(tabId, player) {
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
    return current.filter((c) => c.frameId === frame);
}

// The first playlist (the main one comes before the variants it lists), else the largest whole
// file, which skips short clips like ads.
function bestOf(list) {
    return list.find((c) => c.kind === "manifest") || wholeFiles(list)[0] || null;
}

// The whole files in list, largest first. Files that share a folder with two other files are
// segments of a stream, not whole files, unless the player fetched them in fragments. A playlist
// beside them doesn't count.
function wholeFiles(list) {
    const folder = (url) => url.split("?")[0].replace(/[^/]*$/, "");
    const perFolder = new Map();
    for (const c of list) if (c.kind === "file") perFolder.set(folder(c.url), (perFolder.get(folder(c.url)) || 0) + 1);
    const whole = list.filter((c) => c.kind === "file" && (c.fragmented || perFolder.get(folder(c.url)) < 3));
    return whole.sort((a, b) => b.size - a.size);
}

// What the start of an MP4 file says about it: {kind, duration}. kind is "video" or "audio" when
// its tracks are all of that kind, else null; duration is in seconds, or null when unknown. Null
// for anything but an MP4 whose track list fits in bytes.
function mp4Tracks(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const text = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
    const handlers = new Set();
    let complete = false;
    let timescale = 0;
    let duration = 0; // from mvhd: a whole file's
    let fragmentsDuration = 0; // from mehd: a streamed file's, whose mvhd says 0
    let indexSeconds = 0; // from sidx, the index of a streamed file's segments, after moov
    let sawIndex = false;
    // A full box's version 1 has 64-bit times, version 0 32-bit ones.
    const time = (at, version) => (version === 1 ? Number(view.getBigUint64(at)) : view.getUint32(at));
    const walk = (start, end, depth) => {
        for (let at = start; at + 8 <= end; ) {
            let size = view.getUint32(at);
            let header = 8;
            if (size === 1) {
                if (at + 16 > end) return;
                size = Number(view.getBigUint64(at + 8));
                header = 16;
            } else if (size === 0) {
                size = bytes.length - at; // to the end of the file
            }
            if (size < header) return;
            const type = text(at + 4);
            const body = at + header;
            const fits = (length) => body + length <= end;
            if (depth === 0 && type === "moov") {
                if (at + size > bytes.length) return; // cut off: tracks may be missing
                complete = true;
            }
            if (type === "moov" || type === "trak" || type === "mdia" || type === "mvex") {
                walk(body, Math.min(at + size, end), depth + 1);
            } else if (type === "hdlr" && fits(12)) {
                handlers.add(text(body + 8));
            } else if (type === "mvhd" && fits(32)) {
                const version = bytes[body];
                timescale = view.getUint32(body + (version === 1 ? 20 : 12));
                duration = time(body + (version === 1 ? 24 : 16), version);
            } else if (type === "mehd" && fits(bytes[body] === 1 ? 12 : 8)) {
                fragmentsDuration = time(body + 4, bytes[body]);
            } else if (type === "sidx" && depth === 0 && at + size <= end && fits(32)) {
                // Only the first index counts. One with a single entry may index just the first
                // fragment, as when every fragment has its own (ffmpeg's -movflags dash), so its
                // length is the file's only when it indexes several.
                const refs = body + (bytes[body] === 1 ? 28 : 20); // after the version's times
                const count = view.getUint16(refs + 2);
                if (!sawIndex && count > 1 && refs + 4 + 12 * count <= at + size) {
                    let units = 0;
                    for (let i = 0; i < count; i++) units += view.getUint32(refs + 4 + 12 * i + 4);
                    const indexScale = view.getUint32(body + 8);
                    indexSeconds = indexScale ? units / indexScale : 0;
                }
                sawIndex = true;
            }
            if (depth === 0 && (type === "moof" || type === "mdat")) return; // the media itself
            at += size;
        }
    };
    walk(0, bytes.length, 0);
    if (!complete) return null;
    let kind = null;
    if (handlers.has("vide") && !handlers.has("soun")) kind = "video";
    if (handlers.has("soun") && !handlers.has("vide")) kind = "audio";
    const units = duration || fragmentsDuration;
    return { kind, duration: (timescale && units ? units / timescale : indexSeconds) || null };
}

// The first bytes of url, fetched in the frame whose player fetched the file, so the request
// passes the same Referer and CORS checks the player's did, but carries no cookies. Returns them as
// text in which each character is one byte (x-user-defined decodes byte b above 0x7F to U+F700+b),
// or null. In Firefox's isolated world the page's chunks may only go through a TextDecoder.
async function firstBytesInPage(url, max) {
    try {
        const res = await fetch(url, { credentials: "omit", headers: { Range: `bytes=0-${max - 1}` } });
        if (!res.ok || !res.body) return null;
        const reader = res.body.getReader();
        const decoder = new TextDecoder("x-user-defined");
        let text = "";
        while (text.length < max) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
        }
        reader.cancel().catch(() => {}); // a server that ignored the Range would send it all
        return text.slice(0, max);
    } catch {
        return null;
    }
}

// What the start of a captured file says about it (see mp4Tracks), or null.
async function trackInfo(tabId, capture) {
    const probe = browser.scripting
        .executeScript({
            target: { tabId, frameIds: [capture.frameId] },
            func: firstBytesInPage,
            args: [capture.url, TRACK_PROBE_BYTES],
        })
        .then(([injection]) => injection?.result, () => null);
    const text = await Promise.race([probe, sleep(5000)]);
    if (typeof text !== "string") return null;
    try {
        const bytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);
        const info = mp4Tracks(bytes);
        return info && { ...info, prints: fragmentPrints(bytes) };
    } catch {
        return null; // a box that says it is larger than it is
    }
}

// Fingerprints of the first 8 distinct media fragments at the top level of a file's first bytes, as
// hook.js takes them of what a player appends, so a file whose first fragment a player appended
// shares a print with it: FNV-1a of the first 1024 bytes of a moof box, then of the first 4096
// bytes of the payload of the mdat box right after it, if one follows. The moof alone is only
// timing and sizes, which two files encoded alike can share. Keep the two the same: a test checks.
function fragmentPrints(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const fnv = (hash, start, end) => {
        for (let i = start; i < end; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
        return hash;
    };
    // {size, type, header} of the box at at, or null when it doesn't fit or isn't one.
    const boxAt = (at) => {
        if (at + 8 > bytes.length) return null;
        let size = view.getUint32(at);
        let header = 8;
        if (size === 1) {
            if (at + 16 > bytes.length) return null;
            size = Number(view.getBigUint64(at + 8));
            header = 16;
        }
        const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        if (!/^[a-z0-9 ]{4}$/i.test(type) || (size !== 0 && size < header)) return null;
        return { size: size === 0 ? Infinity : size, type, header };
    };
    const prints = [];
    for (let at = 0, box = boxAt(0); box && prints.length < 8; ) {
        const next = at + box.size;
        if (box.type === "moof") {
            const moofEnd = at + Math.min(box.size, 1024);
            if (moofEnd > bytes.length) break;
            let hash = fnv(0x811c9dc5, at, moofEnd);
            const after = boxAt(next);
            if (!after) break; // the file goes on past these bytes: what follows is unknown
            if (after.type === "mdat") {
                const start = next + after.header;
                const end = start + Math.min(after.size - after.header, 4096);
                if (end > bytes.length) break;
                hash = fnv(hash, start, end);
            }
            if (!prints.includes(hash.toString(16))) prints.push(hash.toString(16)); // distinct, as hook.js keeps them
        }
        at = next;
        box = boxAt(at);
    }
    return prints;
}

// The video a media link names, when its CDN names it: Facebook's and Instagram's put base64 JSON
// in an efg parameter, with the video's ids and an encoding tag: "dash_…" for a streamed picture,
// ending in "audio" for a sound. {id, kind}, kind "video", "audio" or null, or null for another
// host or a link that names no video. The id is read as text: it is too large for a JS number.
function linkedVideo(url) {
    try {
        const link = new URL(url);
        if (!/(^|\.)(fbcdn\.net|cdninstagram\.com)$/.test(link.hostname)) return null;
        const efg = link.searchParams.get("efg");
        if (!efg) return null;
        const json = atob(efg.replace(/-/g, "+").replace(/_/g, "/"));
        // Every link has the asset id; the streamed ones also have video_id, which differs.
        const id = (/"xpv_asset_id":\s*(\d+)/.exec(json) || /"video_id":\s*(\d+)/.exec(json) || [])[1];
        if (!id) return null;
        const tag = /"vencode_tag":\s*"([^"]*)"/.exec(json)?.[1] || "";
        const kind = /audio$/i.test(tag) ? "audio" : /^dash_/i.test(tag) ? "video" : null;
        return { id, kind };
    } catch {
        return null;
    }
}

// Whether a file's length in seconds is the player's: within a frame or an audio packet, and
// another video rarely comes within a second.
function sameLength(a, b) {
    return Math.abs(a - b) <= Math.max(1, 0.005 * Math.max(a, b));
}

// Whether a sound of soundLength seconds may go with a picture of pictureLength: about as long,
// or shorter by up to 3 s or 10%, as a soundtrack may end before the picture does (on Facebook a
// 34.7 s picture came with a 33.4 s sound). Another video's sound, such as the 17.7 s one
// fetched beside a silent 25.7 s video, stays out, and so does a longer one.
function soundFits(soundLength, pictureLength) {
    if (sameLength(soundLength, pictureLength)) return true;
    return soundLength < pictureLength && pictureLength - soundLength <= Math.max(3, 0.1 * pictureLength);
}

// The files of the video the player shows, among the whole files it fetched: {video, audio,
// exact, checked}. Players that stream with Media Source Extensions (Facebook's, for one) fetch
// the picture and the sound as two files, and while the page is open they may also fetch other
// videos, such as the next one or a preview. No file whose length contradicts the player's is
// taken. Best first, the files are told by:
//   1. what the player appended (player.appended, from hook.js): the file whose first fragments
//      went into a buffer (see fedBy). When every buffer is told so and a picture is among them,
//      the result is exact; a picture or a sound told so is kept, and its other half found as
//      below.
//   2. lengths: files whose length matches the player's come first, then those of unknown length
//      (not an MP4, or its track list isn't at the start); in each group the largest first, as the
//      player fetched the most of it. Its other half is the one its link names as the same video
//      (linkedVideo), else, of those whose links name no other video, one whose length fits
//      (soundFits): known lengths first, the closest, then the one fetched nearest in time.
// An <audio> player's file is a sound, so video holds the sound; a video player's sound alone is
// no answer. audio is null when the picture holds both or has no sound that can be told; checked
// says what the files turned out to be and how they were paired, for the log. The result is null
// when no file can be the player's.
async function pictureAndSound(tabId, list, player) {
    const files = wholeFiles(list);
    const length = player?.duration;
    const checked = [];
    let unchecked = files;
    // At most MAX_TRACK_PROBES files a round, all at once, so a cancelled download waits for at
    // most one probe's timeout a round.
    const check = async (some) => {
        unchecked = unchecked.filter((c) => !some.includes(c));
        const infos = await Promise.all(some.map((c) => trackInfo(tabId, c)));
        const found = some.map((capture, i) => ({
            capture,
            kind: infos[i]?.kind ?? null,
            duration: infos[i]?.duration ?? null,
            prints: infos[i]?.prints ?? [],
        }));
        checked.push(...found);
        return [
            ...found.filter((c) => length && c.duration != null && sameLength(c.duration, length)),
            ...found.filter((c) => !length || c.duration == null),
        ];
    };
    const candidates = await check(files.slice(0, MAX_TRACK_PROBES));
    const result = (video, audio, how, exact = false) => {
        const seconds = (s) => (s ? `${s.toFixed(1)} s` : "unknown length");
        const what = checked.map((c) => `${c.kind || "?"} ${seconds(c.duration)}`).join(", ");
        const of = length ? `, the player's ${seconds(length)}` : "";
        return { video, audio, exact, checked: `${how}; checked ${checked.length} of ${files.length} files${of}: ${what}` };
    };
    // Whether a checked file's length, when known, fits the player's.
    const ofPlayer = (c) => {
        if (!length || c.duration == null) return true;
        return c.kind === "audio" ? soundFits(c.duration, length) : sameLength(c.duration, length);
    };

    // The other half of to (a checked file) of kind: the file its link names as the same video,
    // checked or not; else, of the checked files whose links name no other video, one whose
    // length fits to's (the player's, when to's is unknown), known lengths first, the closest,
    // then the one fetched nearest in time. strong when it can hardly be bettered: named by the
    // link, or within half a second.
    const other = (to, kind) => {
        const id = linkedVideo(to.capture.url)?.id;
        const entry = (c) => checked.find((e) => e.capture === c);
        const kindOf = (c) => entry(c)?.kind ?? linkedVideo(c.url)?.kind ?? null;
        const named = id && files.find((c) => c !== to.capture && linkedVideo(c.url)?.id === id && kindOf(c) === kind);
        if (named) return { match: entry(named) || { capture: named, kind, duration: null }, strong: true };
        const reference = to.duration ?? length;
        const fits = (c) => {
            if (c.duration == null || !reference) return true;
            return kind === "audio" ? soundFits(c.duration, reference) : to.duration == null || soundFits(to.duration, c.duration);
        };
        const otherVideo = (c) => {
            const linked = linkedVideo(c.capture.url);
            return id && linked && linked.id !== id;
        };
        const off = (c) => (c.duration == null || !reference ? Infinity : Math.abs(c.duration - reference));
        const gap = (c) => Math.abs(c.capture.sentAt - to.capture.sentAt);
        const fitting = checked.filter((c) => c !== to && c.kind === kind && fits(c) && ofPlayer(c) && !otherVideo(c));
        const [match] = fitting.sort((a, b) => off(a) - off(b) || gap(a) - gap(b));
        return { match: match || null, strong: Boolean(match && off(match) <= 0.5) };
    };
    // other(), checking more files first when the match can be bettered and files are left:
    // nearest in time to `to` first, as a feed's other videos can fill the first round.
    const otherHalf = async (to, kind) => {
        let found = other(to, kind);
        if (!found.strong && unchecked.length > 0) {
            const fromTo = (c) => Math.abs(c.sentAt - to.capture.sentAt);
            candidates.push(...(await check([...unchecked].sort((a, b) => fromTo(a) - fromTo(b)).slice(0, MAX_TRACK_PROBES))));
            found = other(to, kind);
        }
        return found.match;
    };

    // The checked file whose first fragments went into buffer, or null: of the files that share
    // prints with its newest stream that shares any, the one that shares the most, if only one
    // does (videos may open alike, on black). Older streams count, as a player that switches
    // quality starts a stream in the middle of the next file, but there a file whose length
    // contradicts the player's doesn't: that stream was the last video's, in a reused buffer.
    const fedBy = (buffer) => {
        for (let i = buffer.streams.length - 1; i >= 0; i--) {
            const stream = buffer.streams[i];
            const newest = i === buffer.streams.length - 1;
            const shared = (c) => c.prints.filter((print) => stream.includes(print)).length;
            const matches = checked.filter((c) => shared(c) > 0 && (newest || ofPlayer(c))).sort((a, b) => shared(b) - shared(a));
            if (matches.length > 0) return matches.length === 1 || shared(matches[0]) > shared(matches[1]) ? matches[0] : null;
        }
        return null;
    };
    const buffers = player?.appended || [];
    if (buffers.some((b) => b.streams.some((stream) => stream.length > 0))) {
        if (!buffers.every(fedBy) && unchecked.length > 0) candidates.push(...(await check(unchecked.slice(0, MAX_TRACK_PROBES))));
        const fed = buffers.map(fedBy);
        const pictures = fed.filter((c) => c && c.kind !== "audio");
        const sounds = fed.filter((c) => c && c.kind === "audio");
        const all = fed.every(Boolean);
        if (pictures.length <= 1 && sounds.length <= 1) {
            const [picture] = pictures;
            const [sound] = sounds;
            const how = all ? "as the player appended them" : "partly as the player appended them";
            if (player?.audio && (sound || picture)) return result((sound || picture).capture, null, how, all);
            if (!player?.audio && picture) {
                if (all) return result(picture.capture, sound?.capture ?? null, how, true);
                // A buffer not told yet: its file is found as below.
                const found = sound ?? (buffers.length > 1 ? await otherHalf(picture, "audio") : null);
                return result(picture.capture, found?.capture ?? null, how);
            }
            if (!player?.audio && sound) {
                const found = await otherHalf(sound, "video");
                if (found) return result(found.capture, sound.capture, how);
            }
        }
    }

    let [first] = candidates;
    if (!first) return null;
    if (player?.audio) {
        const sound = candidates.find((c) => c.kind === "audio") || candidates.find((c) => c.kind !== "video") || first;
        return result(sound.capture, null, "the player's sound");
    }
    if (first.kind === "audio") {
        const picture = await otherHalf(first, "video");
        if (picture) return result(picture.capture, first.capture, "by link and length");
        // That sound is another video's: pair the largest picture instead.
        first = candidates.find((c) => c.kind !== "audio");
        if (!first) return null;
    }
    if (first.kind !== "video") return result(first.capture, null, "by length");
    return result(first.capture, (await otherHalf(first, "audio"))?.capture ?? null, "by link and length");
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

// The players in this frame: how much of them is on screen, whether they play, have a source and
// any media yet, what they play when that's a URL, and their length once known. A feed of short
// videos (Facebook's reels) keeps the ones before and after the shown one loaded, as large as it
// but out of view, so only the visible part counts.
function playersInPage() {
    const onScreen = (start, end, size) => Math.max(0, Math.min(end, size) - Math.max(start, 0));
    return [...document.querySelectorAll("video, audio")].map((el) => {
        const { left, top, right, bottom } = el.getBoundingClientRect();
        const shown = !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        const src = el.currentSrc || el.src;
        return {
            loaded: Boolean(src || el.srcObject),
            hasMedia: el.readyState > 0,
            playing: !el.paused,
            audio: el.tagName === "AUDIO",
            area: shown ? onScreen(left, right, innerWidth) * onScreen(top, bottom, innerHeight) : 0,
            src: /^https?:/.test(src) ? src : null,
            blob: /^blob:/.test(src) ? src : null, // a MediaSource's, see hook.js
            duration: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null,
        };
    });
}

// The tab's main player, as {frameId, src, duration, audio, appended, waiting}: in the frame of
// the player most on screen that has loaded something (another frame's empty placeholder doesn't
// count), the player most on screen, a playing one when two show as much. src is null when a
// script feeds it, duration null until it's known, audio true for an <audio> element, appended
// what hook.js noted of what each of its buffers was fed, or null. waiting means the player has
// no source yet, as before playback starts: what its frame fetched so far is other players', such
// as a preview of the next video. A player fed by a script that has started on its own media has
// a source (a blob: URL) before it has any media.
async function mainPlayer(tabId) {
    const frames = await browser.scripting
        .executeScript({ target: { tabId, allFrames: true }, func: playersInPage })
        .catch(() => []);
    const players = frames.flatMap((f) => (f.result || []).map((p, index) => ({ frameId: f.frameId, index, ...p })));
    if (players.length === 0) return null;
    const larger = (a, b) => b.area - a.area || b.playing - a.playing;
    players.sort((a, b) => b.loaded - a.loaded || larger(a, b));
    const { frameId } = players[0];
    const [main] = players.filter((p) => p.frameId === frameId).sort(larger);
    // What hook.js saw appended to its buffers, if a script feeds it and the hook ran first. The
    // page's own world answers, so the answer gets a deadline and a check.
    const lookup = browser.scripting
        .executeScript({ target: { tabId, frameIds: [frameId] }, world: "MAIN", func: appendedInPage, args: [main.index, main.blob] })
        .then(([injection]) => injection?.result, () => null);
    return {
        frameId,
        src: main.src,
        duration: main.duration,
        audio: main.audio,
        appended: validAppended(await Promise.race([lookup, sleep(2000)])),
        waiting: !main.loaded && !main.hasMedia,
    };
}

// Runs in the page's own world: what hook.js noted of the buffers of the player playing blob (a
// MediaSource's URL), else of the index-th player in playersInPage's order, or null. By its URL,
// the player found is the same one even if the page added or removed players meanwhile.
function appendedInPage(index, blob) {
    const look = globalThis[Symbol.for("dlp-ext.appended")];
    const players = [...document.querySelectorAll("video, audio")];
    const el = blob ? players.find((p) => (p.currentSrc || p.src) === blob) : players[index];
    return typeof look === "function" && el ? look(el) : null;
}

// appendedInPage's answer as [{type, streams}], or null for anything else. Every element is
// checked, holes included: the page's own world wrote it.
function validAppended(value) {
    const list = (v, max, valid) => {
        if (!Array.isArray(v) || v.length > max) return false;
        for (let i = 0; i < v.length; i++) if (!valid(v[i])) return false;
        return true;
    };
    const print = (p) => typeof p === "string" && /^[0-9a-f]{1,8}$/.test(p);
    const buffer = (b) => b !== null && typeof b === "object" && [null, "video", "audio"].includes(b.type) && list(b.streams, 4, (s) => list(s, 8, print));
    if (!list(value, 8, buffer)) return null;
    return value.map((b) => ({ type: b.type, streams: b.streams.map((stream) => [...stream]) }));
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
    if (player?.waiting) return null;
    const job = (video, audio, checked) => ({
        url: video.url,
        headers: { ...browserHeaders(info), ...video.headers },
        title: info.title,
        audioUrl: audio?.url,
        checked,
    });
    const list = playerCaptures(tabId, player);
    const best = list && bestOf(list);
    if (best?.kind === "manifest") {
        // A playlist in the same frame may be an ad's: files the player was seen playing win.
        const pair = player?.appended && (await pictureAndSound(tabId, list, player));
        return pair?.exact ? job(pair.video, pair.audio, pair.checked) : job(best);
    }
    const pair = best && (await pictureAndSound(tabId, list, player));
    if (pair) return job(pair.video, pair.audio, pair.checked);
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
                // Background tabs may not autoplay; asking costs nothing. Players in frames too.
                await browser.scripting
                    .executeScript({ target: { tabId, allFrames: true }, func: startPlayersInPage })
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
        return (await mediaJob(tab.id, info)) || { skipped: "the tab's main player requested no media yet" };
    }
    if (step === "fresh") {
        return loadFresh(d.url, tab, d, isCancelled);
    }
}
