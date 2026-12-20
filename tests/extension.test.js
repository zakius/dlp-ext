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
        browser: stub(api), console, URL, TextEncoder, TextDecoder, atob, setTimeout, clearTimeout, setInterval, clearInterval,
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
// Its fragments' media is media (a name, or a list of them, one a fragment), so it differs from
// other files' as real ones do; their timing and sizes (moof) are the same as other files', as
// files encoded alike can be.
const mp4 = (handler, seconds, media = "") => [
    box("ftyp", "isom"),
    box("moov", mvhd(1000, 0), mehd(seconds * 1000), track(handler)),
    ...[media].flat().flatMap((m) => [box("moof", "timing and sizes"), box("mdat", `media of ${m}`)]),
];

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
                if (func.name === "appendedInPage") return [{ frameId: 0, result: players[args[0]].appended ?? null }];
                const name = /\/([\w-]+)\.mp4/.exec(args[0])[1];
                const bytes = files[name] ? mp4(files[name][0], files[name][1], files[name][2] ?? name).flatMap((b) => [...b]) : [0x1a, 0x45, 0xdf, 0xa3];
                return [{ frameId: 0, result: asText(bytes) }];
            },
        },
    });
    const fetched = (id, name, at, size, query = "", host = "cdn.invalid") =>
        request(run, { id, at, size, type: "video/mp4", url: `https://${host}/${name}.mp4?${query}bytestart=0&byteend=${size - 1}` });
    const step = () => run(`prepareFallback("captured", { tabId: 1, url: "${url}" }, () => false)`);
    // What hook.js would note of the file named name, appended to a player's buffer.
    const appendedPrints = (name) =>
        run(`fragmentPrints(new Uint8Array(${JSON.stringify(mp4(files[name][0], files[name][1], files[name][2] ?? name).flatMap((b) => [...b]))}))`);
    return { run, fetched, step, appendedPrints };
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
    expect(job.checked).toStartWith("by link and length; checked 18 of 18 files, the player's 30.0 s: video 30.0 s, video 60.0 s");
});

test("what the page's hook saw appended picks the files, whatever their lengths", async () => {
    // A sound far shorter than its picture, and a decoy as long as the picture fetched beside it.
    const files = { v: ["vide", 30], a: ["soun", 12], decoy: ["soun", 30] };
    const players = [player({ duration: 30 })];
    const { fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [
        { type: "video", streams: [[...appendedPrints("v")]] },
        { type: "audio", streams: [[...appendedPrints("a")]] },
    ];
    fetched("1", "a", 1, 2000);
    fetched("2", "v", 100, 9000);
    fetched("3", "decoy", 101, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
    expect(job.checked).toStartWith("as the player appended them;");
});

// Loads hook.js into a page of fake media objects: {page, look, MediaSource}.
function hookedPage() {
    class SourceBuffer {
        appendBuffer(data) {
            if (this.rejects) throw new Error("InvalidStateError");
        }
        abort() {}
    }
    class MediaSource {
        sourceBuffers = [];
        addSourceBuffer() {
            const buffer = new SourceBuffer();
            this.sourceBuffers.push(buffer);
            return buffer;
        }
    }
    let n = 0;
    const page = vm.createContext({ MediaSource, SourceBuffer, URL: { createObjectURL: () => `blob:page/${++n}` } });
    vm.runInContext("globalThis.globalThis = globalThis;", page);
    vm.runInContext(readFileSync(`${import.meta.dir}/../extension/hook.js`, "utf8"), page);
    const look = vm.runInContext('globalThis[Symbol.for("dlp-ext.appended")]', page);
    const attach = () => {
        const source = new MediaSource();
        return { source, el: { currentSrc: vm.runInContext("URL", page).createObjectURL(source), srcObject: null } };
    };
    return { look, attach, page };
}

test("hook.js fingerprints what a player appends as fallbacks.js fingerprints the file", () => {
    const run = load();
    const bytes = (name) => new Uint8Array(mp4("vide", 3, name).flatMap((b) => [...b]));
    const printsOf = (file) => [...run(`fragmentPrints(new Uint8Array(${JSON.stringify([...file])}))`)];
    const file = bytes("this video");
    expect(printsOf(file).length).toBe(1);
    // Files whose timing and sizes match but whose media differs don't share a print.
    expect(printsOf(bytes("another video"))).not.toEqual(printsOf(file));

    const { look, attach } = hookedPage();
    const { source, el } = attach();
    const buffer = source.addSourceBuffer('video/mp4; codecs="avc1"');
    // Cut anywhere, as a player appends what it fetches in chunks: in the moof's header, then in
    // the media.
    for (const [from, to] of [[0, 60], [60, file.length - 30], [file.length - 30, file.length - 3], [file.length - 3, file.length]]) {
        buffer.appendBuffer(file.subarray(from, to));
    }
    expect(look(el)).toEqual([{ type: "video", streams: [printsOf(file)] }]);

    // A rejected append isn't noted, a removed buffer isn't listed, and a buffer that starts
    // another file starts another stream.
    const second = source.addSourceBuffer('audio/mp4; codecs="mp4a"');
    second.rejects = true;
    expect(() => second.appendBuffer(bytes("rejected"))).toThrow("InvalidStateError"); // as the page would see it
    expect(look(el)[1]).toEqual({ type: "audio", streams: [[]] });
    source.sourceBuffers.pop();
    buffer.appendBuffer(bytes("next video"));
    expect(look(el)).toEqual([{ type: "video", streams: [printsOf(file), printsOf(bytes("next video"))] }]);

    // Only the first 8 distinct fragments count, on both sides.
    const repeats = new Uint8Array(mp4("vide", 3, [...Array(8).fill("same"), "other"]).flatMap((b) => [...b]));
    expect(printsOf(repeats).length).toBe(2);
    const third = attach();
    third.source.addSourceBuffer("video/mp4").appendBuffer(repeats);
    expect(look(third.el)[0].streams).toEqual([printsOf(repeats)]);
});

test("hook.js leaves what the page can see as it was, and reads any kind of view", () => {
    const { look, attach, page } = hookedPage();
    const { source, el } = attach();
    const file = new Uint8Array(mp4("vide", 3, "x").flatMap((b) => [...b]));
    vm.runInContext('/(kept)/.exec("kept")', page);
    // A DataView made in another frame (here, outside the page's context).
    source.addSourceBuffer("video/mp4").appendBuffer(new DataView(file.buffer));
    expect(vm.runInContext("RegExp.$1", page)).toBe("kept");
    expect(look(el)[0].streams[0].length).toBe(1);
    const wrapped = vm.runInContext("SourceBuffer.prototype.appendBuffer", page);
    expect([wrapped.name, wrapped.length]).toEqual(["appendBuffer", 1]);
});

test("a buffer the hook saw nothing appended to yet still lets the other one pick its file", async () => {
    // The picture's buffer was fed; the sound's not yet, so the sound is found by length.
    const files = { v: ["vide", 30], a: ["soun", 29.6], decoy: ["soun", 12] };
    const players = [player({ duration: 30 })];
    const { fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [{ type: "video", streams: [[...appendedPrints("v")]] }, { type: "audio", streams: [[]] }];
    fetched("1", "a", 1, 2000);
    fetched("2", "v", 100, 9000);
    fetched("3", "decoy", 101, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
    expect(job.checked).toStartWith("partly as the player appended them;");
});

test("what the page answers about its player must look right, or it isn't used", () => {
    const run = load();
    const valid = (value) => run(`validAppended(${JSON.stringify(value)})`);
    expect(valid([{ type: "video", streams: [["1a2b"]] }])).not.toBeNull();
    expect(valid([{ type: "video", streams: [["<script>"]] }])).toBeNull();
    expect(valid([{ type: "picture", streams: [] }])).toBeNull();
    expect(valid({ length: 1 })).toBeNull();
    expect(run('validAppended([{ type: "video", streams: [["1a2b"], , ] }])')).toBeNull(); // a hole
});

test("files a player was seen playing win over a playlist in its frame", async () => {
    const files = { v: ["vide", 30], a: ["soun", 30] };
    const players = [player({ duration: 30 })];
    const { run, fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [
        { type: "video", streams: [[...appendedPrints("v")]] },
        { type: "audio", streams: [[...appendedPrints("a")]] },
    ];
    request(run, { id: "ad", url: "https://ads.invalid/ad.m3u8", at: 1 });
    fetched("1", "v", 2, 9000);
    fetched("2", "a", 3, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
});

test("a buffer reused for the next video doesn't pair the last video's file", async () => {
    // The sound's buffer holds the last video's 90 s sound, then a start the hook saw nothing
    // checked of: the sound is found by length.
    const files = { v: ["vide", 30], old: ["soun", 90], a: ["soun", 30] };
    const players = [player({ duration: 30 })];
    const { fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [
        { type: "video", streams: [[...appendedPrints("v")]] },
        { type: "audio", streams: [[...appendedPrints("old")], ["5eed"]] },
    ];
    fetched("1", "old", 1, 50000);
    fetched("2", "v", 100, 9000);
    fetched("3", "a", 101, 2000);
    const job = await step();
    expect([job.url, job.audioUrl]).toEqual(["https://cdn.invalid/v.mp4", "https://cdn.invalid/a.mp4"]);
});

test("videos that open alike are told apart by the fragments after", async () => {
    const files = { red: ["vide", 3, ["black", "red"]], blue: ["vide", 3, ["black", "blue"]] };
    const players = [player({ duration: 3 })];
    const { fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [{ type: "video", streams: [[...appendedPrints("blue")]] }];
    fetched("1", "red", 1, 90000);
    fetched("2", "blue", 2, 2000);
    expect((await step()).url).toBe("https://cdn.invalid/blue.mp4");
});

test("a video player's sound alone doesn't beat a playlist", async () => {
    const files = { a: ["soun", 30] };
    const players = [player({ duration: 30 })];
    const { run, fetched, step, appendedPrints } = tabWithFiles(files, players);
    players[0].appended = [{ type: "audio", streams: [[...appendedPrints("a")]] }];
    request(run, { id: "m", url: "https://cdn.invalid/main.m3u8", at: 1 });
    fetched("1", "a", 2, 2000);
    expect((await step()).url).toBe("https://cdn.invalid/main.m3u8");
});

test("a playlist beside whole files doesn't make them segments", () => {
    const run = load();
    const list = [
        { kind: "manifest", url: "https://cdn.invalid/x/ad.mpd", size: 1 },
        { kind: "file", url: "https://cdn.invalid/x/v.mp4", size: 9 },
        { kind: "file", url: "https://cdn.invalid/x/a.mp4", size: 5 },
    ];
    expect(run(`wholeFiles(${JSON.stringify(list)}).map((c) => c.url)`)).toEqual(["https://cdn.invalid/x/v.mp4", "https://cdn.invalid/x/a.mp4"]);
});

test("a picture whose length contradicts the player's isn't taken", async () => {
    const files = { a: ["soun", 30], long: ["vide", 33], unknown: ["vide", 0] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 30 })]);
    fetched("1", "a", 1, 90000);
    fetched("2", "long", 2, 9000);
    fetched("3", "unknown", 3, 5000);
    expect((await step()).url).toBe("https://cdn.invalid/unknown.mp4");
});

test("past another video's sound, the picture still gets its own", async () => {
    const link = (id, tag) => `efg=${Buffer.from(`{"vencode_tag":"${tag}","xpv_asset_id":${id}}`).toString("base64url")}&`;
    const cdn = "video.xx.fbcdn.net";
    const files = { x: ["soun", 30], v: ["vide", 30], a: ["soun", 29.5] };
    const { fetched, step } = tabWithFiles(files, [player({ duration: 30 })]);
    fetched("1", "x", 1, 90000, link(2, "dash_audio"), cdn);
    fetched("2", "v", 2, 9000, link(1, "dash_vp9_540p"), cdn);
    fetched("3", "a", 3, 2000, link(1, "dash_audio"), cdn);
    const job = await step();
    expect([job.url.split("?")[0], job.audioUrl.split("?")[0]]).toEqual([`https://${cdn}/v.mp4`, `https://${cdn}/a.mp4`]);
});

test("a close sound doesn't stop the search for a closer one", async () => {
    const files = { v: ["vide", 30], close: ["soun", 29.1], exact: ["soun", 30] };
    for (let i = 0; i < 14; i++) files[`other-${i}`] = ["vide", 60];
    const { fetched, step } = tabWithFiles(files, [player({ duration: 30 })]);
    fetched("v", "v", 50, 90000);
    fetched("c", "close", 49, 60000);
    for (let i = 0; i < 14; i++) fetched(`o${i}`, `other-${i}`, i, 50000);
    fetched("e", "exact", 51, 100);
    expect((await step()).audioUrl).toBe("https://cdn.invalid/exact.mp4");
});

test("a sound may end early, but not run long", () => {
    const run = load();
    expect([run("soundFits(33.4, 34.7)"), run("soundFits(600.4, 600)"), run("soundFits(650, 600)"), run("soundFits(17.7, 25.72)")]).toEqual([
        true,
        true,
        false,
        false,
    ]);
});

test("Facebook's links name the video, so its picture goes with its own sound or none", async () => {
    // The ids are too large for a JS number, and one apart.
    const link = (id, tag) => `efg=${Buffer.from(`{"vencode_tag":"${tag}","video_id":1,"xpv_asset_id":${id},"duration_s":30}`).toString("base64url")}&`;
    const pic = link("10155529876156509", "dash_vp9-basic-gen2_540p");
    const own = link("10155529876156509", "dash_v3_426_crf_23_main_3.0_frag_2_audio");
    const other = link("10155529876156510", "dash_v3_426_crf_23_main_3.0_frag_2_audio");
    const files = { v: ["vide", 30], a: ["soun", 25], b: ["soun", 30] };
    const cdn = "video.xx.fbcdn.net";
    const first = tabWithFiles(files, [player({ duration: 30 })]);
    first.fetched("1", "v", 100, 9000, pic, cdn);
    first.fetched("2", "a", 1, 2000, own, cdn);
    first.fetched("3", "b", 101, 2000, other, cdn);
    expect((await first.step()).audioUrl).toBe(`https://${cdn}/a.mp4?${own.slice(0, -1)}`);
    // Without its own sound, a silent video gets none, even one of its length.
    const second = tabWithFiles(files, [player({ duration: 30 })]);
    second.fetched("1", "v", 100, 9000, pic, cdn);
    second.fetched("3", "b", 101, 2000, other, cdn);
    expect((await second.step()).audioUrl).toBeUndefined();
    // Elsewhere the parameter means nothing.
    const third = tabWithFiles(files, [player({ duration: 30 })]);
    third.fetched("1", "v", 100, 9000, pic);
    third.fetched("3", "b", 101, 2000, other);
    expect((await third.step()).audioUrl).toBe(`https://cdn.invalid/b.mp4?${other.slice(0, -1)}`);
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
