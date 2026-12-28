// Public Lockr v1 files. The reader never mounts the source xite or runs its
// scripts. The only cross-xite paths are the two manifests and the selected
// object's numbered chunks.
const LockrFile = (() => {
  "use strict";
  const MiB = 1024 * 1024;
  const catalogPath = "data/catalog.json";
  const fileId = /^[a-f0-9]{32}$/;
  const extensions = new Map(Object.entries({
    webm: "video/webm", mp4: "video/mp4", ogv: "video/ogg", mov: "video/quicktime",
    webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", avif: "image/avif",
    mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
    wav: "audio/wav", flac: "audio/flac", weba: "audio/webm", aac: "audio/aac", pdf: "application/pdf"
  }));
  const mediaTypes = new Set(extensions.values());
  const aliases = new Map([["audio/mp3", "audio/mpeg"], ["audio/x-m4a", "audio/mp4"],
    ["audio/x-wav", "audio/wav"], ["audio/x-flac", "audio/flac"], ["audio/x-aac", "audio/aac"]]);

  // Same canonical Bech32 and Bech32m address checks as EpixPost.
  function validAddress(value) {
    const hybrid = value.length === 63;
    if ((!hybrid && value.length !== 43) || !value.startsWith("epix1")) return false;
    const words = [3, 3, 3, 3, 0, 5, 16, 9, 24];
    for (const letter of value.slice(5)) {
      const word = "qpzry9x8gf2tvdw0s3jn54khce6mua7l".indexOf(letter);
      if (word < 0) return false;
      words.push(word);
    }
    if (hybrid && (words.at(-7) & 15)) return false;
    return polymod(words) === (hybrid ? 0x2bc830a3 : 1);
  }

  function polymod(words) {
    const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let checksum = 1;
    for (const word of words) {
      const top = checksum >>> 25;
      checksum = ((checksum & 0x1ffffff) << 5) ^ word;
      for (const [bit, generator] of generators.entries()) {
        if ((top >>> bit) & 1) checksum ^= generator;
      }
    }
    return checksum;
  }

  function parse(href) {
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?file=([0-9a-f]{32})$/.exec(href);
    if (!match || !validAddress(match[1])) return null;
    return { address: match[1], id: match[2] };
  }

  function isPicture(href) {
    return typeof EpixAvatar !== "undefined" && EpixAvatar.isProfilePicture(href);
  }

  // Match the original path, before a URL parser can collapse dot segments.
  // A local web address alone is never enough to identify a Lockr file.
  function portableUrl(href) {
    const web = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/.*)$/i.exec(href);
    if (!web || (web[2] && (+web[2] < 1 || +web[2] > 65535))) return null;
    const host = web[1].toLowerCase();
    let target;
    if (["127.0.0.1", "localhost", "[::1]"].includes(host)) {
      target = web[3].slice(1);
    } else {
      const alias = /^(epix1[a-z0-9]+)\.(?:content\.)?epix$/.exec(host);
      const local = /^(epix1[a-z0-9]{58})\.localhost$/.exec(host);
      const legacy = /^epix-(epix1[a-z0-9]{38})\.localhost$/.exec(host);
      const address = (alias || local || legacy)?.[1];
      if (!address) return null;
      target = address + web[3];
    }
    const ref = "epix://" + target;
    return isPicture(ref) || parse(ref) ? ref : null;
  }

  // Track Markdown code even outside the pasted selection. All offsets are
  // in the original draft so multiple replacements do not shift the range.
  function portableText(text, start = 0, end = text.length) {
    if (!/https?:\/\//i.test(text)) return text;
    let fence = "";
    return text.replace(/^.*$/gm, (line, offset) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
        return line;
      }
      if (marker) {
        fence = marker[1];
        return line;
      }
      if (/^(?: {4}|\t)/.test(line) || offset + line.length <= start || offset >= end) return line;
      let code = 0;
      const tokens = /`+|(?<![^\s([{"'“<])https?:\/\/[^\s<>"'`]+/gi;
      return line.replace(tokens, (token, index) => {
        if (token[0] === "`") {
          if (!code || code === token.length) code = code ? 0 : token.length;
          return token;
        }
        if (code || offset + index < start || token.length > 384) return token;
        const href = token.replace(/[.,!;:?)\]}”]+$/, "");
        if (offset + index + href.length > end) return token;
        const ref = portableUrl(href);
        return ref ? ref + token.slice(href.length) : token;
      });
    });
  }

  function mediaType({ type, name }) {
    if (mediaTypes.has(type)) return type;
    if (type && type !== "application/octet-stream") return aliases.get(type);
    return extensions.get(/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase());
  }

  function check(ok, message = "This Lockr's file information is invalid.") {
    if (!ok) throw new Error(message);
  }

  function declaration(info, maximum) {
    check(Number.isSafeInteger(info?.size) && info.size > 0 && info.size <= maximum);
    check(typeof info.sha512 === "string" && /^[a-f0-9]{64}$/.test(info.sha512));
    return info;
  }

  // fileNeed verifies the node's current version. Also compare each response
  // to the same snapshot, so a sync cannot mix versions during playback.
  async function verified(request, path, info, binary) {
    check(await request("fileNeed", { inner_path: path, max_bytes: info.size }) === "ok", "This file is unavailable.");
    const result = await request("fileGet", {
      inner_path: path, required: false, format: binary ? "base64" : "text", max_bytes: info.size
    });
    check(typeof result === "string", "The file has not arrived. Try again.");
    const expected = binary ? 4 * Math.ceil(info.size / 3) : info.size;
    check(result.length <= expected);
    const bytes = binary ? Uint8Array.from(atob(result), c => c.codePointAt(0)) : new TextEncoder().encode(result);
    check(bytes.length === info.size && ethers.sha512(bytes).slice(2, 66) === info.sha512,
      "The file changed or is incomplete. Close and reopen the preview.");
    return binary ? bytes : JSON.parse(result);
  }

  function selected(catalog, id) {
    check(catalog?.version === 1 && Array.isArray(catalog.files) && catalog.files.length <= 4096);
    const files = catalog.files.filter(file => file?.id === id);
    check(files.length === 1, "This file is no longer available.");
    const entry = files[0];
    check(!Object.hasOwn(entry, "envelope") && !Object.hasOwn(entry, "sealed"),
      "This file is encrypted. Open it in Lockr to unlock it.");
    check(typeof entry.name === "string" && entry.name.length > 0 && entry.name.length <= 255 &&
      !/[\\/\p{Cc}\p{Cf}]/u.test(entry.name));
    check(Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= 256 * MiB);
    const object = entry.object ?? id;
    check(typeof object === "string" && fileId.test(object));
    const type = mediaType(entry);
    check(type, "No inline preview for this format. Open the file in Lockr.");
    return { name: entry.name, size: entry.size, object, type };
  }

  function reader(details, declarations, request, signal) {
    const { object, size } = details;
    const prefix = "data/objects/" + object + "/";
    const cache = new Map();
    signal.addEventListener("abort", () => cache.clear(), { once: true });
    async function chunk(index) {
      signal.throwIfAborted();
      if (!cache.has(index)) {
        const path = prefix + index + ".bin";
        const info = declaration(declarations?.[path], MiB);
        check(info.size === Math.min(MiB, size - index * MiB));
        const data = await verified(request, path, info, true);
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
      const result = pending.then(async () => {
        check(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
          start >= 0 && start < end && end <= size && end - start <= MiB, "Invalid byte range.");
        const index = Math.floor(start / MiB);
        const first = await chunk(index);
        const split = (index + 1) * MiB;
        const second = end > split ? await chunk(index + 1) : null;
        signal.throwIfAborted();
        const bytes = new Uint8Array(end - start);
        bytes.set(first.subarray(start % MiB, end - index * MiB));
        if (second) bytes.set(second.subarray(0, end - split), split - start);
        return bytes;
      });
      pending = result.catch(() => {});
      return result;
    }
    return { ...details, read, signal };
  }

  async function open(href, cmd, signal) {
    const link = parse(href);
    check(link, "Invalid Lockr link.");
    const prefix = "cors-" + link.address + "/";
    async function request(command, params) {
      signal.throwIfAborted();
      const result = await cmd(command, { ...params, inner_path: prefix + params.inner_path });
      signal.throwIfAborted();
      return result;
    }
    // The trusted wrapper asks once per Lockr, and rechecks the grant on
    // every read. Never cache that decision in the post or the page.
    signal.throwIfAborted();
    const grant = await cmd("corsPermission", [link.address]).catch(() => null);
    check(grant === "ok", "Access was not granted. You can open this file in Lockr.");
    const raw = await request("fileGet", { inner_path: "content.json", required: true, max_bytes: 32 * MiB });
    check(typeof raw === "string" && raw.length <= 32 * MiB, "Cannot reach this Lockr. Try again.");
    const root = JSON.parse(raw);
    check(root?.address === link.address);
    const info = declaration(root.files?.[catalogPath], 8 * MiB);
    const catalog = await verified(request, catalogPath, info, false);
    return reader(selected(catalog, link.id), root.files_optional, request, signal);
  }

  return { parse, validAddress, open, isPicture, portableText };
})();

if (typeof module !== "undefined") module.exports = LockrFile;
