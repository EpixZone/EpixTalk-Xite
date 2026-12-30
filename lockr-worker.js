"use strict";

// Only requests from a controlled audio, video or image element can use this
// route. Ask the initiating tab for every slice, including after a worker
// restart. There is no file registry, Cache Storage entry or key in the worker.
const CHANNEL = "epix-files/preview/1";
const SLICE = 128 * 1024;

function byteRange(header, size) {
  if (header === null) return { start: 0, end: size };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !(match[1] || match[2])) return null;
  const first = Number(match[1]), last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(size, last + 1) : size;
  return start < end ? { start, end } : null;
}

function ask(client, token, signal, range) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    function finish(value) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      port1.close();
      if (value) resolve(value);
      else reject(new Error("Preview closed or unavailable."));
    }
    function cancel() {
      port1.postMessage("cancel");
      finish(null);
    }
    let timer = setTimeout(cancel, 125000);
    signal.addEventListener("abort", cancel, { once: true });
    port1.onmessage = event => {
      if (event.data !== "buffered") return finish(event.data);
      clearTimeout(timer);
      timer = setTimeout(cancel, 125000);
    };
    port1.onmessageerror = cancel;
    try { client.postMessage({ channel: CHANNEL, token, range }, [port2]); }
    catch { finish(null); }
  });
}

async function respond(event, token) {
  const { request, clientId } = event;
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Accept-Ranges": "bytes"
  });
  const reply = (status, body = null) => new Response(body, { headers, status });
  if (!clientId || !["audio", "video", "image"].includes(request.destination) ||
      !["GET", "HEAD"].includes(request.method)) return reply(404);
  const client = await self.clients.get(clientId);
  if (client?.type !== "window") return reply(404);
  const stop = new AbortController();
  const info = await ask(client, token, stop.signal).catch(() => null);
  if (!info?.type?.startsWith(request.destination + "/")) return reply(404);
  const header = request.headers.get("Range");
  const range = byteRange(header, info.size);
  if (!range) {
    headers.set("Content-Range", "bytes */" + info.size);
    return reply(416);
  }
  const { start, end } = range;
  headers.set("Content-Type", info.type);
  headers.set("Content-Length", end - start);
  if (header) headers.set("Content-Range", "bytes " + start + "-" + (end - 1) + "/" + info.size);
  let cursor = start;
  const stream = request.method === "HEAD" ? null : new ReadableStream({
    async pull(controller) {
      const next = Math.min(end, cursor + SLICE - cursor % SLICE);
      const bytes = await ask(client, token, stop.signal, { start: cursor, end: next, first: cursor === start });
      if (stop.signal.aborted) return;
      if (!(bytes instanceof Uint8Array) || bytes.length !== next - cursor) throw new Error("Invalid preview data.");
      controller.enqueue(bytes);
      cursor = next;
      if (cursor === end) controller.close();
    },
    cancel() { stop.abort(); }
  });
  return reply(header ? 206 : 200, stream);
}

// Downloads have their own route. The creating window supplies a one-use
// capability and a private port. Navigations have no reliable clientId.
// Do not expose this endpoint to fetch(), script loads or range replays.
const pendingSaves = new Map();
const SAVE_STEP = 1024 * 1024;

function registerSave(event) {
  const {channel, token, name, size} = event.data || {};
  if (channel !== "epix-files/save/1" || event.source?.type !== "window" ||
      event.origin !== new URL(self.registration.scope).origin) return;
  const port = event.ports[0];
  if (!port || typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token) ||
      pendingSaves.has(token) || !Number.isSafeInteger(size) || size <= 0 ||
      typeof name !== "string" || !name || name.length > 300 || /[\\/\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) return;

  let output, cursor = 0, waiting = false, closed = false;
  let timer = setTimeout(cancel, 30000);
  function finish(result) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    pendingSaves.delete(token);
    port.postMessage(result);
    port.close();
  }
  function cancel() {
    if (closed) return;
    finish("cancel");
    output?.error(new Error("Download interrupted."));
  }
  port.onmessageerror = cancel;
  port.onmessage = ({data}) => {
    if (closed) return;
    if (!waiting || !(data instanceof Uint8Array) ||
        data.length !== Math.min(size - cursor, SAVE_STEP)) return cancel();
    clearTimeout(timer);
    waiting = false;
    cursor += data.length;
    output.enqueue(data);
    if (cursor === size) {
      output.close();
      finish("done");
    }
  };

  pendingSaves.set(token, () => {
    pendingSaves.delete(token);
    const stream = new ReadableStream({
      start(controller) { output = controller; },
      pull() {
        if (waiting || closed || cursor === size) return;
        waiting = true;
        clearTimeout(timer);
        timer = setTimeout(cancel, 125000);
        port.postMessage(cursor);
      },
      cancel() { finish("cancel"); }
    }, {highWaterMark: 0});
    const safe = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.codePointAt(0).toString(16));
    return new Response(stream, {headers: {
      "Content-Disposition": "attachment; filename*=UTF-8''" + safe,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; sandbox"
    }});
  });
  port.postMessage("ready");
}

function download(event, token) {
  const {request} = event;
  const start = pendingSaves.get(token);
  if (request.method !== "GET" || request.mode !== "navigate" || request.destination !== "iframe" ||
      request.headers.has("Range") || !start) return new Response(null, {status: 404});
  return start();
}

if (typeof module !== "undefined") module.exports = { byteRange };
else {
  self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", registerSave);
  const save = new URL(".epix-save/", self.registration.scope).href;
  const prefix = new URL(".epix-preview/", self.registration.scope).href;
  self.addEventListener("fetch", event => {
    if (event.request.url.startsWith(save)) {
      event.respondWith(download(event, event.request.url.slice(save.length)));
      return;
    }
    if (!event.request.url.startsWith(prefix)) return;
    const token = event.request.url.slice(prefix.length);
    if (/^[0-9a-f]{32}$/.test(token)) event.respondWith(respond(event, token));
  });
}
