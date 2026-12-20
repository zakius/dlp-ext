// Runs in every page's own world before its scripts (see manifest.json). For each player that a
// script feeds through Media Source Extensions it fingerprints the first media fragments appended
// to each of the player's buffers. The captured step (fallbacks.js) compares them with the files
// the tab fetched, to learn exactly which files the player plays. It reads nothing else, sends
// nothing anywhere, and leaves what the page appends untouched.
(() => {
    const KEY = Symbol.for("dlp-ext.appended");
    if (typeof MediaSource === "undefined" || typeof SourceBuffer === "undefined" || KEY in globalThis) return;
    const MAX_STREAMS = 4; // per buffer, newest kept: a player starts a stream for each file it begins
    const MAX_PRINTS = 8; // distinct ones per stream: a player that starts at the beginning appends the file's first fragment first
    const MOOF_BYTES = 1024;
    const MEDIA_BYTES = 4096;
    const MAX_SOURCES = 500;

    // What runs when the page calls a wrapped function uses only these, taken before the page's
    // scripts run: the page may replace globals and prototype methods later, and must neither
    // break this nor see its replacements called. No regular expressions either: they change
    // RegExp.$1 and the like, which a page can read.
    const { apply, getPrototypeOf, getOwnPropertyDescriptor, defineProperty } = Reflect;
    const U8 = Uint8Array;
    const MS = MediaSource;
    const P = Proxy;
    const WR = WeakRef;
    const imul = Math.imul;
    const isView = ArrayBuffer.isView;
    const method = (proto, name) => proto[name];
    const getterOf = (proto, name) => getOwnPropertyDescriptor(proto, name).get;
    const typedArray = getPrototypeOf(U8.prototype);
    const typedView = [getterOf(typedArray, "buffer"), getterOf(typedArray, "byteOffset"), getterOf(typedArray, "byteLength")];
    const dataView = [getterOf(DataView.prototype, "buffer"), getterOf(DataView.prototype, "byteOffset"), getterOf(DataView.prototype, "byteLength")];
    const weakGet = method(WeakMap.prototype, "get");
    const weakSet = method(WeakMap.prototype, "set");
    const mapGet = method(Map.prototype, "get");
    const mapSet = method(Map.prototype, "set");
    const mapDelete = method(Map.prototype, "delete");
    const mapKeys = method(Map.prototype, "keys");
    const mapSize = getterOf(Map.prototype, "size");
    const next = method(getPrototypeOf(new Map().keys()), "next");
    const deref = method(WR.prototype, "deref");
    const charCodeAt = method(String.prototype, "charCodeAt");
    const toString = method(Number.prototype, "toString");

    const viewBytes = (getters, data) =>
        new U8(apply(getters[0], data, []), apply(getters[1], data, []), apply(getters[2], data, []));
    // A typed array or a DataView, from this frame or another, or an ArrayBuffer.
    const bytesOf = (data) => {
        if (!isView(data)) return new U8(data);
        try {
            return viewBytes(typedView, data);
        } catch {
            return viewBytes(dataView, data);
        }
    };

    // A fragment's fingerprint: FNV-1a of the first MOOF_BYTES of its moof box, then of the first
    // MEDIA_BYTES of the payload of the mdat box right after it, if one follows. The moof alone is
    // only timing and sizes, which two files encoded alike can share. Keep this the same as
    // fragmentPrints in fallbacks.js, which fingerprints the files: a test checks.
    const fnv = (hash, bytes, start, end) => {
        for (let i = start; i < end; i++) hash = imul(hash ^ bytes[i], 0x01000193) >>> 0;
        return hash;
    };
    const boxChar = (c) => c === 32 || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    const typeIs = (h, type) => h[4] === type[0] && h[5] === type[1] && h[6] === type[2] && h[7] === type[3];
    const MOOF = [0x6d, 0x6f, 0x6f, 0x66];
    const MOOV = [0x6d, 0x6f, 0x6f, 0x76];
    const MDAT = [0x6d, 0x64, 0x61, 0x74];

    // Reads one buffer's appends as one stream of boxes, across appends cut anywhere. Only box
    // headers and the fingerprinted bytes are read; the rest is stepped over.
    function restart(p) {
        p.header = new U8(16);
        p.headerLength = 0;
        p.skip = 0;
        p.hashLeft = 0;
        p.hash = 0;
        p.then = null;
        p.afterMoof = false;
    }
    function newParser() {
        const p = { streams: [[]] };
        restart(p);
        return p;
    }
    function feed(p, bytes) {
        const finish = () => {
            const stream = p.streams[p.streams.length - 1];
            const print = apply(toString, p.hash, [16]);
            for (let i = 0; i < stream.length; i++) if (stream[i] === print) return;
            if (stream.length < MAX_PRINTS) stream[stream.length] = print;
        };
        for (let at = 0; at < bytes.length; ) {
            if (p.skip > 0) {
                const step = p.skip < bytes.length - at ? p.skip : bytes.length - at;
                p.skip -= step;
                at += step;
                continue;
            }
            if (p.hashLeft > 0) {
                const end = at + p.hashLeft < bytes.length ? at + p.hashLeft : bytes.length;
                p.hash = fnv(p.hash, bytes, at, end);
                p.hashLeft -= end - at;
                at = end;
                if (p.hashLeft === 0) p.then();
                continue;
            }
            const h = p.header;
            h[p.headerLength++] = bytes[at++];
            if (p.headerLength < 8) continue;
            let size = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
            if (size === 1 && p.headerLength < 16) continue;
            if (size === 1) {
                size = (((h[8] << 24) | (h[9] << 16) | (h[10] << 8) | h[11]) >>> 0) * 2 ** 32 + (((h[12] << 24) | (h[13] << 16) | (h[14] << 8) | h[15]) >>> 0);
            }
            const headerLength = p.headerLength;
            p.headerLength = 0;
            if (!boxChar(h[4]) || !boxChar(h[5]) || !boxChar(h[6]) || !boxChar(h[7]) || (size !== 0 && size < headerLength)) {
                restart(p); // lost: the next append starts afresh
                return;
            }
            const body = size === 0 ? Infinity : size - headerLength;
            if (p.afterMoof) {
                p.afterMoof = false;
                if (typeIs(h, MDAT)) {
                    const taken = body < MEDIA_BYTES ? body : MEDIA_BYTES;
                    p.hashLeft = taken;
                    p.then = () => {
                        finish();
                        p.skip = body - taken;
                    };
                    if (taken === 0) p.then();
                    continue;
                }
                finish();
            }
            if (typeIs(h, MOOV) && p.streams[p.streams.length - 1].length > 0) {
                // A new start: the player begins a file (another video, or another quality).
                const kept = [];
                const from = p.streams.length >= MAX_STREAMS ? p.streams.length - MAX_STREAMS + 1 : 0;
                for (let i = from; i < p.streams.length; i++) kept[kept.length] = p.streams[i];
                kept[kept.length] = [];
                p.streams = kept;
            }
            if (typeIs(h, MOOF) && p.streams[p.streams.length - 1].length < MAX_PRINTS) {
                const room = MOOF_BYTES - headerLength;
                const taken = body < room ? body : room;
                p.hash = fnv(0x811c9dc5, h, 0, headerLength);
                p.hashLeft = taken;
                p.then = () => {
                    p.afterMoof = true;
                    p.skip = body - taken;
                };
                if (taken === 0) p.then();
                continue;
            }
            p.skip = body;
        }
    }

    // "video" or "audio" from a SourceBuffer's MIME type, else null.
    function mediaType(mime) {
        if (typeof mime !== "string") return null;
        let at = 0;
        while (at < mime.length && apply(charCodeAt, mime, [at]) <= 32) at++;
        const lower = (i) => apply(charCodeAt, mime, [at + i]) | 0x20;
        const starts = (word) => {
            for (let i = 0; i < word.length; i++) if (lower(i) !== word[i]) return false;
            return apply(charCodeAt, mime, [at + word.length]) === 0x2f; // "/"
        };
        if (starts([0x76, 0x69, 0x64, 0x65, 0x6f])) return "video";
        if (starts([0x61, 0x75, 0x64, 0x69, 0x6f])) return "audio";
        return null;
    }

    const parsers = new WeakMap(); // SourceBuffer -> {type, parser}
    const sources = new Map(); // blob: URL -> WeakRef to the MediaSource, for players given one as src

    // Proxies keep the wrapped functions' names and lengths.
    const wrap = (proto, name, after) => {
        proto[name] = new P(proto[name], {
            apply(target, self, args) {
                const result = apply(target, self, args); // what fails natively isn't noted
                try {
                    after(self, args, result);
                } catch {
                    // Never break the page.
                }
                return result;
            },
        });
    };
    wrap(MS.prototype, "addSourceBuffer", (source, args, buffer) => {
        apply(weakSet, parsers, [buffer, { type: mediaType(args[0]), parser: newParser() }]);
    });
    wrap(SourceBuffer.prototype, "appendBuffer", (buffer, args) => {
        const entry = apply(weakGet, parsers, [buffer]);
        if (entry) feed(entry.parser, bytesOf(args[0]));
    });
    // What a player appends after abort() starts at a box.
    wrap(SourceBuffer.prototype, "abort", (buffer) => {
        const entry = apply(weakGet, parsers, [buffer]);
        if (entry) restart(entry.parser);
    });
    wrap(URL, "createObjectURL", (url, args, blobUrl) => {
        if (!(args[0] instanceof MS)) return;
        apply(mapSet, sources, [blobUrl, new WR(args[0])]);
        if (apply(mapSize, sources, []) <= MAX_SOURCES) return;
        const dead = [];
        for (let it = apply(mapKeys, sources, []), key = apply(next, it, []); !key.done; key = apply(next, it, [])) {
            if (!apply(deref, apply(mapGet, sources, [key.value]), [])) dead[dead.length] = key.value;
        }
        for (let i = 0; i < dead.length; i++) apply(mapDelete, sources, [dead[i]]);
        while (apply(mapSize, sources, []) > MAX_SOURCES) {
            apply(mapDelete, sources, [apply(next, apply(mapKeys, sources, []), []).value]);
        }
    });

    // For el: {type, streams} for each buffer its MediaSource has now, or null when no MediaSource
    // feeds it. streams lists the fingerprints from each start of a file, oldest first.
    const look = (el) => {
        const ref = apply(mapGet, sources, [el.currentSrc || el.src]);
        const source = el.srcObject instanceof MS ? el.srcObject : ref && apply(deref, ref, []);
        if (!source) return null;
        const buffers = [];
        for (let i = 0; i < source.sourceBuffers.length; i++) {
            const entry = apply(weakGet, parsers, [source.sourceBuffers[i]]);
            const streams = [];
            if (entry) for (let s = 0; s < entry.parser.streams.length; s++) streams[s] = entry.parser.streams[s].slice();
            buffers[i] = { type: entry ? entry.type : null, streams };
        }
        return buffers;
    };
    defineProperty(globalThis, KEY, { value: look });
})();
