(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory(global.EpixFiles = {}));
})(this, (function (exports) { 'use strict';

  // The reader accepts signed public slots and digest-pinned Xite assets.
  // Lockr v1 files use verified ranges from a catalog and numbered objects.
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

  function mediaType({ type, name }) {
    if (mediaTypes.has(type)) return type;
    if (type && type !== "application/octet-stream") return aliases.get(type);
    return extensions.get(/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase());
  }

  function check(ok, message = "The signed file information is invalid.") {
    if (!ok) throw new Error(message);
  }

  function declaration(info, maximum) {
    check(Number.isSafeInteger(info?.size) && info.size > 0 && info.size <= maximum);
    check(typeof info.sha512 === "string" && /^[a-f0-9]{64}$/.test(info.sha512));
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

  // Check the selected object's directory once. The signed snapshot still
  // governs every range, and a later eviction must never start a download.
  async function checkChunks(request, prefix, size, declarations) {
    const entries = await request("dirList", { inner_path: prefix.slice(0, -1), stats: true });
    check(Array.isArray(entries));
    const sizes = new Map(entries.filter(e => e?.is_dir === false).map(e => [e.name, e.size]));
    for (let start = 0; start < size; start += MiB) {
      const name = start / MiB + ".bin";
      const info = declaration(declarations?.[prefix + name], MiB);
      check(info.size === Math.min(MiB, size - start) && sizes.get(name) === info.size, "File is not fully downloaded.");
    }
  }

  async function reader(details, declarations, request, signal, localOnly) {
    const { object, size } = details;
    const prefix = "data/objects/" + object + "/";
    if (localOnly) await checkChunks(request, prefix, size, declarations);
    signal.throwIfAborted();
    const cache = new Map();
    signal.addEventListener("abort", () => cache.clear(), { once: true });
    async function chunk(index) {
      signal.throwIfAborted();
      if (!cache.has(index)) {
        const path = prefix + index + ".bin";
        const info = declaration(declarations?.[path], MiB);
        check(info.size === Math.min(MiB, size - index * MiB));
        const data = await verified(request, path, info, true, localOnly);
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
  // Only ordinary, relative paths in the signed root are eligible. User
  // directories must go through publicFileGet and its separate slot policy.
  function parseAsset(links, href) {
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/([^?]+)\?sha512=([0-9a-f]{64})$/.exec(href);
    if (!match || !links.validAddress(match[1])) return null;
    const [, address, path, sha512] = match;
    if (path.startsWith("data/users/")) return null;
    const parts = path.split("/");
    if (parts.some(part => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.~-]*$/.test(part))) return null;
    const filename = parts.at(-1);
    if (!mediaType({name: filename})) return null;
    return { address, path, filename, sha512 };
  }

  function parseFile(links, href) {
    if (typeof href !== "string" || href.length > 384) return null;
    const slot = links.parsePublicFile(href);
    if (slot) return mediaType({name: slot.filename}) ? slot : null;
    const match = /^epix:\/\/(epix1[a-z0-9]{38,58})\/\?file=([0-9a-f]{32})$/.exec(href);
    if (match && links.validAddress(match[1])) return { address: match[1], id: match[2] };
    return parseAsset(links, href);
  }

  // PublicFileGet verifies the signed declaration, policy and digest on the node.
  // Never point an element at the raw HTTP path of a permissioned file.
  async function openSlot(link, href, frame, signal, localOnly) {
    const maximum = 256 * 1024;
    const data = localOnly ? await frame.publicFileGetLocal(href) : await frame.publicFileGet(href);
    signal.throwIfAborted();
    check(typeof data === "string" && data.length > 0 && data.length <= 4 * Math.ceil(maximum / 3),
      "The signed file is unavailable.");
    const bytes = Uint8Array.from(atob(data), character => character.codePointAt(0));
    check(bytes.length > 0 && bytes.length <= maximum, "Invalid signed file size.");
    return buffered(link.filename, bytes, signal);
  }

  function buffered(name, bytes, signal) {
    return {
      name, type: mediaType({name}), size: bytes.length, signal,
      async read(start, end) {
        signal.throwIfAborted();
        check(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
          start >= 0 && start < end && end <= bytes.length, "Invalid byte range.");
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

  async function openFile(links, frame, href, signal, localOnly = false) {
    const link = parseFile(links, href);
    check(link, "Invalid shared file link.");
    signal.throwIfAborted();

    if (localOnly) {
      const permissions = (await currentInfo(frame))?.settings?.permissions;
      check(Array.isArray(permissions) && permissions.includes("Cors:" + link.address), "No existing grant.");
    } else {
      const grant = await frame.corsPermission(link.address).catch(() => null);
      check(grant === "ok", "Access was not granted.");
    }
    signal.throwIfAborted();
    const file = link.directory
      ? await openSlot(link, href, frame, signal, localOnly)
      : await openManifest(link, frame.cmd.bind(frame), signal, localOnly);
    return { ...file, localOnly };
  }

  async function openManifest(link, cmd, signal, localOnly) {
    const prefix = "cors-" + link.address + "/";
    async function request(command, params) {
      signal.throwIfAborted();
      const result = await cmd(command, { ...params, inner_path: prefix + params.inner_path });
      signal.throwIfAborted();
      return result;
    }
    const raw = await request("fileGet", { inner_path: "content.json", required: !localOnly, max_bytes: 32 * MiB });
    check(typeof raw === "string" && raw.length <= 32 * MiB, "Cannot reach the source Xite. Try again.");
    const root = JSON.parse(raw);
    check(root?.address === link.address);
    if (link.path) {
      const info = declaration(root.files?.[link.path] ?? root.files_optional?.[link.path], 16 * MiB);
      check(info.sha512 === link.sha512, "The shared revision is unavailable.");
      const bytes = await verified(request, link.path, info, true, localOnly);
      signal.throwIfAborted();
      return buffered(link.filename, bytes, signal);
    }
    const info = declaration(root.files?.[catalogPath], 8 * MiB);
    const catalog = await verified(request, catalogPath, info, false, localOnly);
    return reader(selected(catalog, link.id), root.files_optional, request, signal, localOnly);
  }

  // Walk back once, even for long runs of punctuation after a URL.
  function trimLinkPunctuation(token) {
    let end = token.length;
    while (end && /[.,!;:?)\]}"'”]/.test(token[end - 1])) end--;
    return token.slice(0, end);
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

  async function showFile(reader, container, status, fail, pdfViewer, validAddress, frame) {
    if (reader.type === "application/pdf") {
      return openPdf(container, reader, status, fail, pdfViewer, frame);
    }
    const image = reader.type.startsWith("image/");
    const player = document.createElement(image ? "img" : reader.type.split("/")[0]);
    player.className = "lockr-media";
    player.onerror = () => fail(new Error("Cannot preview this file. Check the format or try again."));
    if (image) {
      player.alt = reader.name;
      player.onload = () => { status.textContent = ""; };
    } else {
      player.controls = true;
      player.playsInline = true;
      player.preload = "metadata";
      player.setAttribute("aria-label", reader.name);
      player.onwaiting = () => { status.textContent = "Buffering…"; };
      player.onplaying = player.onloadedmetadata = () => { status.textContent = ""; };
    }
    container.replaceChildren(player);
    reader.signal.addEventListener("abort", () => {
      player.onerror = null;
      player.removeAttribute("src");
      if (!image) player.load();
    }, { once: true });
    const url = await source(reader, player, fail, validAddress);
    reader.signal.throwIfAborted();
    player.src = url;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function reset(view) {
    view.viewer.replaceChildren();
    view.button.setAttribute("aria-expanded", "false");
    view.button.textContent = "Preview file";
    view.title.textContent = view.caption;
    view.status.textContent = "EpixNet may ask for permission to read this " + view.source + ". Only this file will be previewed.";
  }

  function expand(view) {
    view.button.setAttribute("aria-expanded", "true");
    view.button.textContent = "Close preview";
  }

  // Every client owns its preview and abort controller. Creating one never
  // modifies the page or opens a connection to another Xite.
  function createViewer(files, getFrame, inlineImage, pdfViewer, validAddress) {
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

    function card(href, caption, manualPictures) {
      if (files.isPicture(href)) return picture(href, caption, manualPictures);
      const file = files.parse(href);
      if (!file) return null;
      const panel = element("span", "lockr-card");
      const fallback = file.filename || "Epix Lockr file";
      const title = element("strong", "lockr-title", caption && caption !== href ? caption : fallback);
      const address = element("span", "lockr-address", file.address);
      const button = element("button", "button button-small lockr-toggle", "Preview file");
      button.type = "button";
      button.setAttribute("aria-expanded", "false");
      const link = element("a", "lockr-link", file.filename ? "Open source Xite" : "Open in Lockr");
      const target = file.filename ? "epix://" + file.address + "/" : href;
      const local = getFrame().localUrl?.(target);
      link.target = "_top";
      if (local) link.href = local;
      const actions = element("span", "lockr-actions");
      actions.append(button);
      if (local) actions.append(link);
      const status = element("output", "lockr-status");
      const viewer = element("span", "lockr-viewer");
      panel.append(title, address, actions, status, viewer);
      const view = { panel, title, button, status, viewer, href, source: file.filename ? "Xite" : "Lockr", caption: title.textContent };
      reset(view);
      button.addEventListener("click", () => toggle(view));
      if (!manualPictures) watch(view);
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
      const expanded = view.button.getAttribute("aria-expanded") === "true";
      stop(view);
      if (expanded || !view.panel.isConnected) return;
      if (manual) stop(manual);
      manual = view;
      void open(view, false);
    }

    async function open(view, localOnly) {
      const signal = start(view);
      if (!localOnly) {
        expand(view);
        view.status.textContent = "Checking access…";
      }
      function fail(error) {
        if (signal.aborted) return;
        stop(view);
        // Missing bytes, a revoked grant or a missing viewer leave the ordinary
        // preview action in place. Only a user action may prompt or download.
        if (!localOnly) {
          view.status.textContent = error instanceof Error && !(error instanceof SyntaxError)
            ? error.message : "Could not load this file. Check your connection or open the source Xite.";
        }
      }
      try {
        const file = localOnly ? await files.openLocal(view.href, signal) : await files.open(view.href, signal);
        signal.throwIfAborted();
        expand(view);
        view.title.textContent = file.name;
        view.status.textContent = "Opening preview…";
        await showFile(file, view.viewer, view.status, fail, pdfViewer, validAddress, getFrame());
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
        const panel = card(files.portableText(link.getAttribute("href")), link.textContent, manualPictures);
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
    const files = {
      parse,
      accepts,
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
        return links.portableText(text, accepts, start, end);
      },
      portablePaste(value, start, end, pasted) {
        return links.portablePaste(value, start, end, pasted, accepts);
      },
      installPaste(root, selector) {
        return links.installPaste(root, accepts, selector);
      },
      openLocal(href, signal = new AbortController().signal) {
        return openFile(links, getFrame(), href, signal, true);
      },
      open(href, signal = new AbortController().signal) {
        return openFile(links, getFrame(), href, signal);
      }
    };
    return Object.assign(files, createViewer(files, getFrame, inlineImage, pdfViewer, links.validAddress));
  }

  exports.create = create;

}));
