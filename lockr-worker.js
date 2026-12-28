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

if (typeof module !== "undefined") module.exports = { byteRange };
else {
  self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
  const prefix = new URL(".epix-preview/", self.registration.scope).href;
  self.addEventListener("fetch", event => {
    if (!event.request.url.startsWith(prefix)) return;
    const token = event.request.url.slice(prefix.length);
    if (/^[0-9a-f]{32}$/.test(token)) event.respondWith(respond(event, token));
  });
}
