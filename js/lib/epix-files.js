/*! Playback adapted from DeFlix EpixPlayer.
MIT License

Copyright (c) 2025 EpixNet Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory(global.EpixFiles = {}));
})(this, (function (exports) { 'use strict';

  // Legacy Lockr files have one path per 1 MiB object. Named public files
  // have one path with a finer-grained EDX chunk map.
  const MiB$2 = 1024 * 1024;
  const validMap = /^[hpdq.]{1,300}$/;

  function playbackOffset(player, size) {
    const fraction = player.currentTime / player.duration;
    return Number.isFinite(fraction) ? Math.max(0, Math.min(size - 1, Math.floor(size * fraction))) : 0;
  }

  function localObjects(entries, size) {
    const files = new Map(entries?.filter(e => e?.is_dir === false).map(e => [e.name, e.size]));
    return Array.from({length: Math.ceil(size / MiB$2)}, (_, i) =>
      files.get(i + ".bin") === Math.min(MiB$2, size - i * MiB$2) ? "h" : ".");
  }

  function reportedMap(stats) {
    const map = stats?.chunks?.map;
    return typeof map === "string" && validMap.test(map) ? map : "";
  }

  class MediaTransfer {
    delivered = 0;
    reads = 0;

    constructor({size, path, objects, objectOverhead = 0, request, signal}) {
      this.size = size;
      this.path = path;
      this.objects = objects;
      this.objectOverhead = objectOverhead;
      this.request = request;
      this.signal = signal;
      this.pending = new Map();
      this.held = objects || ["."];
      this.started = performance.now();
      this.changed = () => {};
    }

    // The reader serializes actual object reads. Track pending ranges as soon
    // as they arrive, including a range that straddles an object boundary.
    queue(start, end) {
      if (!this.objects) return;
      for (let i = Math.floor(start / MiB$2); i * MiB$2 < end; i++) {
        this.pending.set(i, (this.pending.get(i) || 0) + 1);
      }
      this.changed();
    }

    begin(index, offset) {
      this.loading = index;
      this.requested = offset;
      this.changed();
    }

    verified(index) {
      this.held[index] = "h";
      this.loading = undefined;
      this.changed();
    }

    served(start, end) {
      this.delivered += end - start;
      this.reads++;
      if (!this.objects) this.loading = undefined;
      if (this.objects) {
        for (let i = Math.floor(start / MiB$2); i * MiB$2 < end; i++) {
          const left = this.pending.get(i) - 1;
          if (left > 0) this.pending.set(i, left);
          else this.pending.delete(i);
        }
      }
      this.changed();
    }

    get complete() {
      return this.held.every(value => value === "h");
    }

    target(offset) {
      if (!this.objects) {
        const cursor = this.loading === undefined ? offset : this.requested ?? offset;
        return {index: 0, path: this.path, offset: cursor};
      }
      const index = this.loading ?? Math.floor(offset / MiB$2);
      const length = Math.min(MiB$2, this.size - index * MiB$2);
      return {index, path: this.path + index + ".bin", offset: Math.max(0, Math.min(length - 1, offset - index * MiB$2))};
    }

    // Query only the active path. Stats are optional, untrusted diagnostics.
    // A response for a previous seek cannot replace the current object's data.
    async sample(offset) {
      if (this.signal.aborted || this.sampling) return;
      const target = this.target(offset());
      this.sampling = true;
      try {
        const result = await this.request("fileTransferStats", {inner_path: target.path, offset: target.offset});
        if (!this.signal.aborted && target.index === this.target(offset()).index) {
          this.sampledIndex = target.index;
          this.sampledOffset = target.offset;
          this.stats = result && typeof result === "object" ? result : null;
        }
      } catch {
        this.stats = null;
      } finally {
        this.sampling = false;
      }
    }

    snapshot(offset) {
      const index = this.target(offset).index;
      const stats = this.sampledIndex === index ? this.stats : null;
      const common = {stats, index, size: this.size, complete: this.complete, sampledOffset: this.sampledOffset};
      if (!this.objects) {
        const raw = reportedMap(stats);
        const fallback = this.loading === 0 ? "d" : ".";
        const map = this.complete ? "h".repeat(raw.length || 1) : raw || fallback;
        const have = this.complete ? this.size : Math.min(this.size, Math.max(0, Number(stats?.have) || 0));
        const total = stats?.chunks?.groups;
        const groups = raw && Number.isSafeInteger(total) && total >= map.length ? total : null;
        return {...common, map, have, groups, ahead: this.complete ? this.size - offset : stats?.have_ahead};
      }
      let have = 0;
      let ahead = 0;
      const map = this.held.map((state, i) => {
        if (state === "h") {
          const start = i * MiB$2;
          const end = Math.min(start + MiB$2, this.size);
          have += end - start;
          if (start <= offset + ahead && end > offset) ahead = end - offset;
          return state;
        }
        if (i === this.loading) return "d";
        return this.pending.has(i) ? "q" : ".";
      }).join("");
      // The node reports a peer's inventory for just the requested object.
      // A sealed object includes its own nonce and authentication tag.
      const chunkSize = Math.min(MiB$2, this.size - index * MiB$2) + this.objectOverhead;
      return {...common, map, have, ahead, groups: map.length, chunkSize};
    }
  }

  // Optional choices are independent of the main file. Drop bad rows rather
  // than giving an invalid extra track the ability to hide the original.
  function validLabel(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 40 &&
      value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
  }

  function language(value) {
    return typeof value === "string" && value.length <= 35 && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(value);
  }

  function quality$1(row, number) {
    if (row.label !== undefined) return row.label;
    if (Number.isSafeInteger(row.height) && row.height > 0 && row.height <= 32768) return row.height + "p";
    return "Version " + number;
  }

  function makeOption(row, number, watch, caption) {
    if (!row || typeof row !== "object" || (caption && !language(row.lang))) return;
    const label = watch && !caption ? quality$1(row, number) : row.label;
    if (validLabel(label)) return caption ? {label, lang: row.lang} : {label};
  }

  function choices(data, resolve, watch = false) {
    const seen = new Set();
    function group(list, caption, start = 0) {
      if (!Array.isArray(list) || list.length > start + 8) return [];
      const labels = new Set([caption ? "off" : "original"]);
      const result = [];
      for (let i = start; i < list.length; i++) {
        const row = list[i];
        const option = makeOption(row, i + 1, watch, caption);
        if (!option || labels.has(option.label.toLowerCase())) continue;
        const key = watch ? row.src : row.id;
        if (seen.has(key)) continue;
        try {
          const details = resolve(row, caption);
          result.push({...option, details});
          labels.add(option.label.toLowerCase());
          seen.add(key);
        } catch {
          // Invalid optional reference. No bytes are requested during validation.
        }
      }
      return result;
    }
    const captions = group(data?.captions, true);
    const sources = group(data?.sources, false, watch ? 1 : 0);
    if (captions.length || sources.length) return {captions, sources};
  }

  // This module also ships on its own so a source Xite can keep its native
  // signed or decrypted range reader. URLs come from that reader, never from
  // the publisher's catalog. No secondary stream opens until a user chooses it.
  const MiB$1 = 1024 * 1024;
  const timestamp = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;

  function milliseconds(time) {
    const parts = timestamp.exec(time);
    if (!parts) return NaN;
    return (((Number(parts[1] || 0) * 60 + Number(parts[2])) * 60 + Number(parts[3])) * 1000 + Number(parts[4]));
  }

  function isCue(block) {
    const lines = block.split("\n", 4);
    if (/^NOTE(?:[ \t]|$)/.test(lines[0])) return false;
    const index = lines[0].includes("-->") ? 0 : 1;
    if (!lines[index + 1]) return false;
    const [from, arrow, to] = lines[index].split(/[ \t]+/, 3);
    const end = milliseconds(to);
    return arrow === "-->" && Number.isSafeInteger(end) && end > milliseconds(from);
  }

  // Hand parsing and display to the browser's text-track implementation.
  // Accept only bounded UTF-8, with a real cue and no stylesheet blocks.
  function validateVtt(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MiB$1) return false;
    try {
      const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes).replaceAll(/\r\n?/g, "\n");
      if (text.includes("\0") || /^STYLE[ \t]*$/m.test(text)) return false;
      const [header, ...blocks] = text.split(/\n{2,}/);
      return /^WEBVTT(?:[ \t\n]|$)/.test(header) &&
        !header.includes("-->") && blocks.some(isCue);
    } catch {
      return false;
    }
  }

  // Never put a node's raw error, file path or peer address in the page.
  function diagnosis(error) {
    const reason = String(error?.message || error?.error || error || "").slice(0, 512);
    if (/permission|denied|forbidden|grant|unauthori[sz]ed/i.test(reason)) {
      return "Access was not granted. Allow the source Xite and try again.";
    }
    if (/digest|changed|hash|signature|integrity|signed|verification/i.test(reason)) {
      return "The signed file changed or could not be verified. Reopen the preview.";
    }
    if (error?.code === 2 || /range|chunk|peer|network|unavailable|timed? ?out|not arrived|incomplete|not fully/i.test(reason)) {
      return "A media range is unavailable. Check the peer coverage and retry, or choose a different quality.";
    }
    if ([3, 4].includes(error?.code) || error?.name === "NotSupportedError" || /codec|decode|format/i.test(reason)) {
      return "This browser cannot decode the media. Try another format or video quality.";
    }
    return "Could not play this file. Check the source and try again.";
  }

  function control$1(container, name, title, first, options) {
    const select = document.createElement("select");
    select.className = "ep-" + name;
    select.setAttribute("aria-label", title);
    select.title = title;
    for (const [i, label] of [first, ...options.map(option => option.label)].entries()) {
      const item = document.createElement("option");
      item.value = String(i);
      item.textContent = label;
      select.append(item);
    }
    const label = document.createElement("label");
    label.className = "ep-picker";
    label.append(title, select);
    container.append(label);
    return select;
  }

  function subtitles({player, container, captions, onStatus, signal}) {
    const select = control$1(container, "subtitles", "Subtitles", "Off", captions);
    let pending;
    const clear = () => pending?.abort();
    signal.addEventListener("abort", clear, {once: true});
    select.addEventListener("change", async () => {
      clear();
      const choice = captions[Number(select.value) - 1];
      if (!choice) return onStatus("");
      pending = new AbortController();
      const job = pending.signal;
      function failed() {
        if (job.aborted) return;
        clear();
        select.value = "0";
        onStatus("Subtitles unavailable. Choose a different track or try again.");
      }
      onStatus("Loading subtitles…");
      try {
        const bytes = await choice.read(job);
        if (job.aborted) return;
        if (!validateVtt(bytes)) return failed();
        const track = document.createElement("track");
        const url = URL.createObjectURL(new Blob([bytes], {type: "text/vtt"}));
        job.addEventListener("abort", () => {
          track.remove();
          URL.revokeObjectURL(url);
        }, {once: true});
        track.kind = "subtitles";
        track.label = choice.label;
        track.srclang = choice.lang;
        track.addEventListener("error", failed, {signal: job});
        track.addEventListener("load", () => {
          if (!track.track.cues?.length) failed();
          else onStatus("");
        }, {signal: job});
        track.src = url;
        player.append(track);
        track.track.mode = "showing";
        player.addEventListener("loadedmetadata", () => { track.track.mode = "showing"; }, {signal: job});
      } catch {
        failed();
      }
    }, {signal});
  }

  function position(player) {
    return {
      time: Number.isFinite(player.currentTime) ? player.currentTime : 0,
      play: !player.paused && !player.ended,
      rate: player.playbackRate
    };
  }

  function quality({player, container, sources, onStatus, onError, signal, onSource}) {
    const select = control$1(container, "quality", "Video quality", "Original", sources);
    const original = {index: 0, file: {src: player.src}};
    let active = original;
    let pending, resume, last;
    function remember() {
      if (!resume && !player.error) last = position(player);
    }
    for (const event of ["play", "pause", "timeupdate", "ratechange"]) {
      player.addEventListener(event, remember, {signal});
    }

    function cancel(job) {
      if (!job || job === original) return;
      clearTimeout(job.timer);
      job.controller.abort();
      job.file?.close?.();
    }

    function activate(job, notice = "") {
      const previous = active;
      resume ??= player.error && last ? last : position(player);
      active = job;
      pending = null;
      select.value = String(job.index);
      clearTimeout(job.timer);
      if (active !== original) job.timer = setTimeout(() => recover(job, "Timed out"), 30000);
      player.src = job.file.src;
      onSource?.(job.file);
      cancel(previous);
      onStatus(notice);
    }

    function recover(job, error) {
      if (signal.aborted) return;
      const message = diagnosis(error);
      if (job === pending) {
        pending = null;
        cancel(job);
        select.value = String(active.index);
        onStatus(message);
      } else if (job === active) {
        if (active === original) return onError(new Error(message));
        cancel(pending);
        activate(original, message + " Returning to the original.");
      }
    }

    async function change() {
      const index = Number(select.value);
      cancel(pending);
      pending = null;
      if (index === active.index) return onStatus("");
      if (index === 0) return activate(original);
      const job = pending = {controller: new AbortController(), index};
      const fail = error => recover(job, error);
      onStatus("Checking video quality…");
      job.timer = setTimeout(() => fail("Timed out"), 30000);
      try {
        job.file = await sources[index - 1].open(job.controller.signal, fail);
        if (job.controller.signal.aborted) return job.file?.close?.();
        if (!job.file?.src) return fail("Source unavailable");
        activate(job);
      } catch (error) {
        fail(error);
      }
    }

    function restore() {
      if (!resume) return;
      const {time, rate, play} = resume;
      if (active !== original && (!Number.isFinite(player.duration) || time > player.duration)) {
        return recover(active, "Source unavailable");
      }
      player.playbackRate = rate;
      if (time && Number.isFinite(player.duration)) player.currentTime = Math.min(player.duration, time);
      if (!play) clearTimeout(active.timer);
      if (play) player.play().catch(error => {
        if (!signal.aborted && error.name === "NotAllowedError") onStatus("Press play to resume.");
      });
      resume = null;
    }
    select.addEventListener("change", change, {signal});
    player.addEventListener("loadedmetadata", restore, {signal});
    player.addEventListener("loadeddata", () => clearTimeout(active.timer), {signal});
    player.onerror = () => recover(active, player.error);
    signal.addEventListener("abort", () => {
      cancel(pending);
      cancel(active);
      player.onerror = null;
    }, {once: true});
    return {fail: error => recover(original, error)};
  }

  function attach(options) {
    const {player, signal, captions, sources, onError} = options;
    signal.throwIfAborted();
    if (captions?.length) subtitles(options);
    if (sources?.length) return quality(options);
    const fail = error => { if (!signal.aborted) onError(new Error(diagnosis(error))); };
    player.onerror = () => fail(player.error);
    signal.addEventListener("abort", () => { player.onerror = null; }, {once: true});
    return {fail};
  }

  const maxBytes = 48 * 1024;
  const maxSide = 480;

  // The thumbnail is optional. Ignore a bad pointer so it cannot break the
  // normal file reader. Only an ID may select the separate public object.
  function thumbnailInfo(entry, type) {
    const info = entry.thumbnail;
    if (!info || typeof info !== "object" || Object.keys(info).length !== 3) return;
    if (!type.startsWith("image/") && !type.startsWith("video/")) return;
    const {id, sha512, size} = info;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || id === entry.id || id === entry.object) return;
    if (typeof sha512 !== "string" || !/^[a-f0-9]{64}$/.test(sha512)) return;
    if (Number.isInteger(size) && size > 0 && size <= maxBytes) return {id, sha512, size};
  }

  const word = (bytes, at) => bytes[at] * 256 + bytes[at + 1];

  function check$1(ok) {
    if (!ok) throw new Error("Invalid JPEG thumbnail.");
  }

  // JPEG scan data escapes literal FF bytes and may include restart markers.
  // Stop at the next real marker, including another scan in a progressive JPEG.
  function scanEnd(bytes, start) {
    let pos = bytes.indexOf(255, start);
    while (pos !== -1) {
      const code = bytes[pos + 1];
      if (code !== 0 && (code < 0xd0 || code > 0xd7)) break;
      pos = bytes.indexOf(255, pos + 2);
    }
    check$1(pos > start);
    return pos;
  }

  function frame(bytes, at, size) {
    const height = word(bytes, at + 5);
    const width = word(bytes, at + 7);
    const count = bytes[at + 9];
    check$1(width > 0 && width <= maxSide && height > 0 && height <= maxSide);
    check$1(bytes[at + 4] === 8 && (count === 1 || count === 3) && size === 8 + count * 3);
    return count;
  }

  function segmentEnd(bytes, at, state) {
    const marker = bytes[at + 1];
    const size = word(bytes, at + 2);
    const end = at + 2 + size;
    check$1(bytes[at] === 255 && size > 2 && end <= bytes.length - 2);
    if (marker === 0xc0 || marker === 0xc2) {
      check$1(!state.channels);
      state.channels = frame(bytes, at, size);
    } else if (marker === 0xda) {
      const count = bytes[at + 4];
      check$1(count > 0 && count <= state.channels && size === 6 + count * 2);
      state.scanned = true;
      return scanEnd(bytes, end);
    } else {
      // Only quantization and Huffman tables and restart intervals. Reject
      // comments and APP metadata such as EXIF, including GPS coordinates.
      check$1(marker === 0xdb || marker === 0xc4 || marker === 0xdd);
    }
    return end;
  }

  // Check dimensions and marker structure before invoking the browser decoder.
  function checkJpeg(bytes) {
    check$1(bytes instanceof Uint8Array && bytes.length <= maxBytes);
    check$1(word(bytes, 0) === 0xffd8 && word(bytes, bytes.length - 2) === 0xffd9);
    const state = {channels: 0, scanned: false};
    let at = 2;
    while (at < bytes.length - 2) at = segmentEnd(bytes, at, state);
    check$1(state.scanned && at === bytes.length - 2);
  }

  // The reader accepts signed public slots and digest-pinned Xite assets.
  // Lockr links resolve either a named public file or legacy numbered objects.
  const MiB = 1024 * 1024;
  // Only the old numbered-object layout uses a byte-sized part number.
  const legacyParts = 256;
  const catalogPath = "data/catalog.json";
  const fileId = /^[a-f0-9]{32}$/;
  const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const passiveExtensions = new Set([
    "png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "tif", "tiff", "ico", "heic", "heif",
    "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac", "webm", "mp4", "m4v", "mov",
    "ogv", "mkv", "avi", "pdf", "zip", "7z", "tar", "gz", "bz2", "xz", "rar", "txt", "md", "csv", "tsv", "bin"
  ]);
  const zipType = "application/zip";
  const extensions = new Map(Object.entries({
    webm: "video/webm", mp4: "video/mp4", m4v: "video/mp4", ogv: "video/ogg", mov: "video/quicktime",
    webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", avif: "image/avif",
    mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
    wav: "audio/wav", flac: "audio/flac", weba: "audio/webm", aac: "audio/aac", pdf: "application/pdf",
    zip: zipType
  }));
  const mediaTypes = new Set(extensions.values());
  const aliases = new Map([["video/x-m4v", "video/mp4"], ["audio/mp3", "audio/mpeg"], ["audio/x-m4a", "audio/mp4"],
    ["audio/x-wav", "audio/wav"], ["audio/x-flac", "audio/flac"], ["audio/x-aac", "audio/aac"],
    ["application/x-zip-compressed", zipType]]);

  function mediaType({ type, filename, name = filename }) {
    const fallback = extensions.get(/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase());
    if (!type || type === "application/octet-stream") return fallback;
    const declared = mediaTypes.has(type) ? type : aliases.get(type);
    // A conflicting catalog type must never send a ZIP into an inline viewer.
    if (fallback === zipType && declared !== zipType) return;
    return declared;
  }

  // A Lockr id alone does not disclose its type. Only the verified catalog
  // may upgrade the generic action to a media preview or an archive download.
  function fileKind(file) {
    if (file.watch) return "video";
    const type = mediaType(file);
    if (type === zipType) return "archive";
    if (type === "application/pdf") return "pdf";
    return type?.split("/")[0] ?? "file";
  }

  function check(ok, message = "The signed file information is invalid.") {
    if (!ok) throw new Error(message);
  }

  function declaration(info, maximum = Number.MAX_SAFE_INTEGER) {
    check(Number.isSafeInteger(info?.size) && info.size > 0 && info.size <= maximum);
    check(isHash(info.sha512));
    return info;
  }

  async function digest(bytes) {
    if (globalThis.crypto?.subtle) {
      const hash = await crypto.subtle.digest("SHA-512", bytes);
      return Array.from(new Uint8Array(hash, 0, 32), byte => byte.toString(16).padStart(2, "0")).join("");
    }
    if (globalThis.ethers) return ethers.sha512(bytes).slice(2, 66);
    throw new Error("Use a secure EpixNet tab to verify this preview, or open the file in Lockr.");
  }

  // fileNeed verifies the node's current version. Also compare each response
  // to the same snapshot, so a sync cannot mix versions during playback.
  async function verified(request, path, info, binary, localOnly) {
    if (!localOnly) {
      check(await request("fileNeed", { inner_path: path, max_bytes: info.size }) === "ok", "This file is unavailable.");
    }
    const result = await request("fileGet", {
      inner_path: path, required: false, format: binary ? "base64" : "text", max_bytes: info.size
    });
    check(typeof result === "string", "The file has not arrived. Try again.");
    const expected = binary ? 4 * Math.ceil(info.size / 3) : info.size;
    check(result.length <= expected);
    const bytes = binary ? Uint8Array.from(atob(result), c => c.codePointAt(0)) : new TextEncoder().encode(result);
    check(bytes.length === info.size && await digest(bytes) === info.sha512,
      "The file changed or is incomplete. Close and reopen the preview.");
    return binary ? bytes : JSON.parse(result);
  }

  // The catalog and both optional pages must belong to the same signed root.
  // Never scan other folders or treat a missing pointer as a legacy catalog.
  async function indexedFile(id, declarations, request, signal, localOnly, pages) {
    async function page(path) {
      const info = declaration(declarations?.[path], 8 * MiB);
      const document = await verified(request, path, info, false, localOnly);
      signal.throwIfAborted();
      return document;
    }

    const lookup = await page("data/lookup/" + id.slice(0, 2) + ".json");
    const locations = lookup?.locations;
    check(lookup?.version === 1 && locations && typeof locations === "object" && !Array.isArray(locations));
    check(Object.hasOwn(locations, id), "This file is no longer available.");
    const token = locations[id];
    check(typeof token === "string" && fileId.test(token));
    if (pages !== undefined) check(Array.isArray(pages) && pages.length <= 100_000 && pages.includes(token));
    const folder = await page("data/folders/" + token + ".json");
    return selected(folder, id, 4096);
  }

  class EncryptedFile extends Error {
    constructor() {
      super("This file is encrypted. Open it in Lockr to unlock it.");
    }
  }

  // A password share is a navigation target only. Preserve its wrapped key
  // without requesting a grant or sending it to the inline reader.
  function passwordShare(links, href) {
    if (typeof href !== "string" || href.length > 256) return false;
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?file=[a-f0-9]{32}&share=v1\.[A-Za-z0-9_-]{117}[AQgw]$/.exec(href);
    return !!match && links.validAddress(match[1]);
  }

  function lockrChoices(catalog, entry, limit) {
    return choices(entry.playback, (row, caption) => {
      check(typeof row.id === "string" && fileId.test(row.id) && row.id !== entry.id && isHash(row.sha512));
      const track = selected(catalog, row.id, limit, caption ? "caption" : "video");
      check(track.layout && track.sha512 === row.sha512 && (track.folder ?? null) === (entry.folder ?? null));
      check(!track.object || track.object !== (entry.object ?? entry.id));
      return track;
    });
  }

  function selectedType(entry, related) {
    const type = related === "caption" ? "text/vtt" : mediaType(entry);
    check(type, "No inline preview for this format. Open the file in Lockr.");
    if (related === "caption") {
      check(/\.vtt$/i.test(entry.name) && entry.size <= MiB);
      check(["", "text/plain", "text/vtt", "application/octet-stream"].includes(entry.type ?? ""));
    }
    if (related === "video") check(type.startsWith("video/"));
    return type;
  }

  function selected(catalog, id, limit = 100_000, related) {
    check(catalog?.version === 1 && Array.isArray(catalog.files) && catalog.files.length <= limit);
    const files = catalog.files.filter(file => file?.id === id);
    check(files.length === 1, "This file is no longer available.");
    const entry = files[0];
    if (["envelope", "sealed", "auxiliary"].some(field => Object.hasOwn(entry, field))) throw new EncryptedFile();
    check(typeof entry.name === "string" && entry.name.length > 0 && entry.name.length <= 255 &&
      !/[\\/\p{Cc}\p{Cf}]/u.test(entry.name));
    check(Number.isSafeInteger(entry.size) && entry.size > 0);
    const object = entry.object ?? id;
    check(typeof object === "string" && fileId.test(object));
    const type = selectedType(entry, related);
    const details = {name: entry.name, size: entry.size, type};
    if (!related && type.startsWith("video/") && entry.playback) details.tracks = lockrChoices(catalog, entry, limit);
    const thumbnail = thumbnailInfo(entry, type);
    if (thumbnail) details.thumbnail = thumbnail;
    if (Object.hasOwn(entry, "layout")) {
      check(!Object.hasOwn(entry, "path") && isHash(entry.sha512));
      details.layout = entry.layout;
      details.sha512 = entry.sha512;
      if (entry.layout === 4) return {...details, object, folder: entry.folder};
      const dot = entry.name.lastIndexOf(".");
      check(entry.layout === 3 && !Object.hasOwn(entry, "object") && dot > 0 &&
        passiveExtensions.has(entry.name.slice(dot + 1).toLowerCase()));
      return {...details, folder: entry.folder};
    }
    check(Math.ceil(entry.size / MiB) <= legacyParts);
    return {...details, object};
  }

  function segment(name) {
    check(typeof name === "string" && name.length > 0 && name === name.trim() &&
      !name.startsWith(".") && !name.endsWith(".") && !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(name));
    check(name.toLowerCase() !== "content.json");
    check(!/^(?:con|prn|aux|nul|conin\$|conout\$|git~1|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
    check(new TextEncoder().encode(name).length <= 255);
    return name;
  }

  // Build the path only from signed folder IDs and single names. The root
  // must delegate this exact directory to its own child manifest.
  function objectPath(root, id) {
    return directChild(root, "data/public/objects/" + id.slice(0, 2) + "/", id + ".bin");
  }

  function publicPath(root, folders, entry) {
    if (entry.layout === 4) return objectPath(root, entry.object);
    check(Array.isArray(folders) && folders.length <= 100_000);
    const index = new Map();
    for (const folder of folders) {
      check(typeof folder?.id === "string" && fileId.test(folder.id) && !index.has(folder.id));
      index.set(folder.id, folder);
    }
    const parts = [];
    let id = entry.folder;
    while (id !== null) {
      const folder = index.get(id);
      check(folder && parts.length < 8 && folder.name?.length <= 60);
      parts.unshift(segment(folder.name));
      id = folder.parent;
    }
    return directChild(root, ["data/public", ...parts].join("/") + "/", segment(entry.name));
  }

  function directChild(root, directory, filename) {
    const manifest = directory + "content.json";
    const rule = root.includes?.[manifest];
    check(rule?.optional_page === true && rule.includes_allowed === false && rule.files_allowed === "^$");
    check(isHash(rule.page_sha512));
    const path = directory + filename;
    check(new TextEncoder().encode(path).length <= 2048 && !root.files?.[path] && !root.files_optional?.[path]);
    return {path, filename, manifest, pageHash: rule.page_sha512, address: root.address};
  }

  // The catalog and a locally cached page can belong to different revisions.
  // Check the direct parent pin even when the node already has the file.
  async function verifyPage({filename, manifest, pageHash, address}, details, request, localOnly) {
    const limit = 8 * MiB;
    if (!localOnly) check(await request("fileNeed", {inner_path: manifest}) === "ok", "Folder page unavailable.");
    const raw = await request("fileGet", {inner_path: manifest, required: false, max_bytes: limit});
    check(typeof raw === "string" && raw.length <= limit, "Folder page unavailable.");
    const bytes = new TextEncoder().encode(raw);
    check(bytes.length <= limit && await digest(bytes) === pageHash, "Folder changed. Reopen the preview.");
    const page = JSON.parse(raw);
    check(page?.address === address && page.inner_path === manifest && !page.files?.[filename]);
    const entry = declaration(page.files_optional?.[filename]);
    check(entry.size === details.size && entry.sha512 === details.sha512);
  }

  // Check the selected object's directory once. The signed snapshot still
  // governs every range, and a later eviction must never start a download.
  async function heldChunks(request, prefix, size, declarations, localOnly) {
    const entries = await request("dirList", { inner_path: prefix.slice(0, -1), stats: true }).catch(() => null);
    const held = localObjects(Array.isArray(entries) ? entries : [], size);
    return held.map((state, i) => {
      const info = declaration(declarations?.[prefix + i + ".bin"], MiB);
      check(info.size === Math.min(MiB, size - i * MiB));
      if (localOnly) check(state === "h", "File is not fully downloaded.");
      return state;
    });
  }

  function isMedia(type) {
    return type?.startsWith("audio/") || type?.startsWith("video/");
  }

  function monitor(onMedia, type, options) {
    if (!onMedia || !isMedia(type)) return;
    options.signal.throwIfAborted();
    const transfer = new MediaTransfer(options);
    onMedia(type, transfer);
    return transfer;
  }

  // EpixNet verifies an exact range against the pinned declaration. Reading
  // the first frame of a movie never requests the entire file.
  async function publicReader(details, target, request, signal, localOnly, onMedia) {
    const {path} = target;
    if (target.manifest) await verifyPage(target, details, request, localOnly);
    const info = declaration(await request("optionalFileInfo", {inner_path: path}));
    check(info.inner_path === path && info.size === details.size);
    check(info.sha512 === details.sha512, "This file changed. Reopen the preview.");
    if (localOnly) check(info.is_downloaded === true, "File is not fully downloaded.");
    const {size, sha512} = info;
    const transfer = monitor(onMedia, details.type, {size, path, request, signal});
    if (info.is_downloaded === true) transfer?.verified(0);

    async function read(start, end) {
      signal.throwIfAborted();
      const length = end - start;
      check(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= 0 && end <= size && length > 0 && length <= MiB, "Invalid byte range.");
      transfer?.begin(0, start);
      const result = await request("fileReadRange", {
        inner_path: path, offset: start, length, sha512, local_only: localOnly,
        ...(!localOnly && target.manifest && {mirror: true})
      });
      check(typeof result === "string" && result.length === 4 * Math.ceil(length / 3), "Range unavailable.");
      const bytes = Uint8Array.from(atob(result), c => c.codePointAt(0));
      check(bytes.length === length, "Incomplete file range.");
      if (length === size) {
        check(await digest(bytes) === sha512, "The file changed. Reopen the preview.");
        signal.throwIfAborted();
        transfer?.verified(0);
      }
      transfer?.served(start, end);
      return bytes;
    }

    async function materialize() {
      if (localOnly) return;
      check(await request("fileNeed", {inner_path: path, max_bytes: size}) === "ok", "This file is unavailable.");
      localOnly = true;
    }
    return {...details, read, materialize, signal, downloads: [{path, sha512}]};
  }

  async function reader(details, declarations, request, signal, localOnly, onMedia) {
    const { object, size } = details;
    const prefix = "data/objects/" + object + "/";
    const objects = localOnly || (onMedia && isMedia(details.type))
      ? await heldChunks(request, prefix, size, declarations, localOnly) : null;
    const transfer = monitor(onMedia, details.type, {size, path: prefix, request, signal, objects});
    signal.throwIfAborted();
    const cache = new Map();
    signal.addEventListener("abort", () => cache.clear(), { once: true });
    async function chunk(index) {
      signal.throwIfAborted();
      if (!cache.has(index)) {
        const path = prefix + index + ".bin";
        const info = declaration(declarations?.[path], MiB);
        check(info.size === Math.min(MiB, size - index * MiB));
        transfer?.begin(index);
        const data = await verified(request, path, info, true, localOnly);
        transfer?.verified(index);
        signal.throwIfAborted();
        if (cache.size === 2) cache.delete(cache.keys().next().value);
        cache.set(index, data);
      }
      return cache.get(index);
    }

    // Serialize concurrent PDF and player requests. Every caller receives
    // a separate transferable buffer, including ranges across a chunk edge.
    let pending = Promise.resolve();
    function read(start, end) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || start >= end || end > size || end - start > MiB) {
        return Promise.reject(new Error("Invalid byte range."));
      }
      transfer?.queue(start, end);
      const result = pending.then(async () => {
        const index = Math.floor(start / MiB);
        const first = await chunk(index);
        const split = (index + 1) * MiB;
        const second = end > split ? await chunk(index + 1) : null;
        signal.throwIfAborted();
        const bytes = new Uint8Array(end - start);
        bytes.set(first.subarray(start % MiB, end - index * MiB));
        if (second) bytes.set(second.subarray(0, end - split), split - start);
        transfer?.served(start, end);
        return bytes;
      });
      pending = result.catch(() => {});
      return result;
    }
    // Bind a close request to the catalog revision that supplied these
    // chunks. The node skips chunks which are not present locally.
    const downloads = Array.from({length: Math.ceil(size / MiB)}, (_, i) => {
      const path = prefix + i + ".bin";
      return {path, sha512: declaration(declarations?.[path], MiB).sha512};
    });
    return { ...details, read, signal, downloads };
  }
  // Only ordinary, relative paths in the signed root are eligible. User
  // directories must go through publicFileGet and its separate slot policy.
  function assetName(path) {
    if (path.startsWith("data/users/") || path.startsWith("merged-") || path.startsWith("cors-")) return null;
    const parts = path.split("/");
    if (parts.some(part => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.~-]*$/.test(part))) return null;
    return parts.at(-1);
  }

  function parseAsset(links, href) {
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/([^?]+)\?sha512=([0-9a-f]{64})$/.exec(href);
    if (!match || !links.validAddress(match[1])) return null;
    const [, address, path, sha512] = match;
    const filename = assetName(path);
    if (!mediaType({name: filename})) return null;
    return { address, path, filename, sha512 };
  }

  function parseFile(links, href) {
    if (typeof href !== "string" || href.length > 384) return null;
    const watch = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?Watch\/([a-zA-Z0-9_-]{1,128})$/.exec(href);
    if (watch && links.validAddress(watch[1])) return {address: watch[1], watch: watch[2]};
    const slot = links.parsePublicFile(href);
    if (slot) return mediaType({name: slot.filename}) ? slot : null;
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?file=([0-9a-f]{32})$/.exec(href);
    if (match && links.validAddress(match[1])) return { address: match[1], id: match[2] };
    return parseAsset(links, href);
  }

  // PublicFileGet verifies the signed declaration, policy and digest on the node.
  // Never point an element at the raw HTTP path of a permissioned file.
  async function openSlot(link, href, frame, signal, localOnly, onMedia, request) {
    const maximum = 256 * 1024;
    const data = localOnly ? await frame.publicFileGetLocal(href) : await frame.publicFileGet(href);
    signal.throwIfAborted();
    check(typeof data === "string" && data.length > 0 && data.length <= 4 * Math.ceil(maximum / 3),
      "The signed file is unavailable.");
    const bytes = Uint8Array.from(atob(data), character => character.codePointAt(0));
    check(bytes.length > 0 && bytes.length <= maximum, "Invalid signed file size.");
    const path = "data/users/" + link.directory + "/" + link.filename;
    const transfer = monitor(onMedia, mediaType({name: link.filename}), {size: bytes.length, path, request, signal});
    return buffered(link.filename, bytes, signal, transfer, [{path, sha512: link.sha512}]);
  }

  function buffered(name, bytes, signal, transfer, downloads) {
    transfer?.verified(0);
    return {
      name, type: mediaType({name}), size: bytes.length, signal, downloads,
      async read(start, end) {
        signal.throwIfAborted();
        check(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
          start >= 0 && start < end && end <= bytes.length, "Invalid byte range.");
        transfer?.served(start, end);
        return bytes.slice(start, end);
      }
    };
  }

  // Cards entering the viewport together can share an in-flight siteInfo read.
  // Never retain the result. The node also rechecks access on each file read.
  const pendingInfo = new WeakMap();

  function currentInfo(frame) {
    if (!pendingInfo.has(frame)) {
      const request = Promise.resolve(frame.siteInfo()).finally(() => pendingInfo.delete(frame));
      pendingInfo.set(frame, request);
    }
    return pendingInfo.get(frame);
  }

  async function access(link, frame, signal, localOnly) {
    signal.throwIfAborted();

    if (localOnly) {
      const permissions = (await currentInfo(frame))?.settings?.permissions;
      check(Array.isArray(permissions) && permissions.includes("Cors:" + link.address), "No existing grant.");
    } else {
      const grant = await frame.corsPermission(link.address).catch(() => null);
      check(grant === "ok", "Access was not granted. Allow the source Xite and try again.");
    }
    signal.throwIfAborted();
    const prefix = "cors-" + link.address + "/";
    async function request(command, params) {
      signal.throwIfAborted();
      const result = await frame.cmd(command, { ...params, inner_path: prefix + params.inner_path });
      signal.throwIfAborted();
      return result;
    }
    return request;
  }

  async function openFile(links, frame, href, signal, localOnly, onMedia, onDetails) {
    const link = parseFile(links, href);
    check(link, "Invalid shared file link.");
    const request = await access(link, frame, signal, localOnly);
    signal.throwIfAborted();
    const file = link.directory
      ? await openSlot(link, href, frame, signal, localOnly, onMedia, request)
      : await openManifest(link, request, signal, localOnly, onMedia, onDetails);
    return file && { ...file, localOnly };
  }

  // Resolve the Watch convention from signed JSON only. A Watch link follows
  // the publisher's catalog at open time. Pin the chosen revision for the
  // rest of this reader, exactly like an explicitly digest-pinned URL.
  async function watchAsset(root, id, request, localOnly) {
    const pages = Object.keys(root.files ?? {}).filter(path =>
      /^data\/catalog\/[a-zA-Z0-9_-]{1,128}\.json$/.test(path));
    check(pages.length > 0 && pages.length <= 64, "Video catalog unavailable.");
    let budget = 8 * MiB;
    for (const path of pages) budget -= declaration(root.files[path], budget).size;
    let selected;
    for (const path of pages) {
      const page = await verified(request, path, root.files[path], false, localOnly);
      check(Array.isArray(page?.video));
      for (const row of page.video) {
        if (row?.video_id !== id) continue;
        check(!selected, "Ambiguous video link.");
        selected = row;
      }
    }
    const source = Array.isArray(selected?.sources) ? selected.sources[0] : null;
    const movie = videoAsset(root, source, false);
    check(selected.size === undefined || selected.size === movie.size);
    const title = selected.title;
    if (typeof title === "string" && title.trim() && title.length <= 255 &&
        !/[\p{Cc}\p{Cf}]/u.test(title)) movie.name = title;
    movie.tracks = choices(selected, (row, caption) => {
      check(row.src !== movie.path);
      return videoAsset(root, row, caption);
    }, true);
    return movie;
  }

  function videoAsset(root, source, caption) {
    const path = source?.src;
    check(typeof path === "string" && path.length <= 255, "Video source unavailable.");
    const info = declaration(root.files_optional?.[path], caption ? MiB : Number.MAX_SAFE_INTEGER);
    check(!root.files?.[path] && (source.size === undefined || info.size === source.size));
    check(source.sha512 === undefined || source.sha512 === info.sha512);
    const name = assetName(path);
    const type = caption ? "text/vtt" : name && mediaType({name});
    if (caption) check(name && /\.vtt$/i.test(name) && (!source.type || source.type === type));
    else check(type?.startsWith("video/") && (!source.type || type === mediaType(source)), "Invalid video source.");
    return {name, type, size: info.size, sha512: info.sha512, path};
  }

  async function openPinnedAsset(root, link, request, signal, localOnly, onMedia) {
    const fixed = root.files?.[link.path];
    const info = declaration(fixed ?? root.files_optional?.[link.path], fixed ? 16 * MiB : Number.MAX_SAFE_INTEGER);
    check(info.sha512 === link.sha512, "The shared revision is unavailable.");
    const type = mediaType({name: link.filename});
    if (!fixed && (info.size > 16 * MiB || isHash(info.b3))) {
      const details = {name: link.filename, size: info.size, sha512: info.sha512, type};
      return publicReader(details, link, request, signal, localOnly, onMedia);
    }
    const transfer = monitor(onMedia, type, {size: info.size, path: link.path, request, signal});
    transfer?.begin(0);
    const bytes = await verified(request, link.path, info, true, localOnly);
    signal.throwIfAborted();
    const downloads = fixed ? [] : [{path: link.path, sha512: info.sha512}];
    return buffered(link.filename, bytes, signal, transfer, downloads);
  }

  async function manifest(link, request, localOnly) {
    const raw = await request("fileGet", { inner_path: "content.json", required: !localOnly, max_bytes: 32 * MiB });
    check(typeof raw === "string" && raw.length <= 32 * MiB, "Cannot reach the source Xite. Try again.");
    const root = JSON.parse(raw);
    check(root?.address === link.address);
    return root;
  }

  async function lockrFile(root, link, request, signal, localOnly) {
    const info = declaration(root.files?.[catalogPath], 8 * MiB);
    const catalog = await verified(request, catalogPath, info, false, localOnly);
    signal.throwIfAborted();
    check(catalog?.version === 1);
    const details = catalog.indexed === true
      ? await indexedFile(link.id, root.files_optional, request, signal, localOnly, catalog.pages)
      : selected(catalog, link.id);
    const target = details.layout ? publicPath(root, catalog.folders ?? [], details) : null;
    return {details, target, folders: catalog.folders ?? []};
  }

  // A thumbnail is always a separate optional object. Never enter the
  // original file reader, even if the thumbnail is missing or malformed.
  async function openThumbnail(links, frame, href, signal) {
    const link = parseFile(links, href);
    check(link?.id, "Expected a Lockr file link.");
    const request = await access(link, frame, signal, false);
    const root = await manifest(link, request, false);
    const {details, target} = await lockrFile(root, link, request, signal, false);
    const info = details.thumbnail;
    check(info, "No public thumbnail is available.");
    const preview = objectPath(root, info.id);
    check(preview.path !== target?.path);
    await verifyPage(preview, info, request, false);
    const bytes = await verified(request, preview.path, info, true, false);
    signal.throwIfAborted();
    checkJpeg(bytes);
    return {blob: new Blob([bytes], {type: "image/jpeg"}), sha512: info.sha512};
  }

  // A passive local preview never requests missing bytes. A user choosing a
  // quality or track on its card explicitly opts into that one file, under
  // the original grant. Custom openLocal readers remain strictly local.
  function linkedMedia(tracks, context) {
    const {root, folders, request, signal, localOnly} = context;
    async function open(details, stop, onMedia) {
      const active = stop ? AbortSignal.any([signal, stop]) : signal;
      active.throwIfAborted();
      const target = details.path ? {path: details.path} : publicPath(root, folders, details);
      async function call(...args) {
        active.throwIfAborted();
        const result = await request(...args);
        active.throwIfAborted();
        return result;
      }
      if (details.type === "text/vtt") {
        // Legacy sidecars can lack an EDX object ID. A single bounded read
        // works for both forms, and still checks the content against the pin.
        if (target.manifest) await verifyPage(target, details, call, localOnly);
        const bytes = await verified(call, target.path, details, true, localOnly);
        active.throwIfAborted();
        check(validateVtt(bytes), "Invalid WebVTT subtitles.");
        return bytes;
      }
      return publicReader(details, target, call, active, localOnly, onMedia);
    }
    const captions = tracks.captions.map(({label, lang, details}) => ({
      label, lang, read: stop => open(details, stop)
    }));
    const sources = tracks.sources.map(({label, details}) => ({
      label, type: details.type, size: details.size, open: (stop, onMedia) => open(details, stop, onMedia)
    }));
    return {captions, sources};
  }

  async function openManifest(link, request, signal, localOnly, onMedia, onDetails) {
    const root = await manifest(link, request, localOnly);
    if (link.path) return openPinnedAsset(root, link, request, signal, localOnly, onMedia);
    const {details, target, folders} = link.watch
      ? {details: await watchAsset(root, link.watch, request, localOnly)}
      : await lockrFile(root, link, request, signal, localOnly);
    const {tracks, ...file} = details;
    // A card can switch to Download without even looking up local chunks.
    if (onDetails?.(file) === false) return null;
    if (tracks) file.playback = linkedMedia(tracks, {root, folders, request, signal, localOnly: localOnly && !onMedia});
    if (link.watch || target) return publicReader(file, target ?? {path: file.path}, request, signal, localOnly, onMedia);
    return reader(file, root.files_optional, request, signal, localOnly, onMedia);
  }

  // Keep editable text in the host. Neither a selection nor surrounding draft
  // content needs to cross the picker port.
  function codeMirror(editor, options) {
    return options.getCodeMirror?.(editor) || editor._mdeInstance?.codemirror ||
      editor.nextElementSibling?.CodeMirror ||
      editor.closest(".EasyMDEContainer")?.querySelector(".CodeMirror")?.CodeMirror;
  }

  function writable(editor, options) {
    if (!editor.isConnected || editor.disabled || editor.readOnly || editor.matches(":disabled")) return false;
    const cm = codeMirror(editor, options);
    if (cm) return !cm.getOption?.("readOnly");
    return editor.isContentEditable || typeof editor.setRangeText === "function";
  }

  function captureCursor(editor, options) {
    const cm = codeMirror(editor, options);
    if (cm) return {value: cm.getValue(), index: cm.indexFromPos(cm.getCursor("to"))};
    if (!editor.isContentEditable) return {value: editor.value, index: editor.selectionEnd};
    const selection = editor.ownerDocument.getSelection();
    if (!selection?.rangeCount || !editor.contains(selection.focusNode)) return {};
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(false);
    return {range};
  }

  function insertRich(editor, cursor, text) {
    const doc = editor.ownerDocument;
    const selection = doc.getSelection();
    const range = cursor.range || doc.createRange();
    if (!cursor.range || !editor.contains(range.startContainer)) {
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    const node = doc.createTextNode(" " + text.replaceAll("\n", " ") + " ");
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function insertPlain(editor, cm, cursor, text) {
    const value = cm ? cm.getValue() : editor.value;
    // The user can keep editing while a file uploads. In that case append
    // at the current caret, without replacing any newly typed words.
    const current = cm ? cm.indexFromPos(cm.getCursor("to")) : editor.selectionEnd;
    const start = (value === cursor.value ? cursor.index : current) ?? value.length;
    const prefix = start && !/\s/.test(value[start - 1]) ? "\n" : "";
    const suffix = start < value.length && !/\s/.test(value[start]) ? "\n" : "";
    const block = prefix + text + suffix;
    if (cm) {
      const at = cm.posFromIndex(start);
      cm.replaceRange(block, at, at, "paste");
      cm.save?.();
    } else {
      editor.setRangeText(block, start, start, "end");
    }
  }

  function insertLinks(editor, options, links, cursor) {
    if (!writable(editor, options)) return false;
    const text = links.join("\n");
    const cm = codeMirror(editor, options);
    if (editor.isContentEditable && !cm) insertRich(editor, cursor, text);
    else insertPlain(editor, cm, cursor, text);
    editor.dispatchEvent(new Event("input", {bubbles: true}));
    return true;
  }

  // Each batch stays in memory until a trusted picker returns stable links.
  // A closed session can never deliver a late result to a different draft.
  const batchSize = 100;
  const blocked = "Allow pop-ups for EpixNet or open Lockr again.";
  const unsupported = "Use an updated local EpixNet node to attach files.";

  function references(links, validAddress) {
    if (!Array.isArray(links) || !links.length || links.length > batchSize) return null;
    for (const link of links) {
      if (typeof link !== "string" || link.length > 120) return null;
      const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?file=[a-f0-9]{32}$/.exec(link);
      if (!match || !validAddress(match[1])) return null;
    }
    return links;
  }

  function createPicker({address, getFrame, validAddress, update, insert}) {
    const queue = [];
    let frame, port, ready = false, sent = false;
    const expired = () => cancel("Connection changed. Reopen Lockr to attach files.");
    const changed = (cmd, data) => {
      if (cmd === "setSiteInfo" && data.params?.event?.[0] === "cert_changed") expired();
    };

    function display(status, percent) {
      const waiting = queue.slice(1).reduce((n, batch) => n + batch.files.length, 0);
      update({status, percent, waiting, busy: queue.length > 0, connected: !!port});
    }

    function disconnect(type) {
      if (!port) return;
      frame.off?.("closeWebsocket", expired);
      frame.off?.("request", changed);
      port.onmessage = port.onmessageerror = port.onclose = null;
      if (type) port.postMessage({type});
      port.close();
      frame = port = null;
      ready = sent = false;
    }

    function cancel(message = "") {
      disconnect("cancel");
      queue.length = 0;
      display(message);
    }

    function retry(message) {
      disconnect("cancel");
      display(message);
    }

    function request() {
      if (!ready || sent || !queue.length) return;
      const {files} = queue[0];
      sent = true;
      display(files.length ? "Check the destination in Lockr." : "Choose files in Lockr.");
      try {
        port.postMessage({type: "request", files});
      } catch {
        retry("Could not send the selected files. Try again.");
      }
    }

    function finish(data) {
      const links = references(data.links, validAddress);
      if (!links) return cancel("Lockr returned an invalid link. Nothing was attached.");
      const batch = queue.shift();
      sent = false;
      if (data.keepOpen !== true) disconnect("done");
      try {
        if (!insert(links, batch.cursor)) return cancel("Draft changed. Reopen Lockr to select the files.");
      } catch {
        return cancel("Could not insert links. Select the saved files in Lockr again.");
      }
      if (queue.length) {
        if (!port) return display("Open Lockr for the next batch.");
        return request();
      }
      const label = links.length === 1 ? "1 file attached." : links.length + " files attached.";
      display(label + (port ? " Automatic uploads on for this draft." : ""));
    }

    function receive({data}) {
      if (data?.type === "cancel") return cancel();
      if (data?.type === "unavailable") return retry(blocked);
      if (data?.type === "ready" && !ready) {
        ready = true;
        request();
        return;
      }
      if (!sent) return;
      if (data?.type === "result") return finish(data);
      if (data?.type !== "progress") return;
      const {done, total} = data;
      if (Number.isFinite(done) && Number.isFinite(total) && done >= 0 && total > 0 && done <= total) {
        const percent = Math.floor(100 * (done / total));
        display(percent === 100 ? "Finishing in Lockr…" : "Uploading · " + percent + "%", percent);
      }
    }

    function connect() {
      frame = getFrame();
      if (typeof frame?.openPicker !== "function") return retry(unsupported);
      try {
        // Keep the top-level user activation. Do not await any commands here.
        port = frame.openPicker(address);
        const current = port;
        port.onmessage = event => {
          if (current === port) receive(event);
        };
        port.onclose = () => cancel();
        port.onmessageerror = () => retry("Could not read the picker response.");
        frame.on?.("closeWebsocket", expired);
        frame.on?.("request", changed);
        display("Opening Lockr…");
      } catch (error) {
        retry(error?.message || blocked);
      }
    }

    function add(files, cursor) {
      if (!files.length && queue.length) {
        if (!port) return connect();
        return port.postMessage({type: "focus"});
      }
      if (files.some(file => file.size === 0)) return display("Choose nonempty files to attach.");
      for (let i = 0; i < files.length; i += batchSize) {
        queue.push({files: files.slice(i, i + batchSize), cursor});
      }
      if (!files.length) queue.push({files, cursor});
      if (!port) return connect();
      if (!files.length) port.postMessage({type: "focus"});
      if (sent) display("Waiting for Lockr…");
      else request();
    }

    return {add, cancel, pending: () => queue.length > 0};
  }

  function toolbar(doc) {
    const bar = doc.createElement("span");
    bar.className = "epix-attachments";
    function action(label, name) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "epix-" + name;
      button.textContent = label;
      bar.append(button);
      return button;
    }
    const attach = action("Attach from Lockr", "attach");
    attach.title = "Choose files, upload to Lockr or paste a file in the editor";
    const svg = "http://www.w3.org/2000/svg";
    const icon = doc.createElementNS(svg, "svg");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("viewBox", "0 0 24 24");
    const path = doc.createElementNS(svg, "path");
    path.setAttribute("d", "M20 11 11 20a6 6 0 0 1-8.5-8.5L12 2a4 4 0 0 1 5.7 5.7l-9.5 9.5a2 2 0 0 1-2.8-2.8l8.5-8.5");
    icon.append(path);
    attach.prepend(icon);
    const status = doc.createElement("span");
    status.setAttribute("role", "status");
    const progress = doc.createElement("progress");
    progress.setAttribute("aria-label", "Uploading to Lockr");
    progress.max = 100;
    progress.hidden = true;
    bar.append(progress, status);
    const cancel = action("Cancel", "attach-cancel");
    cancel.hidden = true;
    return {bar, attach, status, progress, cancel};
  }

  function paint(ui, {status, percent, busy, connected, waiting}) {
    const {attach, cancel, progress} = ui;
    let label = "Attach from Lockr";
    if (busy) label = connected ? "View in Lockr" : "Retry";
    attach.lastChild.textContent = label;
    ui.status.textContent = status + (waiting ? " " + waiting + " queued." : "");
    progress.hidden = percent === undefined;
    if (!progress.hidden) progress.value = percent;
    cancel.hidden = !busy && !connected;
    cancel.textContent = busy ? "Cancel" : "Stop automatic uploads";
  }

  function getFiles(transfer) {
    const files = Array.from(transfer?.files || []);
    if (files.length) return files;
    return Array.from(transfer?.items || []).filter(item => item.kind === "file")
      .map(item => item.getAsFile()).filter(Boolean);
  }

  function bindEditor(editor, options) {
    const ui = toolbar(editor.ownerDocument);
    const picker = createPicker({
      ...options,
      update(state) {
        paint(ui, state);
        options.onBusy?.(editor, state.busy);
      },
      insert: (links, cursor) => insertLinks(editor, options, links, cursor)
    });
    function add(files) {
      if (!writable(editor, options)) return;
      picker.add(files, captureCursor(editor, options));
    }
    ui.attach.addEventListener("click", () => add([]));
    ui.cancel.addEventListener("click", () => picker.cancel());
    // Preserve the rich editor's insertion point while opening the picker.
    ui.attach.addEventListener("mousedown", event => event.preventDefault());
    let wrapper;
    function mount() {
      const next = codeMirror(editor, options)?.getWrapperElement?.();
      if (ui.bar.isConnected && wrapper === next) return;
      wrapper = next;
      if (options.mount) options.mount(editor, ui.bar);
      else (wrapper?.closest(".EasyMDEContainer") || wrapper || editor).after(ui.bar);
    }
    return {
      ...picker, mount, add,
      contains: node => editor.contains(node) || wrapper?.contains(node),
      remove() { picker.cancel(); ui.bar.remove(); }
    };
  }

  function observe$1(root, selector, options, editors) {
    const installed = new Set();
    function attach(editor) {
      if (!editor.isConnected || !root.contains(editor) || editors.has(editor)) return;
      const controller = bindEditor(editor, options);
      editors.set(editor, controller);
      installed.add(editor);
      controller.mount();
    }
    function clear(editor) {
      installed.delete(editor);
      const controller = editors.get(editor);
      editors.delete(editor);
      controller.remove();
    }
    function scan(node) {
      if (node.matches?.(selector)) attach(node);
      node.querySelectorAll?.(selector).forEach(attach);
    }
    function scanAdded(record) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1 && root.contains(node)) scan(node);
      }
    }
    const observer = new MutationObserver(records => {
      for (const editor of installed) {
        if (!editor.isConnected || !root.contains(editor)) clear(editor);
        else editors.get(editor).mount();
      }
      if (selector) records.forEach(scanAdded);
      else attach(root);
    });
    observer.observe(root.ownerDocument || root, {childList: true, subtree: true});
    if (selector) scan(root);
    else attach(root);
    return () => {
      observer.disconnect();
      for (const editor of installed) clear(editor);
    };
  }

  function createAttachments(getFrame, links, defaultAddress) {
    const editors = new Map();

    function attachmentsPending(container) {
      for (const [editor, controller] of editors) {
        if (container?.contains(editor) && controller.pending()) return true;
      }
      return false;
    }

    function cancelAttachments(container) {
      for (const [editor, controller] of editors) {
        if (container?.contains(editor)) controller.cancel();
      }
    }

    function installAttachments(root, selector, options = {}) {
      const address = options.address || defaultAddress;
      if (!links.validAddress(address)) throw new TypeError("Expected a trusted Lockr picker address.");
      const owner = root.ownerDocument || root;
      const controls = new AbortController();
      const {signal} = controls;
      const disconnect = observe$1(root, selector, {...options, validAddress: links.validAddress, address, getFrame}, editors);
      function capture(event) {
        if (event.defaultPrevented) return;
        const transfer = event.clipboardData || event.dataTransfer;
        const dragging = event.type === "dragover";
        const files = dragging ? [] : getFiles(transfer);
        if (!files.length && !(dragging && Array.from(transfer?.types || []).includes("Files"))) return;
        for (const [editor, controller] of editors) {
          if (!root.contains(editor) || !controller.contains(event.target)) continue;
          event.preventDefault();
          event.stopImmediatePropagation();
          if (files.length) controller.add(files);
          return;
        }
      }
      for (const name of ["paste", "drop", "dragover"]) {
        owner.addEventListener(name, capture, {capture: true, signal});
      }
      owner.addEventListener("submit", event => {
        if (attachmentsPending(event.target)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, {capture: true, signal});
      owner.addEventListener("reset", event => cancelAttachments(event.target), {signal});
      const cancel = () => cancelAttachments(root);
      owner.defaultView?.addEventListener("pagehide", cancel, {signal});
      return () => { controls.abort(); disconnect(); };
    }

    return {installAttachments, attachmentsPending, cancelAttachments};
  }

  // Walk back once, even for long runs of punctuation after a URL.
  function trimLinkPunctuation(token) {
    let end = token.length;
    while (end && /[.,!;:?)\]}"'”]/.test(token[end - 1])) end--;
    return token.slice(0, end);
  }

  // Built-in paths keep cards usable offline and before the source grant.
  const symbols = {
    image: ["Image", "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 4 4 4-5 5 6M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0"],
    video: ["Video", "M4 5h10q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM16 10l6-4v12l-6-4"],
    audio: ["Audio", "M9 17.5V6l11-3v12M9 10l11-3M9 17.5a3.5 2.7 0 1 1-7 0 3.5 2.7 0 1 1 7 0M20 15a3.5 2.7 0 1 1-7 0 3.5 2.7 0 1 1 7 0"],
    file: ["File", "M14 2H6q-2 0-2 2v16q0 2 2 2h12q2 0 2-2V8ZM14 2v6h6M8 13h8M8 17h5"],
    pdf: ["PDF", "M5 10V4q0-2 2-2h7l6 6v2M14 2v6h6M5 21h14M3 18v-5h2.5a1.5 1.5 0 0 1 0 3H3M10 13v5h1.5a2.5 2.5 0 0 0 0-5ZM17 18v-5h4M17 15.5h3"],
    archive: ["ZIP archive", "M14 2H6q-2 0-2 2v16q0 2 2 2h12q2 0 2-2V8ZM14 2v6h6M8 5h1M10 7.5h1M8 10h1M10 12.5h1M8 15h3v3H8Z"],
    show: ["", "M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0"],
    download: ["", "M12 3v12m-5-5 5 5 5-5M3 15v4q0 2 2 2h14q2 0 2-2v-4"]
  };

  function fileIcon(kind) {
    const [label, path] = symbols[kind];
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.classList.add("lockr-icon");
    if (label) {
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", label);
    } else {
      svg.setAttribute("aria-hidden", "true");
    }
    const line = document.createElementNS(ns, "path");
    line.setAttribute("d", path);
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("stroke-width", kind === "pdf" ? "1.6" : "1.9");
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("stroke-linejoin", "round");
    svg.append(line);
    return svg;
  }

  // Only an explicit download can start this handshake. The page keeps the
  // reader (and any decryption keys) and hands over one range at a time.
  const step = 1024 * 1024;
  const channel$1 = "epix-files/save/1";

  async function readPart(reader, start) {
    reader.signal.throwIfAborted();
    const end = Math.min(start + step, reader.size);
    const bytes = await reader.read(start, end);
    reader.signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.length !== end - start) {
      throw new Error("Incomplete download range.");
    }
    // Never detach a cached buffer, or disclose bytes beyond the requested view.
    return bytes.slice();
  }

  async function copyTo(reader, write, progress) {
    for (let start = 0; start < reader.size; start += step) {
      const bytes = await readPart(reader, start);
      await write(bytes);
      reader.signal.throwIfAborted();
      progress(start + bytes.length, reader.size);
    }
  }

  async function saveSmall(reader, name, progress) {
    const parts = [];
    await reader.materialize?.();
    await copyTo(reader, bytes => parts.push(bytes), progress);
    reader.signal.throwIfAborted();
    const link = document.createElement("a");
    link.download = name;
    const url = URL.createObjectURL(new Blob(parts, {type: "application/octet-stream"}));
    link.href = url;
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  }

  async function saveToDisk(reader, name, progress) {
    const file = await globalThis.showSaveFilePicker({suggestedName: name});
    reader.signal.throwIfAborted();
    const writer = await file.createWritable();
    try {
      await copyTo(reader, bytes => writer.write(bytes), progress);
      reader.signal.throwIfAborted();
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  }

  function streamToBrowser(reader, name, progress) {
    const token = crypto.randomUUID().replaceAll("-", "");
    const frame = document.createElement("iframe");
    frame.hidden = true;
    const {port1: port, port2} = new MessageChannel();
    const {size, signal} = reader;
    const controller = navigator.serviceWorker.controller;
    return new Promise((resolve, reject) => {
      let cursor = 0, reading = false, closed = false;
      let timer = setTimeout(expired, 15000);
      function finish(error) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (error) port.postMessage("cancel");
        port.close();
        frame.remove();
        if (error) reject(error);
        else resolve();
      }
      function expired() {
        finish(new Error("Download timed out. Reopen the Xite and try again."));
      }
      function abort() {
        finish(signal.reason);
      }
      signal.addEventListener("abort", abort, {once: true});
      port.onmessageerror = expired;
      port.onmessage = async ({data}) => {
        if (closed) return;
        clearTimeout(timer);
        timer = setTimeout(expired, 135000);
        try {
          if (data === "ready" && !frame.src) {
            frame.src = new URL(".epix-save/" + token, location.href).href;
            document.body.append(frame);
            return;
          }
          if (data === "done" && cursor === size) return finish();
          if (reading || data !== cursor || cursor >= size) throw new Error("Download interrupted.");
          reading = true;
          const bytes = await readPart(reader, cursor);
          if (closed) return;
          cursor += bytes.length;
          progress(cursor, size);
          if (!closed) port.postMessage(bytes, [bytes.buffer]);
          reading = false;
        } catch (error) {
          finish(error);
        }
      };
      try {
        controller.postMessage({channel: channel$1, token, name, size}, [port2]);
      } catch (error) {
        finish(error);
      }
    });
  }

  function downloadName(name) {
    const safe = name.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Cs}]/gu, "_").trim();
    let start = 0, end = safe.length;
    while (start < end && (safe[start] === "." || safe[start] === " ")) start++;
    while (end > start && (safe[end - 1] === "." || safe[end - 1] === " ")) end--;
    return safe.slice(start, end) || "download";
  }

  // controlPage must install the signed worker only on this Xite's isolated
  // origin. The browser file picker is available in some top-level clients.
  async function saveFile({reader, name, controlPage, progress = () => {}}) {
    reader.signal.throwIfAborted();
    if (!Number.isSafeInteger(reader.size) || reader.size <= 0) throw new Error("Invalid file size.");
    const filename = downloadName(name);
    if (reader.size <= 16 * step) return saveSmall(reader, filename, progress);
    if (typeof window !== "undefined" && window.top === window.self &&
        typeof globalThis.showSaveFilePicker === "function" &&
        globalThis.navigator?.userActivation?.isActive) {
      return saveToDisk(reader, filename, progress);
    }
    await controlPage();
    reader.signal.throwIfAborted();
    return streamToBrowser(reader, filename, progress);
  }

  // These references come from the embedding Xite, never from an author's post.
  // Check the installed copy first. Only a missing prerequisite can open the
  // wrapper's download prompt. Declining it leaves the original file untouched.
  async function installViewer(frame, provider, reader, status) {
    const {signal, localOnly} = reader;
    const href = name => "epix://" + provider.address + "/" + name + "?sha512=" + provider.pins[name];
    const script = href("pdf-viewer.js");
    try {
      await frame.loadSharedScript(script, signal);
    } catch (error) {
      if (localOnly) throw error;
      signal.throwIfAborted();
      status.textContent = "Checking the PDF viewer…";
      await frame.ensurePrerequisite(provider.address, signal);
      await frame.loadSharedScript(script, signal);
    }
    return async (file, name) => {
      await frame.loadSharedScript(href("vendor/" + file), signal);
      if (!globalThis[name]) throw new Error("The PDF library could not start.");
      return globalThis[name];
    };
  }

  async function openPdf(container, reader, status, fail, provider, frame) {
    if (!provider) throw new Error("Open the original file to view this PDF.");
    try {
      status.textContent = "Opening the PDF viewer…";
      const load = await installViewer(frame, provider, reader, status);
      reader.signal.throwIfAborted();
      status.textContent = "";
      await globalThis.PdfViewer.open(container, reader, reader.signal, fail, load);
    } catch (error) {
      if (reader.signal.aborted) return;
      if (error instanceof Error && /declined|still unavailable/.test(error.message)) throw error;
      throw new Error("The pinned PDF viewer is unavailable. Check the prerequisite or open the original file.");
    }
  }

  // Controls bind to the same media element that owns the verified stream.
  // Both arrows wrap the same centered digits. Leave the top arc clear
  // for the arrowhead, including its stroke and rounded ends.
  const ten = "M8 12L9.75 10.75V16.75 M12.5 12.5a1.75 1.75 0 0 1 3.5 0V15a1.75 1.75 0 0 1-3.5 0Z";
  const icons = {
    back: "M13.5 1.5L10 4.5 13.5 7.5 M10 4.5H12A9 9 0 1 1 4.21 9 " + ten,
    forward: "M10.5 1.5L14 4.5 10.5 7.5 M14 4.5H12A9 9 0 1 0 19.79 9 " + ten,
    sound: "M3 9H7L12 5V19L7 15H3ZM16 9Q19 12 16 15M19 5Q26 12 19 19",
    muted: "M3 9H7L12 5V19L7 15H3ZM16 10 21 15M21 10 16 15",
    full: "M4 9V4H9M15 4H20V9M20 15V20H15M9 20H4V15",
    exit: "M9 4V9H4M20 9H15V4M15 20V15H20M4 15H9V20"
  };

  function part$1(tag, name, ...children) {
    const node = document.createElement(tag);
    node.className = "ep-" + name;
    node.append(...children);
    return node;
  }

  const svgNamespace = "http://www.w3.org/2000/svg";

  function shape(d, fill) {
    const path = document.createElementNS(svgNamespace, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fill);
    return path;
  }

  // Epix's four facets frame a high-contrast transport symbol. Keep them
  // inside the control so playback never needs an external image request.
  function playbackMark(svg, playing) {
    svg.setAttribute("viewBox", "0 0 72 72");
    svg.classList.add("ep-mark");
    const symbol = playing
      ? "M25 25Q25 23 27 23H31Q33 23 33 25V47Q33 49 31 49H27Q25 49 25 47ZM39 25Q39 23 41 23H45Q47 23 47 25V47Q47 49 45 49H41Q39 49 39 47Z"
      : "M26 24Q26 20.5 29.5 22.5L50 34Q53.5 36 50 38L29.5 49.5Q26 51.5 26 48Z";
    svg.append(
      shape("M16.5 16.5H55.5V55.5H16.5Z", "#060c16"),
      shape("M17 17L31 3Q36 -2 41 3L55 17Z", "#726bef"),
      shape("M55 17L69 31Q74 36 69 41L55 55Z", "#a463ed"),
      shape("M55 55L41 69Q36 74 31 69L17 55Z", "#69e9f5"),
      shape("M17 55L3 41Q-2 36 3 31L17 17Z", "#31bdc6"),
      shape(symbol, "#fff")
    );
  }

  function setIcon(button, name, label) {
    if (button.title === label) return;
    const svg = document.createElementNS(svgNamespace, "svg");
    svg.setAttribute("aria-hidden", "true");
    if (name === "play" || name === "pause") {
      playbackMark(svg, name === "pause");
    } else {
      svg.setAttribute("viewBox", "0 0 24 24");
      const path = shape(icons[name], "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", name === "back" || name === "forward" ? "1.55" : "1.9");
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      svg.append(path);
    }
    button.title = label;
    button.setAttribute("aria-label", label);
    button.replaceChildren(svg);
  }

  function button(name, icon, label, action, signal) {
    const node = part$1("button", name);
    node.type = "button";
    setIcon(node, icon, label);
    node.addEventListener("click", action, {signal});
    return node;
  }

  function range(name, label) {
    const input = part$1("input", name);
    input.type = "range";
    input.min = input.value = "0";
    input.max = "1";
    input.step = "any";
    input.setAttribute("aria-label", label);
    return input;
  }

  function clock(seconds) {
    const total = Math.floor(seconds);
    const pad = value => String(value).padStart(2, "0");
    const minutes = Math.floor(total / 60);
    const prefix = minutes >= 60 ? Math.floor(minutes / 60) + ":" + pad(minutes % 60) : minutes;
    return prefix + ":" + pad(total % 60);
  }

  // A paused Chromium player with metadata alone can read a WebM from the
  // beginning on its first seek. Let it request the cue index first. A
  // fully cached clip may never send another progress event.
  function seekController(player, signal) {
    let target, timer;
    function stop() {
      clearTimeout(timer);
      player.removeEventListener("progress", commit);
      player.removeEventListener("emptied", stop);
      signal.removeEventListener("abort", stop);
      target = undefined;
    }
    function commit() {
      const time = target;
      stop();
      if (!signal.aborted && Number.isFinite(player.duration)) player.currentTime = time;
    }
    function move(time) {
      if (signal.aborted || !Number.isFinite(player.duration)) return;
      const waiting = target !== undefined;
      target = Math.max(0, Math.min(player.duration, time));
      if (waiting) return;
      if (player.tagName !== "VIDEO" || !player.paused || player.played.length ||
          player.preload !== "metadata" || target === 0) return commit();
      signal.addEventListener("abort", stop, {once: true});
      player.addEventListener("progress", commit, {once: true});
      player.addEventListener("emptied", stop, {once: true});
      timer = setTimeout(commit, 750);
      player.preload = "auto";
    }
    return { move, time: () => target ?? player.currentTime };
  }

  function timeline(player, position, signal) {
    const seek = range("seek", "Seek");
    const time = part$1("span", "time");
    let scrubbing = false;
    function paint() {
      const duration = Number.isFinite(player.duration) ? player.duration : 0;
      seek.disabled = duration <= 0;
      seek.max = String(duration || 1);
      if (!scrubbing) seek.value = String(position.time());
      const value = seek.valueAsNumber;
      time.textContent = clock(value) + " / " + (duration ? clock(duration) : "–:––");
      seek.setAttribute("aria-valuetext", time.textContent);
      seek.style.setProperty("--ep-fill", 100 * value / (duration || 1) + "%");
      // A distant seek can leave gaps between buffered ranges.
      const fills = [];
      const ranges = duration ? player.buffered.length : 0;
      for (let i = 0; i < ranges; i++) {
        const start = 100 * player.buffered.start(i) / duration;
        const end = 100 * player.buffered.end(i) / duration;
        fills.push("linear-gradient(90deg, transparent " + start + "%, #899dad " + start +
          "% " + end + "%, transparent " + end + "%)");
      }
      seek.style.setProperty("--ep-buffer", fills.join(",") || "none");
    }

    // Preview the drag locally. Only committing the thumb requests a new range.
    seek.addEventListener("input", () => { scrubbing = true; paint(); }, {signal});
    seek.addEventListener("change", () => {
      scrubbing = false;
      if (!seek.disabled) position.move(seek.valueAsNumber);
      paint();
    }, {signal});
    seek.addEventListener("pointercancel", () => { scrubbing = false; paint(); }, {signal});
    for (const event of ["loadedmetadata", "durationchange", "timeupdate", "progress", "seeked"]) {
      player.addEventListener(event, paint, {signal});
    }
    paint();
    return {seek, time};
  }

  function soundControls(player, signal) {
    const volume = range("volume", "Volume");
    const mute = button("mute", "sound", "Mute", () => {
      if (player.volume === 0) {
        player.volume = 0.5;
        player.muted = false;
      } else player.muted = !player.muted;
    }, signal);
    function update() {
      const silent = player.muted || player.volume === 0;
      setIcon(mute, silent ? "muted" : "sound", silent ? "Unmute" : "Mute");
      volume.value = String(player.muted ? 0 : player.volume);
      const percent = Math.round(volume.valueAsNumber * 100) + "%";
      volume.setAttribute("aria-valuetext", percent);
      volume.style.setProperty("--ep-fill", percent);
    }
    volume.addEventListener("input", () => {
      player.volume = volume.valueAsNumber;
      player.muted = false;
      update();
    }, {signal});
    player.addEventListener("volumechange", update, {signal});
    update();
    return [mute, volume];
  }

  function speedControl(player, signal) {
    const speed = part$1("select", "speed");
    speed.setAttribute("aria-label", "Playback speed");
    speed.title = "Playback speed";
    for (const rate of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
      const option = document.createElement("option");
      option.value = String(rate);
      option.textContent = rate + "×";
      speed.append(option);
    }
    speed.value = String(player.playbackRate);
    speed.addEventListener("change", () => { player.playbackRate = Number(speed.value); }, {signal});
    player.addEventListener("ratechange", () => { speed.value = String(player.playbackRate); }, {signal});
    return speed;
  }

  function fullscreenControl(shell, signal) {
    const full = button("fullscreen", "full", "Full screen", async () => {
      try {
        if (document.fullscreenElement === shell) await document.exitFullscreen();
        else await shell.requestFullscreen();
      } catch {
        // A host may prohibit fullscreen even when the API is present.
        full.hidden = true;
      }
    }, signal);
    document.addEventListener("fullscreenchange", () => {
      const on = document.fullscreenElement === shell;
      setIcon(full, on ? "exit" : "full", on ? "Exit full screen" : "Full screen");
    }, {signal});
    return full;
  }

  function transport(player, position, badge, toggle, signal) {
    const play = button("play", "play", "Play", toggle, signal);
    const back = button("back", "back", "Back 10 seconds", () => {
      position.move(position.time() - 10);
    }, signal);
    const forward = button("forward", "forward", "Forward 10 seconds", () => {
      position.move(position.time() + 10);
    }, signal);
    function update() {
      const paused = player.paused || player.ended;
      setIcon(play, paused ? "play" : "pause", paused ? "Play" : "Pause");
      if (badge) badge.hidden = !paused;
      back.disabled = forward.disabled = !Number.isFinite(player.duration) || player.duration <= 0;
    }
    for (const event of ["play", "pause", "ended", "durationchange", "loadedmetadata"]) {
      player.addEventListener(event, update, {signal});
    }
    update();
    return part$1("span", "transport", back, play, forward);
  }

  // Adapted from DeFlix's EpixPlayer. Scope shortcuts to this toolbar so
  // they cannot intercept typing or control a second player in the feed.
  function shortcuts(controls, player, toggle, signal) {
    controls.addEventListener("keydown", event => {
      if (event.altKey || event.ctrlKey || event.metaKey ||
          event.target.matches("select, .ep-volume")) return;
      switch (event.key) {
        case "k": toggle(); break;
        case "ArrowLeft": case "j": controls.querySelector(".ep-back").click(); break;
        case "ArrowRight": case "l": controls.querySelector(".ep-forward").click(); break;
        case "ArrowUp": player.volume = Math.min(1, player.volume + 0.1); break;
        case "ArrowDown": player.volume = Math.max(0, player.volume - 0.1); break;
        case "m": controls.querySelector(".ep-mute").click(); break;
        case "f": controls.querySelector(".ep-fullscreen")?.click(); break;
        default: return;
      }
      event.preventDefault();
    }, {signal});
  }

  function addControls(shell, player, signal) {
    const stage = shell.querySelector(".ep-stage");
    if (!stage || signal.aborted) return;
    const controller = new AbortController();
    const events = controller.signal;
    const controls = part$1("span", "controls");
    let badge;
    function fallback() {
      controller.abort();
      const pill = controls.querySelector(".ep-transfer-toggle");
      if (pill) controls.after(pill);
      controls.remove();
      badge?.remove();
      player.controls = true;
    }
    function toggle() {
      if (player.paused) player.play().catch(error => {
        if (error.name !== "AbortError" && !events.aborted) fallback();
      });
      else player.pause();
    }
    try {
      const position = seekController(player, events);
      const {seek, time} = timeline(player, position, events);
      const tools = part$1("span", "tools", ...soundControls(player, events), speedControl(player, events));
      if (player.tagName === "VIDEO") {
        badge = button("badge", "play", "Play video", toggle, events);
        player.addEventListener("click", toggle, {signal: events});
        if (document.fullscreenEnabled && shell.requestFullscreen) tools.append(fullscreenControl(shell, events));
        stage.append(badge);
      }
      const keys = transport(player, position, badge, toggle, events);
      controls.append(seek, part$1("span", "toolbar", keys, time, tools));
      shortcuts(controls, player, toggle, events);
      shell.append(controls);
      signal.addEventListener("abort", () => controller.abort(), {once: true});
      player.controls = false;
    } catch {
      fallback();
    }
  }

  // Transfer display adapted from the DeFlix EpixPlayer. The node knows what
  // is stored, while the browser alone knows which times it can play now.
  const colors = {
    h: ["#43d4c6", "Downloaded"], p: ["#258784", "Partial"],
    d: ["#ffc25a", "Downloading"], q: ["#a396ff", "Queued"], ".": ["#435366", "Not yet"]
  };
  const known = n => Number.isFinite(n) && n >= 0;
  const number = n => known(n) ? String(n) : "N/A";
  function bytes(n) {
    if (!known(n)) return "N/A";
    if (n < 1024) return Math.round(n) + " B";
    return n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(2) + " MiB";
  }
  const rate = n => known(n) ? bytes(n) + "/s" : "N/A";
  const secs = n => known(n) ? n.toFixed(1) + " s" : "N/A";

  function bufferAhead(player) {
    const t = player.currentTime;
    for (let i = 0; i < player.buffered.length; i++) {
      if (player.buffered.start(i) <= t && player.buffered.end(i) >= t) return player.buffered.end(i) - t;
    }
    return 0;
  }

  // EpixNet compresses the peer map into at most 100 groups of 16 KiB
  // intervals. Map the actual byte sampled, including the short last group,
  // back to the same cell. A partial cell cannot prove a hole.
  function coverage(snapshot) {
    const {stats, sampledOffset, chunkSize} = snapshot;
    const size = chunkSize ?? snapshot.size;
    if (!Number.isSafeInteger(sampledOffset) || sampledOffset < 0 || sampledOffset >= size ||
        !Array.isArray(stats?.peers)) return "Unknown";
    const groups = Math.ceil(size / 16384);
    const cells = Math.min(100, groups);
    const group = Math.floor(sampledOffset / 16384);
    const cell = Math.ceil((group + 1) * cells / groups) - 1;
    let partial = false, missing = false;
    for (const peer of stats.peers) {
      const {map} = inventory(peer?.availability, snapshot);
      if (map?.length !== cells) continue;
      if (map[cell] === "h") return "Reported available";
      if (map[cell] === ".") missing = true;
      else partial = true;
    }
    if (partial) return "Uncertain";
    return missing ? "No coverage reported" : "Unknown";
  }

  function stall(snapshot) {
    const {stats} = snapshot;
    if (stats?.have_ahead === 0 && coverage(snapshot) === "No coverage reported") {
      return "No recent peer report covers the requested range. Wait for another peer or try a different quality.";
    }
    if (stats?.peers_known === 0 && !stats.peers?.length) {
      return "No peers found for this Xite yet. Waiting for a peer with this file.";
    }
    if (stats?.session?.dialed > 0 && stats.session.connected === 0 && stats.session.age < 90) {
      return "The node could not connect to any of the peers it tried. Check your connection.";
    }
  }

  function health(snapshot, player) {
    const {stats, complete, ahead} = snapshot;
    const need = player.duration > 0 ? snapshot.size * player.playbackRate / player.duration : null;
    const lead = need && known(ahead) ? ahead / need : null;
    const buffer = bufferAhead(player);
    if (complete) return {bars: 4, need, lead, buffer, note: "Fully downloaded. Playback can continue offline."};
    const slow = known(stats?.rate_in) && stats.rate_in < need * 0.9;
    let bars = [3, 8, 15, 30].filter(bound => lead > bound).length;
    if (slow && bars) bars--;
    const warning = buffer < 5 && !stats?.rate_in && stall(snapshot);
    if (warning) return {bars: 0, note: warning, need, lead, buffer};
    let note = "Waiting for more file data.";
    if (bars >= 2) note = "The download is keeping ahead of playback.";
    else if (slow && buffer < 5) note = "The download is slower than playback. The player may pause to buffer.";
    else if (stats?.rate_in > 0) note = "Downloading more of this file.";
    return {bars, note, need, lead, buffer};
  }

  // The canvas stays one physical pixel wide per cell or wider. Position
  // is a time estimate and moves independently of download progress.
  function drawChunks(strip, map, position) {
    const ctx = strip.getContext("2d");
    if (!ctx) return;
    const w = Math.max(strip.clientWidth * 2, map.length);
    if (strip.width !== w) strip.width = w;
    ctx.clearRect(0, 0, w, strip.height);
    const cell = w / map.length;
    const gap = cell >= 6 ? 2 : 0;
    for (let i = 0; i < map.length; i++) {
      ctx.fillStyle = colors[map[i]][0];
      const start = Math.floor(i * cell);
      ctx.fillRect(start, 3, Math.floor((i + 1) * cell) - start - gap, strip.height - 6);
    }
    if (position === undefined) return;
    const tick = Math.max(0, Math.min(w - 4, Math.round(position * w)));
    ctx.fillStyle = "#102635";
    ctx.fillRect(tick - 2, 0, 8, strip.height);
    ctx.fillStyle = "#fff";
    ctx.fillRect(tick, 0, 4, strip.height);
  }

  function legend(container) {
    for (const [color, name] of Object.values(colors)) {
      const label = document.createElement("span");
      const dot = document.createElement("i");
      dot.style.backgroundColor = color;
      label.append(dot, name);
      container.append(label);
    }
  }

  function drawSpark(canvas, history, need) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = Math.max(300, canvas.clientWidth * 2), h = canvas.height;
    if (canvas.width !== w) canvas.width = w;
    ctx.clearRect(0, 0, w, h);
    const peak = Math.max(1, need || 0, ...history);
    const step = w / 90;
    history.forEach((sample, index) => {
      const height = Math.round(sample / peak * (h - 6));
      ctx.fillStyle = sample < need ? colors.d[0] : colors.h[0];
      ctx.fillRect(w - (history.length - index) * step, h - height, Math.max(1, step - 2), height);
    });
    if (!need) return;
    const y = h - Math.round(need / peak * (h - 6));
    ctx.fillStyle = "#abbacc";
    for (let x = 0; x < w; x += 13) ctx.fillRect(x, y, 6, 2);
  }

  function cachePercent(s) {
    if (!s?.served || !known(s.served_cached)) return "N/A";
    return Math.round(100 * s.served_cached / s.served) + "%";
  }

  function rows(snapshot, state, transfer, outRate) {
    const s = snapshot.stats, connection = s?.session;
    const read = s?.readahead;
    const requested = number(s?.requests) + (s?.duplicates ? " (" + number(s.duplicates) + " repeats)" : "");
    const connectionCount = connection?.dialed
      ? number(connection.connected) + " / " + number(connection.dialed) : number(s?.peers_known) + " known";
    return [
      ["On device", bytes(snapshot.have) + " / " + bytes(snapshot.size)],
      ["Player buffer", secs(state.buffer)],
      ["Download", rate(s?.rate_in)], ["Playback needs", rate(state.need)],
      ["Node ahead (est.)", secs(state.lead)], ["To player", rate(outRate)],
      ["In flight", number(s?.inflight)], ["From node cache", cachePercent(s)],
      ["Node requests", requested], ["Failed chunks", number(s?.batch_failures)],
      ["Peer coverage at read", coverage(snapshot)],
      ["Connected / dialed", connectionCount], ["Read ahead", read ? bytes(read.end - read.start) : "Idle"],
      ["Sent to player", bytes(transfer.delivered)], ["Preview requests", number(transfer.reads)],
      ["Node session", secs(s?.elapsed)], ["Preview open", secs((performance.now() - transfer.started) / 1000)]
    ];
  }

  // A legacy Lockr peer advertises the active 1 MiB object, not the movie.
  // Unknown reports never become empty strips or zero-percent claims.
  function inventory(data, {size, index, chunkSize}) {
    const scope = chunkSize ? "chunk " + (index + 1) : "file";
    if (!data || data.size !== (chunkSize ?? size) || !Number.isSafeInteger(data.have) ||
        data.have < 0 || data.have > data.size || !Number.isSafeInteger(data.age) || data.age < 0 || data.age >= 90 ||
        typeof data.map !== "string" || !/^[hp.]{1,100}$/.test(data.map)) {
      return {summary: "Availability unknown"};
    }
    const tenths = Math.floor(1000 * data.have / data.size);
    const percent = data.have && !tenths ? "<0.1" : tenths / 10;
    const age = data.age === 0 ? "just now" : data.age + " s ago";
    const summary = percent + "% of " + scope + " · " + age;
    return {summary, map: data.map, amount: bytes(data.have) + " / " + bytes(data.size)};
  }

  // Never copy endpoint strings, addresses, URLs, auth identifiers or node
  // error text into an embedded page's report or clipboard.
  function peerRows(snapshot) {
    const {stats} = snapshot;
    if (!Array.isArray(stats?.peers)) return [];
    const peers = stats.peers.filter(p => p && typeof p === "object" && !Array.isArray(p));
    peers.sort((a, b) => (known(b.rate) ? b.rate : 0) - (known(a.rate) ? a.rate : 0));
    return peers.map((p, i) => {
      const protocol = ["tcp", "quic", "tor", "i2p", "utp"].includes(p.transport) ? " " + p.transport.toUpperCase() : "";
      const {summary, map, amount} = inventory(p.availability, snapshot);
      const label = "Peer " + (i + 1) + protocol + " · " + summary;
      const values = [rate(p.rate), bytes(p.bytes)];
      if (known(p.last_ms)) values.push(number(p.last_ms) + " ms/chunk");
      if (known(p.requests)) values.push(number(p.requests) + " requests");
      if (p.inflight) values.push(number(p.inflight) + " in flight");
      if (p.failed) values.push(number(p.failed) + " failed");
      return {label, map, amount, details: values.join(" · ")};
    });
  }

  function part(name, tag = "span", label = "") {
    const el = document.createElement(tag);
    el.className = "ep-" + name;
    if (tag === "button") el.type = "button";
    if (label) el.textContent = label;
    return el;
  }

  function chunkLabel(stats) {
    const {map, groups, complete} = stats;
    if (!groups) return complete ? "Downloaded" : "Downloading";
    if (groups > map.length && !complete) return groups + " chunks · " + Math.floor(100 * stats.have / stats.size) + "%";
    const count = complete ? groups : map.split("h").length - 1;
    return count + " / " + groups + (groups === 1 ? " chunk" : " chunks");
  }

  function showPeers(peers, snapshot) {
    const list = peerRows(snapshot);
    peers.replaceChildren(part("list-title", "strong", "Peers · " + list.length));
    if (!list.length) {
      const caption = snapshot.complete ? "No peer needed for playback." : "No active peer data.";
      peers.append(part("peer", "span", caption));
    }
    for (const {label, map, amount, details} of list) {
      const row = part("peer");
      row.append(part("value", "strong", label));
      peers.append(row);
      if (map) {
        const strip = part("peer-map", "canvas");
        strip.height = 18;
        strip.title = amount;
        strip.setAttribute("role", "img");
        strip.setAttribute("aria-label", label + " · " + amount);
        row.append(strip);
        drawChunks(strip, map);
      }
      row.append(part("peer", "span", details));
    }
    return list.map(({label, details}) => label + " · " + details);
  }

  function buildPanel(transfer) {
    const panel = part("transfer-panel");
    panel.hidden = true;
    const key = part("legend");
    legend(key);
    const note = part("verdict");
    const grid = part("metrics");
    const spark = part("spark", "canvas");
    spark.height = 74;
    spark.setAttribute("role", "img");
    spark.setAttribute("aria-label", "Recent download rate. The dashed line is the average playback rate needed.");
    const peers = part("peers");
    const copy = part("copy", "button", "Copy stats");
    const footer = part("footer");
    const scope = part("scope");
    footer.append(scope, copy);
    panel.append(key, note, grid, part("chart-title", "span", "Download history · dashed line shows playback needs"), spark, peers, footer);
    const {signal} = transfer;
    let report, feedback;
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(report);
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Clipboard blocked";
      }
      clearTimeout(feedback);
      if (!signal.aborted) feedback = setTimeout(() => { copy.textContent = "Copy stats"; }, 2500);
    }, {signal});
    signal.addEventListener("abort", () => clearTimeout(feedback), {once: true});

    function update(snapshot, state, history, rate) {
      note.textContent = state.note;
      const values = rows(snapshot, state, transfer, rate);
      grid.replaceChildren(...values.map(([name, value]) => {
        const item = part("metric");
        item.append(part("label", "span", name), part("value", "b", value));
        return item;
      }));
      const list = showPeers(peers, snapshot);
      const scopeText = transfer.objects ? "Node stats for chunk " + (snapshot.index + 1) + ". " : "";
      scope.textContent = scopeText + (snapshot.stats?.last_error ? "Last transfer reported an error. " : "") +
        "File data is checked against signed hashes.";
      drawSpark(spark, history, state.need);
      report = [state.note, chunkLabel(snapshot), scopeText, ...values.map(row => row.join("  ")), ...list].join("\n");
    }
    return {panel, update};
  }

  function buildDisplay(shell, transfer) {
    const strip = part("chunks", "canvas");
    strip.height = 28;
    strip.setAttribute("role", "img");
    const bars = part("signal");
    bars.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 4; i++) bars.append(document.createElement("i"));
    const text = part("summary");
    const label = part("state");
    const toggle = part("transfer-toggle", "button");
    toggle.append(bars, label);
    toggle.setAttribute("aria-expanded", "false");
    const tools = shell.querySelector(".ep-tools");
    if (tools) tools.prepend(toggle);
    else shell.append(toggle);
    const details = buildPanel(transfer);
    const close = part("close-transfer", "button", "×");
    close.setAttribute("aria-label", "Close transfer details");
    const heading = part("transfer-heading");
    heading.append(part("list-title", "strong", "Transfer"), text, close);
    details.panel.classList.add("ep-transfer");
    details.panel.prepend(heading, strip);
    shell.append(details.panel);
    return {strip, bars, text, toggle, label, close, ...details};
  }

  function playbackState(player) {
    if (player.ended) return "Ended";
    if (player.seeking) return "Seeking";
    if (!player.readyState) return "Loading";
    if (player.paused) return "Ready";
    if (player.readyState < 3) return "Buffering";
    return "Playing";
  }

  function setSummary(ui, snapshot, state, player) {
    const status = playbackState(player);
    if (ui.label.textContent !== status) {
      ui.label.textContent = status;
      ui.toggle.setAttribute("aria-label", status + ". Transfer details");
    }
    ui.toggle.title = "Transfer details · " + state.note;
    ui.toggle.classList.toggle("waiting", status === "Buffering" || status === "Loading");
    for (let i = 0; i < 4; i++) ui.bars.children[i].classList.toggle("lit", i < state.bars);
    if (ui.panel.hidden) return;
    const summary = chunkLabel(snapshot) + " · " + bytes(snapshot.have);
    if (ui.text.textContent !== summary) ui.text.textContent = summary;
    const title = snapshot.complete ? "Downloaded" : "On device";
    ui.strip.setAttribute("aria-label", title + " " + summary);
    ui.strip.title = title + " " + bytes(snapshot.have) + " / " + bytes(snapshot.size);
  }

  const selection = new WeakMap();

  function switchTransfer(player, transfer) {
    selection.get(player)?.(transfer);
  }

  function observe(shell, player, transfer) {
    const ui = buildDisplay(shell, transfer);
    const {signal} = transfer;
    const history = [];
    const offset = () => playbackOffset(player, transfer.size);
    let lastSample = performance.now(), previous = 0, rate = 0, timer, redraw;
    let visible = true;
    function paint() {
      if (signal.aborted || document.hidden || !visible) return;
      const snapshot = transfer.snapshot(offset());
      const state = health(snapshot, player);
      setSummary(ui, snapshot, state, player);
      if (ui.panel.hidden) return;
      drawChunks(ui.strip, snapshot.map, offset() / transfer.size);
      ui.update(snapshot, state, history, rate);
    }

    // At most one request runs at once. A fully cached, collapsed player
    // needs no network status loop. Reading stats never asks for more data.
    function stopTimer() {
      clearTimeout(timer);
      timer = undefined;
    }
    async function poll() {
      stopTimer();
      if (signal.aborted || !visible || document.hidden || transfer.sampling) return;
      const sampled = transfer;
      await sampled.sample(offset);
      if (sampled !== transfer || signal.aborted || !visible || document.hidden) return;
      const now = performance.now();
      if (now - lastSample >= 900) {
        rate = (transfer.delivered - previous) * 1000 / (now - lastSample);
        lastSample = now;
        previous = transfer.delivered;
        history.push(transfer.snapshot(offset()).stats?.rate_in || 0);
        if (history.length > 90) history.shift();
      }
      paint();
      if (!ui.panel.hidden || (!transfer.complete && (!player.paused || transfer.loading !== undefined))) {
        timer = setTimeout(poll, 1000);
      }
    }

    function disclose(open) {
      ui.panel.hidden = !open;
      ui.toggle.setAttribute("aria-expanded", String(open));
      if (open) {
        paint();
        void poll();
      } else {
        if (transfer.complete) stopTimer();
        ui.toggle.focus({preventScroll: true});
      }
    }
    ui.toggle.addEventListener("click", () => disclose(ui.panel.hidden), {signal});
    ui.close.addEventListener("click", () => disclose(false), {signal});
    shell.addEventListener("keydown", event => {
      if (event.key === "Escape" && !ui.panel.hidden) disclose(false);
    }, {signal});
    function resume() {
      paint();
      if (!transfer.complete || !ui.panel.hidden || transfer.sampledIndex === undefined) void poll();
    }
    function repaint() {
      cancelAnimationFrame(redraw);
      redraw = requestAnimationFrame(paint);
    }
    function changed() {
      repaint();
      if (transfer.loading !== undefined && !transfer.complete && !timer) void poll();
    }
    const original = transfer;
    transfer.changed = changed;
    selection.set(player, next => {
      stopTimer();
      transfer.changed = () => {};
      transfer = next ?? original;
      transfer.changed = changed;
      history.length = 0;
      lastSample = performance.now();
      previous = transfer.delivered;
      rate = 0;
      resume();
    });
    for (const name of ["timeupdate", "seeking", "waiting", "playing", "ended"]) {
      player.addEventListener(name, repaint, {signal});
    }
    for (const name of ["loadedmetadata", "seeked", "play", "pause", "ratechange"]) {
      player.addEventListener(name, resume, {signal});
    }
    document.addEventListener("visibilitychange", resume, {signal});
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(repaint) : null;
    resize?.observe(ui.strip);
    const visibility = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
      visible = entries.at(-1).isIntersecting;
      if (visible) resume();
    }) : null;
    visibility?.observe(shell);
    signal.addEventListener("abort", () => {
      stopTimer();
      cancelAnimationFrame(redraw);
      resize?.disconnect();
      visibility?.disconnect();
      selection.delete(player);
      transfer.changed = () => {};
    }, {once: true});
    resume();
  }

  function mountPlayback(container, type, transfer) {
    const shell = part("shell");
    shell.className = "epix-playback";
    const stage = part("stage");
    const player = document.createElement(type.split("/")[0]);
    player.controls = true;
    player.preload = "metadata";
    player.playsInline = true;
    stage.append(player);
    shell.append(stage);
    container.replaceChildren(shell);
    addControls(shell, player, transfer.signal);
    observe(shell, player, transfer);
    return player;
  }

  // Install only for isolated Xite origins and only on a requested preview.
  const script = globalThis.location?.href && new URL("./lockr-worker.js", location.href);
  const channel = "epix-files/preview/1";
  const local = /^(?:epix-(epix1[a-z0-9]{38})|(epix1[a-z0-9]{58}))\.localhost$/.exec(globalThis.location?.hostname || "");
  const isolated = validAddress => (local && validAddress(local[1] || local[2])) ||
    /^[a-z0-9-]+\.content\.epix$/.test(globalThis.location?.hostname || "");

  async function controlPage() {
    const workers = navigator.serviceWorker;
    await workers.register(script, { updateViaCache: "none" });
    if (workers.controller?.scriptURL === script.href) return;
    await new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        workers.removeEventListener("controllerchange", finish);
        if (workers.controller?.scriptURL === script.href) resolve();
        else reject(new Error("Could not start streaming. Reopen this page and try again."));
      }
      const timer = setTimeout(finish, 10000);
      workers.addEventListener("controllerchange", finish);
    });
  }

  async function controlDownload(validAddress) {
    if (!isolated(validAddress) || !isSecureContext || self.origin !== location.origin || !navigator.serviceWorker) {
      throw new Error("For this large download, use an isolated EpixNet tab.");
    }
    await controlPage();
  }

  function bufferedAhead(player) {
    if (!(player instanceof HTMLMediaElement) || player.seeking || player.readyState < 3) return 0;
    const { buffered, currentTime } = player;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) {
        return buffered.end(i) - currentTime;
      }
    }
    return 0;
  }

  // Leave room for an initial seek or a video index. Further reads wait
  // for playback when the player has more than twenty seconds buffered.
  async function waitForPlayback(player, port, closed) {
    let nextPing = performance.now() + 15000;
    while (!closed() && bufferedAhead(player) > 20) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (!closed() && performance.now() >= nextPing) {
        port.postMessage("buffered");
        nextPing = performance.now() + 15000;
      }
    }
  }

  async function answer(event, reader, player, token, fail) {
    if (event.data?.channel !== channel || event.origin !== location.origin ||
        event.source !== navigator.serviceWorker.controller || event.source?.scriptURL !== script.href) return;
    const port = event.ports[0];
    if (!port || event.data.token !== token) return;
    let cancelled = false;
    const closed = () => cancelled || reader.signal.aborted;
    port.onmessage = () => { cancelled = true; };
    try {
      if (closed()) return port.postMessage(null);
      const range = event.data.range;
      if (!range) return port.postMessage({ size: reader.size, type: reader.type });
      if (!range.first) await waitForPlayback(player, port, closed);
      if (closed()) return port.postMessage(null);
      const bytes = await reader.read(range.start, range.end);
      if (closed()) return port.postMessage(null);
      port.postMessage(bytes, [bytes.buffer]);
    } catch (error) {
      port.postMessage(null);
      if (!closed()) fail(error);
    } finally {
      port.close();
    }
  }

  // Small files also work in opaque frames without a service worker.
  async function localUrl(reader) {
    const MiB = 1024 * 1024;
    if (reader.size > 16 * MiB) throw new Error("For this large preview, use an isolated EpixNet tab.");
    const parts = [];
    for (let offset = 0; offset < reader.size; offset += MiB) {
      parts.push(await reader.read(offset, Math.min(offset + MiB, reader.size)));
    }
    reader.signal.throwIfAborted();
    const url = URL.createObjectURL(new Blob(parts, { type: reader.type }));
    reader.signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
    return url;
  }

  async function source(reader, player, fail, validAddress) {
    if (!isolated(validAddress) || !isSecureContext || self.origin !== location.origin || !navigator.serviceWorker) {
      return localUrl(reader);
    }
    try {
      await controlPage();
    } catch {
      // A browser policy may disable registration even on an isolated host.
      return localUrl(reader);
    }
    reader.signal.throwIfAborted();
    const token = crypto.randomUUID().replaceAll("-", "");
    const respond = event => answer(event, reader, player, token, fail);
    navigator.serviceWorker.addEventListener("message", respond, { signal: reader.signal });
    return new URL(".epix-preview/" + token, location.href).href;
  }

  function playback(reader, player, container, validAddress, onError) {
    const options = document.createElement("span");
    options.className = "ep-track-options";
    const notice = document.createElement("span");
    notice.className = "ep-track-notice";
    notice.setAttribute("role", "status");
    if (reader.playback) {
      const shell = container.querySelector(".epix-playback");
      shell.append(options, notice);
    }
    const sources = reader.playback?.sources.map(choice => ({
      label: choice.label,
      async open(signal, fail) {
        if (!player.canPlayType(choice.type)) throw new Error("Unsupported codec");
        let transfer;
        const file = await choice.open(signal, (_, monitor) => { transfer = monitor; });
        const src = await source(file, player, fail, validAddress);
        return {src, transfer};
      }
    }));
    return attach({
      player, container: options, signal: reader.signal, captions: reader.playback?.captions, sources,
      onSource: file => switchTransfer(player, file.transfer),
      onStatus: text => { notice.textContent = text; },
      onError
    });
  }

  async function showFile(reader, container, status, fail, {pdfViewer, validAddress, frame, media}) {
    if (reader.type === "application/pdf") {
      return openPdf(container, reader, status, fail, pdfViewer, frame);
    }
    const image = reader.type.startsWith("image/");
    const player = media || document.createElement("img");
    player.className = "lockr-media";
    if (image) {
      player.onerror = () => fail(new Error("Cannot preview this file. Check the format or try again."));
      player.alt = reader.name;
      player.onload = () => { status.textContent = ""; };
    } else {
      player.setAttribute("aria-label", reader.name);
      player.onwaiting = () => { status.textContent = "Buffering…"; };
      player.onplaying = player.onloadedmetadata = () => { status.textContent = ""; };
    }
    if (image) container.replaceChildren(player);
    reader.signal.addEventListener("abort", () => {
      player.onerror = null;
      player.removeAttribute("src");
      if (!image) player.load();
    }, { once: true });
    let session;
    const report = error => (session?.fail ?? fail)(error);
    const url = await source(reader, player, report, validAddress);
    reader.signal.throwIfAborted();
    player.src = url;
    if (!image) session = playback(reader, player, container, validAddress, fail);
  }

  function saveArchive(reader, status, validAddress) {
    // Even when a catalog supplied a MIME type, only save a ZIP as .zip.
    const name = (reader.name.replace(/\.zip$/i, "").trim() || "download") + ".zip";
    return saveFile({
      reader, name, controlPage: () => controlDownload(validAddress),
      progress(done, total) {
        status.textContent = "Downloading… " + Math.floor(100 * done / total) + "%";
      }
    });
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function lockrLink(local, label) {
    const link = element("a", "lockr-link", label);
    link.href = local;
    link.target = "_top";
    return link;
  }

  function control(name, label) {
    const node = element("button", name);
    node.type = "button";
    node.setAttribute("aria-label", label);
    node.title = label;
    return node;
  }

  // Keep the source selectable, including in clients where the clipboard
  // is unavailable. The disclosure uses ordinary tab order for its link.
  function sourceDetails(file, frame) {
    const options = element("span", "lockr-options");
    const more = control("lockr-more", "File details");
    const menu = element("span", "lockr-menu");
    menu.tabIndex = -1;
    const name = element("strong", "lockr-filename", file.filename);
    const address = element("span", "lockr-address", file.address);
    menu.append(name, address);
    // Only a Lockr share carries a catalog ID. A signed Xite path or user
    // slot belongs to its own source and cannot identify a Lockr entry.
    const route = file.watch ? "?Watch/" + file.watch : "";
    const target = "epix://" + file.address + "/" + (file.id ? "?file=" + file.id : route);
    const local = frame.localUrl?.(target);
    if (local) {
      menu.append(lockrLink(local, file.id ? "Open source lockr" : "Open source Xite"));
    }
    options.append(more, menu);
    function show(open) {
      menu.hidden = !open;
      more.setAttribute("aria-expanded", String(open));
    }
    show(false);
    more.addEventListener("click", event => {
      event.stopPropagation();
      more.focus({preventScroll: true});
      show(menu.hidden);
    });
    options.addEventListener("focusout", event => {
      if (!options.contains(event.relatedTarget)) show(false);
    });
    options.addEventListener("keydown", event => {
      if (event.key !== "Escape" || menu.hidden) return;
      event.stopPropagation();
      show(false);
      more.focus({preventScroll: true});
    });
    return {options, menu, name, hide: () => show(false)};
  }

  function describe(view, file, filenameHint) {
    view.kind = file.id && !file.name && filenameHint ? fileKind({name: filenameHint}) : fileKind(file);
    // Before a grant the card may only have an opaque ID. Never look up
    // metadata just to decide whether to offer the menu action.
    view.canThumbnail = file.id ? ["file", "image", "video"].includes(view.kind) : !!file.thumbnail;
    view.type.replaceChildren(fileIcon(view.kind));
    const name = file.name || file.filename;
    if (name) {
      if (!view.custom) view.title.textContent = name;
      view.source.name.textContent = name;
    }
  }

  function reset(view) {
    view.viewer.replaceChildren();
    view.source.hide();
    view.downloads = null;
    view.poster = null;
    view.loadingThumbnail = false;
    if (view.canThumbnail) {
      view.thumbnail.textContent = "Show thumbnail";
      view.source.menu.append(view.thumbnail);
    } else {
      view.thumbnail?.remove();
    }
    view.button.setAttribute("aria-expanded", "false");
    const archive = view.kind === "archive";
    const label = archive ? "Download" : "Show";
    view.button.setAttribute("aria-label", label);
    view.button.title = label;
    view.button.replaceChildren(fileIcon(archive ? "download" : "show"), label);
    view.status.textContent = "";
  }

  function expand(view) {
    view.thumbnail?.remove();
    let action = view.kind === "archive" ? "Cancel download" : "Close preview";
    if (view.downloads?.length) action = "Close preview and remove local download";
    view.button.setAttribute("aria-expanded", "true");
    view.button.setAttribute("aria-label", action);
    view.button.title = action;
    view.button.textContent = "";
  }

  function imageUrl(blob, signal) {
    const url = URL.createObjectURL(blob);
    signal.addEventListener("abort", () => URL.revokeObjectURL(url), {once: true});
    return url;
  }

  // The node owns confirmation and checks the signed revision again. Never
  // use authoring commands or fall back to deleting an unverified path.
  async function removeDownload(view, frame, downloads) {
    view.button.disabled = true;
    try {
      const files = downloads.map(({path, sha512}) => ({
        inner_path: "cors-" + view.address + "/" + path, sha512
      }));
      const result = await frame.cmd("fileRemoveLocal", {files});
      if (!Number.isSafeInteger(result?.removed) || result.removed < 0) throw new Error("Unavailable");
    } catch {
      view.status.textContent = "Preview closed. EpixNet could not remove the local download.";
    } finally {
      view.button.disabled = false;
    }
  }

  // Every client owns its preview and abort controller. Creating one never
  // modifies the page or opens a connection to another Xite.
  function createViewer(files, getFrame, inlineImage, pdfViewer, links) {
    const pending = new WeakMap();
    const active = new Set();
    let visibility, manual, removals;

    // A card may belong to a long feed or a hidden editor. Only visible cards
    // can attempt a local preview, and an explicit click always takes priority.
    function watch(view) {
      if (typeof IntersectionObserver !== "function") return;
      visibility ??= new IntersectionObserver(entries => {
        for (const entry of entries) {
          const candidate = pending.get(entry.target);
          if (!candidate || !entry.isIntersecting) continue;
          unwatch(candidate);
          if (entry.target.isConnected) void open(candidate, true);
        }
      });
      pending.set(view.panel, view);
      visibility.observe(view.panel);
    }

    function unwatch(view) {
      if (pending.delete(view.panel)) visibility.unobserve(view.panel);
    }

    // The host supplies any inline image policy and its lazy image loader.
    function picture(href, caption, manual) {
      if (manual) {
        const show = element("button", "button button-small lockr-show", "Show image");
        show.type = "button";
        show.addEventListener("click", () => show.replaceWith(picture(href, caption)));
        return show;
      }
      const image = element("img", "lockr-picture lockr-media");
      const name = href.split("/").at(-2);
      image.alt = caption && caption !== href ? caption : "Image for " + name;
      image.width = image.height = 256;
      image.addEventListener("error", () => {
        const retry = element("button", "image-retry", "Image unavailable. Retry");
        retry.type = "button";
        retry.addEventListener("click", () => retry.replaceWith(picture(href, caption)));
        image.replaceWith(retry);
      }, { once: true });
      inlineImage.bind(image, href, 256, {frame: getFrame()});
      return image;
    }

    function card(href, caption, manualPictures, filenameHint) {
      if (passwordShare(links, href)) {
        const local = getFrame().localUrl?.(href);
        const label = caption?.trim() && files.portableText(caption) !== href
          ? caption : "Open password-protected file in Lockr";
        return local ? lockrLink(local, label) : null;
      }
      if (files.isPicture(href)) return picture(href, caption, manualPictures);
      const file = files.parse(href);
      if (!file) return null;
      const panel = element("span", "lockr-card");
      const custom = caption?.trim() && files.portableText(caption) !== href;
      const label = custom ? caption : file.filename || file.watch || "Epix Lockr file";
      const title = element("strong", "lockr-title", label);
      const source = sourceDetails(file, getFrame());
      const header = element("span", "lockr-header");
      const actions = element("span", "lockr-actions");
      const type = element("span", "lockr-type");
      const heading = element("span", "lockr-heading");
      heading.append(type, title);
      const button = control("button button-small lockr-toggle", "Show");
      actions.append(source.options, button);
      header.append(heading, actions);
      const status = element("output", "lockr-status");
      const viewer = element("span", "lockr-viewer");
      panel.append(header, status, viewer);
      const view = {panel, type, title, button, status, viewer, href, source, custom, address: file.address};
      if (file.id) {
        view.thumbnail = element("button", "lockr-thumbnail-toggle");
        view.thumbnail.type = "button";
        view.thumbnail.addEventListener("click", () => toggleThumbnail(view));
      }
      // A Markdown link title can suggest the initial icon and action. The
      // signed catalog still decides what a click can display or download.
      describe(view, file, filenameHint);
      reset(view);
      button.addEventListener("click", () => toggle(view));
      if (!manualPictures && (file.id || view.kind !== "archive")) watch(view);
      return panel;
    }

    function stop(view) {
      if (!active.delete(view)) return;
      if (manual === view) manual = null;
      view.controller.abort();
      reset(view);
      if (!active.size) {
        removals.disconnect();
        window.removeEventListener("pagehide", close);
      }
    }

    function close() {
      for (const view of active) stop(view);
    }

    function start(view) {
      if (!active.size) {
        removals ??= new MutationObserver(() => {
          for (const entry of active) if (!entry.panel.isConnected) stop(entry);
        });
        removals.observe(document.body, { childList: true, subtree: true });
        window.addEventListener("pagehide", close, {once: true});
      }
      active.add(view);
      view.controller = new AbortController();
      return view.controller.signal;
    }

    function toggle(view) {
      unwatch(view);
      if (!view.panel.isConnected || view.button.disabled) return;
      const expanded = view.button.getAttribute("aria-expanded") === "true";
      const downloads = view.downloads;
      const poster = view.poster;
      stop(view);
      view.source.hide();
      // Only the explicit close button requests removal. Navigation, errors,
      // switching previews and DOM cleanup just release the active reader.
      if (expanded) {
        if (downloads?.length) void removeDownload(view, getFrame(), downloads);
        return;
      }
      if (manual) stop(manual);
      manual = view;
      void open(view, false, poster);
    }

    async function toggleThumbnail(view) {
      if (!view.panel.isConnected || view.button.getAttribute("aria-expanded") === "true") return;
      unwatch(view);
      const hide = view.loadingThumbnail || view.poster;
      stop(view);
      view.source.hide();
      view.button.focus({preventScroll: true});
      if (hide) return;
      const signal = start(view);
      view.loadingThumbnail = true;
      view.thumbnail.textContent = "Cancel thumbnail";
      view.status.textContent = "Loading thumbnail…";
      try {
        const poster = await files.thumbnail(view.href, signal);
        signal.throwIfAborted();
        const image = element("img", "lockr-thumbnail");
        image.alt = "Thumbnail of " + view.title.textContent;
        image.src = imageUrl(poster.blob, signal);
        await image.decode();
        signal.throwIfAborted();
        view.viewer.replaceChildren(image);
        view.status.textContent = "";
        view.poster = poster;
        view.loadingThumbnail = false;
        view.thumbnail.textContent = "Hide thumbnail";
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof EncryptedFile) view.canThumbnail = false;
        stop(view);
        view.status.textContent = "No public thumbnail is available. You can still open the file.";
      }
    }

    async function open(view, localOnly, poster) {
      const signal = start(view);
      const downloading = !localOnly && view.kind === "archive";
      if (!localOnly) {
        expand(view);
        view.status.textContent = "Checking access…";
      }
      function fail(error) {
        if (signal.aborted) return;
        if (error instanceof EncryptedFile) view.canThumbnail = false;
        stop(view);
        // Missing bytes, a revoked grant or a missing viewer leave the ordinary
        // preview action in place. Only a user action may prompt or download.
        if (!localOnly) {
          const local = error instanceof EncryptedFile && getFrame().localUrl?.(view.href);
          if (local) {
            view.status.replaceChildren("This file is encrypted. ", lockrLink(local, "Open in Lockr"));
            return;
          }
          view.status.textContent = error instanceof Error && !(error instanceof SyntaxError)
            ? error.message : "Could not load this file. Check your connection or open the source Xite.";
        }
      }
      try {
        let player;
        const file = await openFile(links, getFrame(), view.href, signal, localOnly, (type, transfer) => {
          expand(view);
          view.status.textContent = "";
          player = mountPlayback(view.viewer, type, transfer);
          if (poster && type.startsWith("video/")) player.poster = imageUrl(poster.blob, signal);
        }, details => {
          // Opaque Lockr links reveal their type only after catalog verification.
          // An explicit Download is required even when all bytes are cached.
          describe(view, details);
          if (poster?.sha512 !== details.thumbnail?.sha512) poster = null;
          return downloading === (view.kind === "archive");
        });
        signal.throwIfAborted();
        if (!file) return stop(view);
        if (fileKind(file) === "archive") {
          if (downloading) await saveArchive(file, view.status, links.validAddress);
          if (!signal.aborted) stop(view);
          return;
        }
        view.downloads = file.downloads;
        expand(view);
        view.status.textContent = "Opening preview…";
        await showFile(file, view.viewer, view.status, fail, {
          pdfViewer, validAddress: links.validAddress, frame: getFrame(), media: player
        });
      } catch (error) {
        fail(error);
      }
    }

    // Match whole pasted links only. Leave code samples, query strings and
    // surrounding punctuation untouched. Never rewrite attributes as HTML.
    function replaceLinks(node, manualPictures) {
      const text = files.portableText(node.data);
      // Let the two canonical parsers decide which complete tokens are valid.
      const pattern = /(?<![^\s([{"'“])epix:\/\/\S{1,384}(?=\s|$)/g;
      let start = 0;
      const pieces = [];
      for (const match of text.matchAll(pattern)) {
        const href = trimLinkPunctuation(match[0]);
        const panel = card(href, null, manualPictures);
        if (!panel) continue;
        pieces.push(text.slice(start, match.index), panel);
        start = match.index + href.length;
      }
      if (pieces.length) node.replaceWith(...pieces, text.slice(start));
    }

    function mount(body, { manualPictures = false } = {}) {
      if (!body) return;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (/(?:epix|https?):\/\//i.test(node.data) && !node.parentElement.closest("a, pre, code, textarea, script, style, [contenteditable], .lockr-card")) nodes.push(node);
      }
      nodes.forEach(node => replaceLinks(node, manualPictures));
      for (const link of body.querySelectorAll("a[href]")) {
        if (link.closest("pre, code, [contenteditable], .lockr-card")) continue;
        const panel = card(files.portableText(link.getAttribute("href")), link.textContent, manualPictures, link.getAttribute("title"));
        if (panel) link.replaceWith(panel);
      }
    }

    function closeIn(body) {
      for (const panel of body.querySelectorAll?.(".lockr-card") || []) {
        const view = pending.get(panel);
        if (view) unwatch(view);
      }
      for (const view of active) if (body.contains(view.panel)) stop(view);
    }
    return { mount, close, closeIn };
  }

  // Standalone integration for any EpixFrame client. Pass the frame directly
  // or supply a lazy getter if the scripts run before the app is constructed.
  function create({ frame, links = globalThis.EpixFrame?.links, inlineImage, pdfViewer } = {}) {
    if (!frame || !links?.parsePublicFile) throw new TypeError("Expected a frame and EpixFrame.links");
    const getFrame = typeof frame === "function" ? frame : () => frame;
    const parse = href => parseFile(links, href);
    const accepts = href => !!parse(href);
    const portable = href => accepts(href) || passwordShare(links, href);
    const files = {
      parse,
      accepts,
      acceptsLink: portable,
      reference(address, path, sha512) {
        const url = "epix://" + address + "/" + path + "?sha512=" + sha512;
        const link = parse(url);
        if (!link || link.address !== address || link.sha512 !== sha512) return null;
        return url;
      },
      isPicture(href) {
        return !!inlineImage && !!links.parsePublicFile(href) && inlineImage.accepts(href);
      },
      portableText(text, start, end) {
        return links.portableText(text, portable, start, end);
      },
      portablePaste(value, start, end, pasted) {
        return links.portablePaste(value, start, end, pasted, portable);
      },
      installPaste(root, selector) {
        return links.installPaste(root, portable, selector);
      },
      openLocal(href, signal = new AbortController().signal) {
        return openFile(links, getFrame(), href, signal, true);
      },
      thumbnail(href, signal = new AbortController().signal) {
        return openThumbnail(links, getFrame(), href, signal);
      },
      open(href, signal = new AbortController().signal) {
        return openFile(links, getFrame(), href, signal, false);
      }
    };
    return Object.assign(files, createViewer(files, getFrame, inlineImage, pdfViewer, links),
      createAttachments(getFrame, links, pdfViewer?.address));
  }

  exports.create = create;

}));
