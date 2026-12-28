// Epix Lockr's worker pulls verified ranges from the tab that opened a
// preview. Never install a worker on a shared gateway or wrapper origin.
const LockrStream = (() => {
  "use strict";
  const script = new URL("./lockr-worker.js", location.href);
  const channel = "epix-files/preview/1";
  const local = /^(?:epix-(epix1[a-z0-9]{38})|(epix1[a-z0-9]{58}))\.localhost$/.exec(location.hostname);
  const isolated = (local && LockrFile.validAddress(local[1] || local[2])) ||
    /^[a-z0-9-]+\.content\.epix$/.test(location.hostname);

  async function controlPage() {
    const workers = navigator.serviceWorker;
    await workers.register(script, { updateViaCache: "none" });
    if (workers.controller?.scriptURL === script.href) return;
    await new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        workers.removeEventListener("controllerchange", finish);
        if (workers.controller?.scriptURL === script.href) resolve();
        else reject(new Error("Could not start streaming. Reopen this topic and try again."));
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
    if (!port) return;
    let cancelled = false;
    const closed = () => cancelled || reader.signal.aborted;
    port.onmessage = () => { cancelled = true; };
    try {
      if (event.data.token !== token || closed()) return port.postMessage(null);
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

  async function source(reader, player, fail) {
    if (!isolated || !isSecureContext || self.origin !== location.origin || !navigator.serviceWorker) {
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

  async function open(reader, container, status, fail) {
    if (reader.type === "application/pdf") {
      status.textContent = "";
      return PdfViewer.open(container, reader, reader.signal, fail);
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
    const url = await source(reader, player, fail);
    reader.signal.throwIfAborted();
    player.src = url;
  }

  return { open };
})();
