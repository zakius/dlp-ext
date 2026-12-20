// Runs the extension's background scripts against a stub of the browser API.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Any API call not listed in api does nothing.
function stub(api = {}) {
    const anything = new Proxy(function () {}, {
        get: (_, key) => (key === "then" ? undefined : anything),
        apply: () => Promise.resolve(undefined),
    });
    const wrap = (target) =>
        new Proxy(target, {
            get(t, key) {
                if (!(key in t)) return key === "then" ? undefined : anything;
                return typeof t[key] === "object" && t[key] !== null ? wrap(t[key]) : t[key];
            },
        });
    return wrap(api);
}

// Returns a function that evaluates code among the extension's own functions and constants.
function load(api, files = ["fallbacks.js"]) {
    const context = vm.createContext({
        browser: stub(api), console, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    for (const file of files) {
        vm.runInContext(readFileSync(`${import.meta.dir}/../extension/${file}`, "utf8"), context);
    }
    return (code) => vm.runInContext(code, context);
}

function sessionStorage(data = {}) {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
    return {
        data,
        get: async (key) => (await tick(), structuredClone({ [key]: data[key] })),
        set: async (change) => (await tick(), void Object.assign(data, structuredClone(change))),
    };
}

// The media request a player makes, as webRequest reports it.
function request(run, { id, url, at, frameId = 0, type = "application/vnd.apple.mpegurl", size = 1 }) {
    const d = { requestId: id, tabId: 1, frameId, url, type: "xmlhttprequest", timeStamp: at, statusCode: 200 };
    run(`onMediaRequestSent(${JSON.stringify({ ...d, requestHeaders: [] })})`);
    const responseHeaders = [{ name: "Content-Type", value: type }, { name: "Content-Length", value: String(size) }];
    run(`onMediaResponse(${JSON.stringify({ ...d, responseHeaders })})`);
}

test("only headers that can't carry a login are kept, and only the site of the Referer", () => {
    const run = load();
    const sent = {
        "User-Agent": "UA", Referer: "https://site.invalid/watch?key=private", Cookie: "a=b",
        "X-Access": "login", Authorization: "Bearer x", Range: "bytes=0-",
    };
    const headers = Object.entries(sent).map(([name, value]) => ({ name, value }));
    expect({ ...run(`keptHeaders(${JSON.stringify(headers)})`) }).toEqual({
        "User-Agent": "UA",
        Referer: "https://site.invalid/",
    });
});

test("a page that escapes to more than the connector reads is left out", () => {
    const run = load();
    expect(run('fittingPage("<p>" + "a".repeat(8 << 20))')).not.toBeNull();
    expect(run('fittingPage("\\\\".repeat(8 << 20))')).toBeNull();
    expect(run('fittingPage("<".repeat(4 << 20))')).toBeNull();
});

test("after in-page navigation a full capture list makes room for the new video", () => {
    const run = load();
    const now = Date.now();
    for (let i = 0; i < 10; i++) request(run, { id: `old${i}`, url: `https://cdn.invalid/${i}.m3u8`, at: now - 1000 });
    run('onTabUrlChanged(1, { url: "https://site.invalid/next" })');
    request(run, { id: "new", url: "https://cdn.invalid/0.m3u8", at: now + 1000 });
    expect(run("bestCapture(1, null)").sentAt).toBe(now + 1000);
});

test("a byte range in the query is taken off, leaving the whole file", () => {
    const run = load();
    const whole = (url, bytes) => run(`wholeFileUrl(${JSON.stringify(url)}, ${bytes})`);
    expect(whole("https://cdn.invalid/v.mp4?efg=a%3D&bytestart=1000&byteend=1999&oh=x", 1000)).toBe(
        "https://cdn.invalid/v.mp4?efg=a%3D&oh=x"
    );
    expect(whole("https://cdn.invalid/videoplayback?range=0-1233&sig=y", 1234)).toBe(
        "https://cdn.invalid/videoplayback?sig=y"
    );
    expect(whole("https://cdn.invalid/v.mp4?bytestart=0&byteend=99", 100)).toBe("https://cdn.invalid/v.mp4");
    // Numbers that don't span the body, such as a timestamp, stay.
    expect(whole("https://cdn.invalid/c.mp4?t=1797800654424&n=3", 65536)).toBeNull();
    expect(whole("https://cdn.invalid/v.mp4?bytestart=0&byteend=99", 0)).toBeNull();
    // Of several numbers that span the body, the range is the two side by side.
    expect(whole("https://cdn.invalid/v.mp4?version=1&bytestart=0&byteend=1000&sig=X", 1000)).toBe(
        "https://cdn.invalid/v.mp4?version=1&sig=X"
    );
    expect(whole("https://cdn.invalid/v.mp4?bytestart=0&byteend=99&sig=a?b&other=y", 100)).toBe(
        "https://cdn.invalid/v.mp4?sig=a?b&other=y"
    );
});

test("fragments of one file count as that whole file, even beside other files in its folder", () => {
    const run = load();
    const fragment = (id, file, start, end, at) =>
        request(run, {
            id, at, type: "video/mp4", size: end - start + 1,
            url: `https://cdn.invalid/m366/${file}.mp4?oh=sig&bytestart=${start}&byteend=${end}`,
        });
    fragment("v1", "video", 0, 999, 1);
    fragment("a1", "audio", 0, 499, 2);
    fragment("v2", "video", 1000, 2999, 3);
    fragment("a2", "audio", 500, 999, 4);
    fragment("o1", "other", 0, 99, 5);
    const best = run("bestCapture(1, null)");
    expect(best.url).toBe("https://cdn.invalid/m366/video.mp4?oh=sig");
    expect(best.size).toBe(3000);
    expect(run("captures.get(1).files.length")).toBe(3);
});

// An MP4 box: a 4-byte size, a 4-character type, then its content.
function box(type, ...content) {
    const parts = content.map((c) => (typeof c === "string" ? new TextEncoder().encode(c) : c));
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set(new TextEncoder().encode(type), 4);
    let at = 8;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}
const track = (handler) => box("trak", box("tkhd", new Uint8Array(84)), box("mdia", box("hdlr", new Uint8Array(8), handler, new Uint8Array(12))));

// A 32-bit big-endian number, as MP4 boxes write them.
const u32 = (n) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
// A whole file's header gives its length in mvhd; a streamed one's says 0 there and gives it in mehd.
const mvhd = (timescale, duration) => box("mvhd", new Uint8Array(12), u32(timescale), u32(duration), new Uint8Array(80));
const mehd = (duration) => box("mvex", box("mehd", new Uint8Array(4), u32(duration)));
const mp4 = (handler, seconds) => [box("ftyp", "isom"), box("moov", mvhd(1000, 0), mehd(seconds * 1000), track(handler)), box("moof")];

function mp4Tracks(run, ...boxes) {
    const bytes = [...boxes.flatMap((b) => [...b])];
    return run(`mp4Tracks(new Uint8Array(${JSON.stringify(bytes)}))`);
}

test("the start of an MP4 file tells a picture-only file from a sound-only one, and its length", () => {
    const run = load();
    const ftyp = box("ftyp", "isom");
    expect({ ...mp4Tracks(run, ...mp4("vide", 25.72)) }).toEqual({ kind: "video", duration: 25.72 });
    expect({ ...mp4Tracks(run, ftyp, box("moov", mvhd(48000, 96000), track("soun"))) }).toEqual({ kind: "audio", duration: 2 });
    expect(mp4Tracks(run, ftyp, box("moov", track("vide"), track("soun"))).kind).toBeNull();
    // ffmpeg's streamed files give their length only in the segment index after moov.
    const sidx = box("sidx", new Uint8Array(8), u32(48000), new Uint8Array(10), new Uint8Array([0, 2]),
        u32(0), u32(96000), u32(0), u32(0), u32(48000), u32(0));
    expect(mp4Tracks(run, ftyp, box("moov", track("soun")), sidx, box("moof")).duration).toBe(3);
    // With -movflags dash alone each fragment has its own index: the first one's length isn't the file's.
    const firstFragment = box("sidx", new Uint8Array(8), u32(48000), new Uint8Array(10), new Uint8Array([0, 1]),
        u32(0), u32(96000), u32(0));
    expect(mp4Tracks(run, ftyp, box("moov", track("soun")), firstFragment, box("moof")).duration).toBeNull();
    // An index too short for what it says is ignored, not read past.
    const short = box("sidx", new Uint8Array(8), u32(48000), new Uint8Array(10), new Uint8Array([0, 200]), u32(0));
    expect(mp4Tracks(run, ftyp, box("moov", track("soun")), short, box("moof")).duration).toBeNull();
    // The track list is cut off, so a sound track may follow.
    expect(mp4Tracks(run, ftyp, box("moov", track("vide"), track("soun")).subarray(0, 150))).toBeNull();
    expect(mp4Tracks(run, new TextEncoder().encode("\x1aE\xdf\xa3 webm"))).toBeNull();
});

// A tab whose player fetched files, each an MP4 of a kind and length: {name: [handler, seconds]},
// where 0 seconds is an unknown length; null for a file that isn't an MP4. players is what
// playersInPage finds in the page.
function tabWithFiles(files, players = []) {
    // What firstBytesInPage hands back: one character per byte, as x-user-defined decodes them.
    const asText = (bytes) => String.fromCharCode(...[...bytes].map((b) => (b < 0x80 ? b : 0xf700 + b)));
    const url = "https://site.invalid/post";
    const info = { href: url, title: "Post", userAgent: "UA", languages: [], html: null };
    const run = load({
        tabs: { get: async () => ({ id: 1, url }) },
        scripting: {
            executeScript: async ({ func, args }) => {
                if (func.name === "playersInPage") return [{ frameId: 0, result: players }];
                if (func.name === "readTabInPage") return [{ frameId: 0, result: info }];
                const name = /\/([\w-]+)\.mp4/.exec(args[0])[1];
                const bytes = files[name] ? mp4(...files[name]).flatMap((b) => [...b]) : [0x1a, 0x45, 0xdf, 0xa3];
                return [{ frameId: 0, result: asText(bytes) }];
            },
        },
    });
    const fetched = (id, name, at, size) =>
        request(run, { id, at, size, type: "video/mp4", url: `https://cdn.invalid/${name}.mp4?bytestart=0&byteend=${size - 1}` });
    const step = () => run(`prepareFallback("captured", { tabId: 1, url: "${url}" }, () => false)`);
    return { run, fetched, step };
}

const player = (extra) => ({ loaded: true, hasMedia: true, playing: true, area: 1000, src: null, duration: null, ...extra });

test("a sound smaller than a feed's other videos is still found", async () => {
    // The picture of the post, sixteen larger files of other posts, then the post's sound.
    const files = { "post-v": ["vide", 30], "post-a": ["soun", 30] };
    for (let i = 0; i < 16; i++) files[`other-${i}`] = ["vide", 60];
    const { fetched, step } = tabWithFiles(files, [player({ duration: 30 })]);
    fetched("v", "post-v", 50, 90000);
    for (let i = 0; i < 16; i++) fetched(`o${i}`, `other-${i}`, i, 50000);
    fetched("a", "post-a", 51, 100);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/post-v.mp4", "https://cdn.invalid/post-a.mp4"]);
    expect(job.checked).toStartWith("checked 18 of 18 files, the player's 30.0 s: video 30.0 s, video 60.0 s");
});

test("of two players that show as much, the playing one is the main one", async () => {
    // A reel left paused beside the shown one, as large, and first on the page.
    const { fetched, step } = tabWithFiles({ "next-v": ["vide", 40], "shown-v": ["vide", 25.72] }, [
        player({ playing: false, duration: 40 }),
        player({ duration: 25.72 }),
    ]);
    fetched("1", "next-v", 1, 9000);
    fetched("2", "shown-v", 2, 4000);
    expect((await step()).url).toBe("https://cdn.invalid/shown-v.mp4");
});

test("the player's video is told from others it fetched by its length, and so is its sound", async () => {
    // As Facebook's player did: the next video, fetched the most, and a sound of a third video
    // started nearest in time to the post's own picture.
    const files = { "next-v": ["vide", 40], "next-a": ["soun", 40], "post-v": ["vide", 25.72], "post-a": ["soun", 25.6], "other-a": ["soun", 17.7] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 25.72 }), player({ area: 10, duration: 40 })]);
    fetched("1", "next-v", 1, 9000);
    fetched("2", "next-a", 2, 3000);
    fetched("3", "post-a", 50, 2000);
    fetched("4", "post-v", 100, 4000);
    fetched("5", "other-a", 101, 2500);
    const job = await step();
    expect(job.url).toBe("https://cdn.invalid/post-v.mp4");
    expect(job.audioUrl).toBe("https://cdn.invalid/post-a.mp4");
});

test("the sound the player fetched more of than the picture still goes with it", async () => {
    const { fetched, step } = tabWithFiles({ v: ["vide", 10], a: ["soun", 10] }, [player({ duration: 10 })]);
    fetched("1", "v", 1, 1000);
    fetched("2", "a", 2, 5000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
});

test("before the main player has any media, what the tab fetched is another player's", async () => {
    const waiting = { loaded: false, hasMedia: false, area: 1000, src: null, duration: null };
    const { fetched, step } = tabWithFiles({ "next-v": ["vide", 40] }, [waiting, player({ area: 10, duration: 40 })]);
    fetched("1", "next-v", 1, 9000);
    expect((await step()).skipped).toBe("the tab's main player requested no media yet");
});

test("a player that has its source but no media yet may still be fetching its own playlist", async () => {
    const starting = { loaded: true, hasMedia: false, area: 1000, src: null, duration: null };
    const { run, step } = tabWithFiles({}, [starting]);
    request(run, { id: "1", url: "https://cdn.invalid/main.m3u8", at: 1 });
    expect((await step()).url).toBe("https://cdn.invalid/main.m3u8");
});

test("a file of the player's length goes before a larger one whose length is unknown", async () => {
    const files = { preview: null, "post-v": ["vide", 600], "post-a": ["soun", 600] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 600 })]);
    fetched("1", "preview", 1, 90000);
    fetched("2", "post-v", 2, 40000);
    fetched("3", "post-a", 3, 10000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/post-v.mp4", "https://cdn.invalid/post-a.mp4"]);
});

test("a sound player takes the sound, not a larger picture", async () => {
    const { fetched, step } = tabWithFiles({ intro: null, episode: ["soun", 0] }, [player({ audio: true, duration: 1800 })]);
    fetched("1", "intro", 1, 90000);
    fetched("2", "episode", 2, 40000);
    expect((await step()).url).toBe("https://cdn.invalid/episode.mp4");
});

test("with no lengths known, the largest file's other half is the one fetched nearest in time", async () => {
    const files = { other: ["vide", 0], a: ["soun", 0], v: ["vide", 0] };
    const { fetched, step } = tabWithFiles(files, [player()]);
    fetched("1", "other", 1, 3000);
    fetched("2", "a", 100, 9000);
    fetched("3", "v", 101, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
});

test("a sound that ends before its picture still goes with it, and the closest in length wins", async () => {
    // As on Facebook: a 34.7 s picture with its 33.4 s sound, and another video's sound fetched
    // nearer in time.
    const files = { v: ["vide", 34.7], a: ["soun", 33.4], other: ["soun", 19.6] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 34.7 })]);
    fetched("1", "a", 1, 2000);
    fetched("2", "v", 100, 9000);
    fetched("3", "other", 101, 2000);
    expect((await step()).audioUrl).toBe("https://cdn.invalid/a.mp4");
});

test("a silent video gets no other video's sound", async () => {
    const { fetched, step } = tabWithFiles({ v: ["vide", 25.72], other: ["soun", 17.7] }, [player({ duration: 25.72 })]);
    fetched("1", "v", 100, 9000);
    fetched("2", "other", 101, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", undefined]);
});

test("of a long video's sounds, the one closest to its picture's length goes with it", async () => {
    const files = { v: ["vide", 600], close: ["soun", 617], exact: ["soun", 600] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 600 })]);
    fetched("1", "exact", 1, 2000);
    fetched("2", "v", 100, 9000);
    fetched("3", "close", 101, 2000);
    expect((await step()).audioUrl).toBe("https://cdn.invalid/exact.mp4");
});

test("the main player's frame decides which capture is the video", () => {
    const run = load();
    request(run, { id: "ad", url: "https://ads.invalid/ad.m3u8", at: 1, frameId: 7 });
    expect(run("bestCapture(1, null)").url).toBe("https://ads.invalid/ad.m3u8");
    expect(run("bestCapture(1, { frameId: 0, src: null })")).toBeNull();
    request(run, { id: "main", url: "https://cdn.invalid/main.mp4", at: 2, frameId: 3, type: "video/mp4" });
    expect(run("bestCapture(1, { frameId: 3, src: null })").url).toBe("https://cdn.invalid/main.mp4");
    expect(run("bestCapture(1, null)")).toBeNull();
});

test("a playlist is never replaced with the one video the tab plays", async () => {
    const url = "https://site.invalid/list";
    const info = { href: url, title: "List", userAgent: "UA", languages: ["pl"], media: [], html: null };
    const run = load({
        tabs: { get: async () => ({ id: 1, url }) },
        scripting: { executeScript: async ({ target }) => (target.allFrames ? [] : [{ frameId: 0, result: info }]) },
    });
    request(run, { id: "a", url: "https://cdn.invalid/a.m3u8", at: 1 });
    const step = (playlist) => run(`prepareFallback("captured", { tabId: 1, url: "${url}", playlist: ${playlist} }, () => false)`);
    expect((await step(false)).url).toBe("https://cdn.invalid/a.m3u8");
    expect((await step(true)).skipped).toBe("a playlist");
});

test("the connector's log says why a fallback step was skipped", async () => {
    const { run } = loadBackground({ ...failed, status: "downloading", fallbackSteps: ["page", "captured"] });
    run("var sent = []; port = { postMessage: (msg) => void sent.push(msg) };");
    await run('runFallbacks(state.downloads[0], { error: "HTTP Error 403", accessError: false })');
    expect(run("sent").map((msg) => msg.message)).toEqual([
        "Download 1, page step skipped: the tab is closed",
        "Download 1, captured step skipped: the tab doesn't show this page",
    ]);
});

test("hidden tabs are all tracked, and those left from before a restart are closed", async () => {
    const session = sessionStorage({ hiddenOpen: [5] });
    const closed = [];
    const run = load({ storage: { session }, tabs: { remove: async (id) => void closed.push(id) } });
    await Promise.all([run("trackHidden((open) => [...open, 8])"), run("trackHidden((open) => [...open, 9])")]);
    expect(closed).toEqual([5]);
    expect(session.data.hiddenOpen).toEqual([8, 9]);
});

// background.js with one failed download, as the popup and the connector see it.
function loadBackground(download, api = {}) {
    const settings = { cookieMode: "auto", ...api.settings };
    const run = load(
        {
            storage: { local: { get: async () => ({ ...settings }) }, session: sessionStorage() },
            tabs: { get: async () => { throw new Error("no such tab"); } },
            cookies: api.cookies ?? {},
            runtime: { connectNative: () => stub() },
        },
        ["fallbacks.js", "background.js"]
    );
    run(`state.downloads = [${JSON.stringify(download)}]; var started = [];`);
    return { run, settings };
}

const failed = {
    id: "1", url: "https://site.invalid/v", preset: "best", status: "error", tabId: 1, incognito: true, fallbackSteps: [],
};

test("a retry after its private tab closed stays private", async () => {
    const { run } = loadBackground(failed);
    await run('handleRuntimeMessage({ type: "retry", id: "1" })');
    const retried = run("state.downloads").find((d) => d.id !== "1");
    expect(retried.incognito).toBe(true);
});

test("cookies are not used once the download is dismissed or the setting is off", async () => {
    for (const change of ["dismiss", "never", "none"]) {
        let finishExport;
        const cookies = { getAll: () => new Promise((resolve) => { finishExport = resolve; }) };
        const { run, settings } = loadBackground(failed, { cookies });
        run("startDownload = async (...args) => void started.push(args)");
        run("failDownload(state.downloads[0], { error: 'HTTP Error 403', accessError: true })");
        while (!finishExport) await Bun.sleep(1);
        if (change === "dismiss") await run('handleRuntimeMessage({ type: "dismiss", id: "1" })');
        if (change === "never") settings.cookieMode = "never";
        finishExport([{ name: "session", value: "x", domain: "site.invalid" }]);
        await Bun.sleep(20);
        expect(run("started").length).toBe(change === "none" ? 1 : 0);
    }
});

test("a full disk during a fallback is reported as itself and doesn't lead to cookies", () => {
    const { run } = loadBackground({ ...failed, status: "downloading", firstFailure: { error: "HTTP Error 403", accessError: true } });
    run('handleNativeMessage({ type: "download_error", id: "1", error: "No space left on device", localError: true })');
    const [d] = run("state.downloads");
    expect(d.error).toBe("No space left on device");
    expect(d.accessError).toBe(false);
});
