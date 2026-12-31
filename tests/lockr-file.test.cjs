"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const {EpixFrame} = require("../js/lib/epixframe.js");
const {create} = require("../js/lib/epix-files.js");
function client(cmd) {
  const frame = Object.assign(Object.create(EpixFrame.prototype), {cmd});
  return create({frame, links: EpixFrame.links});
}
const SharedFiles = client();
globalThis.ethers = require("../js/lib/ethers.umd.min.js");

const legacy = "epix1x8g58j92atv2qt8g3akakh6vufu95ps2v9vvfs";
const hybrid = "epix18c9p9yndy6yrnjweq98t7yv7629xvauesc08vg9uykh7eye4adzssg3m5n";
const id = "a".repeat(32);
const href = "epix://" + hybrid + "/?file=" + id;
const MiB = 1024 * 1024;
const path = (object, index) => "data/objects/" + object + "/" + index + ".bin";

function declaration(bytes) {
  return { size: bytes.length, sha512: createHash("sha512").update(bytes).digest("hex").slice(0, 64) };
}

function fixture(entry = {}, first = Buffer.from([21, 22]), last) {
  const files = [{ id, name: "Example.webm", type: "video/webm", size: first.length + (last?.length || 0), ...entry },
    { id: "b".repeat(32), name: "other.jpg", type: "image/jpeg", size: 1000 }];
  const catalog = JSON.stringify({ version: 1, files });
  const object = entry.object ?? id;
  const chunks = { [path(object, 0)]: first };
  if (last) chunks[path(object, 1)] = last;
  const root = { address: hybrid, files: { "data/catalog.json": declaration(Buffer.from(catalog)) },
    files_optional: Object.fromEntries(Object.entries(chunks).map(([key, data]) => [key, declaration(data)])) };
  const calls = [];
  const controller = new AbortController();
  async function cmd(command, params) {
    calls.push([command, params]);
    if (command === "corsPermission") {
      assert.deepEqual(params, [hybrid]);
      return "ok";
    }
    const prefix = "cors-" + hybrid + "/";
    assert.ok(params.inner_path.startsWith(prefix));
    const key = params.inner_path.slice(prefix.length);
    if (key === "content.json") {
      assert.equal(command, "fileGet");
      assert.equal(params.required, true);
      assert.equal(params.max_bytes, 32 * MiB);
      return JSON.stringify(root);
    }
    const info = root.files[key] || root.files_optional[key];
    assert.equal(params.max_bytes, info.size);
    if (command === "fileNeed") return "ok";
    assert.equal(command, "fileGet");
    assert.equal(params.required, false);
    if (key === "data/catalog.json") return catalog;
    assert.equal(params.format, "base64");
    return chunks[key].toString("base64");
  }
  const open = (send = cmd) => client(send).open(href, controller.signal);
  const fetched = () => calls.filter(([command]) => command === "fileNeed").map(([, params]) => params.inner_path);
  return { calls, root, chunks, cmd, controller, open, fetched };
}

test("canonical checksummed links only, including hybrid Lockrs", () => {
  assert.deepEqual(SharedFiles.parse(href), { address: hybrid, id });
  assert.deepEqual(SharedFiles.parse(href.replace(hybrid, legacy)), { address: legacy, id });
  for (const bad of [href + "&next=foo", href + "#x", href.replace(hybrid, hybrid.slice(0, -1) + "q"),
    href.replace(hybrid, "guest@" + hybrid), href.replace(hybrid, hybrid + ".example"),
    href.replace(id, "../path"), href.replace("epix:", "https:"), href.toUpperCase()]) {
    assert.equal(SharedFiles.parse(bad), null);
  }
});

test("denying or dismissing a grant makes no file request", async () => {
  const requests = [];
  await assert.rejects(client(async (command, params) => {
    requests.push([command, params]);
    throw new Error("cancelled");
  }).open(href), /not granted/);
  assert.deepEqual(requests, [["corsPermission", [hybrid]]]);
});

test("read only the requested ranges, verify every chunk, and reuse a bounded cache", async () => {
  const object = "d".repeat(32);
  const f = fixture({ object }, Buffer.alloc(MiB, 11), Buffer.from([35, 36]));
  const reader = await f.open();
  assert.equal(reader.type, "video/webm");
  assert.deepEqual(f.fetched(), ["cors-" + hybrid + "/data/catalog.json"]);
  const last = await reader.read(MiB, MiB + 1);
  assert.deepEqual([...last], [35]);
  last.fill(0);
  assert.ok(f.fetched()[1].endsWith(path(object, 1)));
  assert.deepEqual([...await reader.read(MiB - 1, MiB + 2)], [11, 35, 36]);
  assert.equal(f.fetched().length, 3);
  await assert.rejects(reader.read(0, MiB + 1), /range/);
  f.controller.abort();
  await assert.rejects(reader.read(0, 1), /abort/i);
  assert.equal(f.fetched().length, 3);
});

test("a named public Lockr file streams from the granted Xite and pins cleanup to that file", async () => {
  const sha512 = "c".repeat(64);
  const f = fixture({layout: 3, folder: null, size: 4 * MiB, name: "Example.webm", sha512});
  const dir = "data/public/";
  const page = dir + "content.json";
  const file = dir + "Example.webm";
  const scoped = "cors-" + hybrid + "/";
  const raw = JSON.stringify({address: hybrid, inner_path: page, files: {},
    files_optional: {"Example.webm": {size: 4 * MiB, sha512}}});
  f.root.includes = {[page]: {optional_page: true, includes_allowed: false, files_allowed: "^$",
    page_sha512: declaration(Buffer.from(raw)).sha512}};
  f.root.files_optional = {};
  const calls = [];
  const reader = await f.open(async (command, params) => {
    if (params.inner_path === scoped + page) {
      calls.push(command);
      if (command === "fileNeed") return "ok";
      assert.equal(command, "fileGet");
      assert.equal(params.required, false);
      return raw;
    }
    if (params.inner_path !== scoped + file) return f.cmd(command, params);
    calls.push(command);
    if (command === "optionalFileInfo") return {inner_path: file, size: 4 * MiB, sha512};
    assert.equal(command, "fileReadRange");
    assert.deepEqual(params, {inner_path: scoped + file, offset: MiB - 1, length: 2, local_only: false, mirror: true, sha512});
    return Buffer.from([23, 24]).toString("base64");
  });
  assert.deepEqual(calls, ["fileNeed", "fileGet", "optionalFileInfo"]);
  assert.deepEqual([...await reader.read(MiB - 1, MiB + 1)], [23, 24]);
  assert.deepEqual(reader.downloads, [{path: file, sha512}]);
  assert.deepEqual(calls, ["fileNeed", "fileGet", "optionalFileInfo", "fileReadRange"]);
});

test("unavailable, unsafe or encrypted entries never fetch object data", async () => {
  for (const entry of [{ type: "text/html" }, { type: "image/svg+xml" }, { object: "../admin" },
    { size: 257 * MiB }, { envelope: {} }, { sealed: null }, { id: "b".repeat(32) }]) {
    const f = fixture(entry);
    await assert.rejects(f.open());
    assert.deepEqual(f.fetched(), ["cors-" + hybrid + "/data/catalog.json"]);
  }
});

test("reject wrong Lockr, oversized listings and mismatched bytes", async () => {
  const other = fixture();
  other.root.address = legacy;
  await assert.rejects(other.open(), /invalid/);
  assert.deepEqual(other.fetched(), []);
  const oversized = fixture();
  oversized.root.files["data/catalog.json"].size = 8 * MiB + 1;
  await assert.rejects(oversized.open(), /invalid/);
  assert.deepEqual(oversized.fetched(), []);
  const listing = fixture();
  listing.root.files["data/catalog.json"].sha512 = "0".repeat(64);
  await assert.rejects(listing.open(), /incomplete/);
  const changed = fixture();
  changed.chunks[path(id, 0)][0] = 255;
  const reader = await changed.open();
  await assert.rejects(reader.read(0, 2), /incomplete/);
});

test("closing a post during a fetch prevents the follow-up file read", async () => {
  const f = fixture();
  const reader = await f.open(async (name, params) => {
    const result = await f.cmd(name, params);
    if (name === "fileNeed" && params.inner_path.endsWith(".bin")) f.controller.abort();
    return result;
  });
  await assert.rejects(reader.read(0, 1), /abort/i);
  assert.equal(f.calls.at(-1)[0], "fileNeed");
});

test("public media formats and older generic entries use the Lockr allowlist", async () => {
  for (const [name, type] of [["a.png", "image/png"], ["b.mp3", "audio/mpeg"], ["c.pdf", "application/pdf"], ["d.MP4", "video/mp4"]]) {
    const reader = await fixture({ name, type: "application/octet-stream" }).open();
    assert.equal(reader.type, type);
  }
});

test("only a controlled player can request a range from a preview stream", async () => {
  const vm = require("node:vm");
  const fs = require("node:fs");
  const scope = "https://talk.content.epix/";
  const url = scope + ".epix-preview/" + id;
  const events = {}, reads = [];
  const client = {
    type: "window",
    postMessage({ range }, [port]) {
      if (range) {
        reads.push([range.start, range.end]);
        port.postMessage(new Uint8Array(range.end - range.start));
      } else port.postMessage({ type: "audio/mpeg", size: 20 * MiB });
      port.close();
    }
  };
  const self = {
    registration: { scope },
    clients: { get: name => Promise.resolve(name === "forum" ? client : null) },
    addEventListener: (name, fn) => { events[name] = fn; }
  };
  const filename = require.resolve("../lockr-worker.js");
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    self, URL, Headers, Response, AbortController, Uint8Array, MessageChannel, ReadableStream, setTimeout, clearTimeout
  }, { filename });
  function request(destination, clientId = "forum") {
    const headers = new Headers({ Range: "bytes=1048574-1048578" });
    let response;
    events.fetch({ clientId, request: { url, method: "GET", destination, headers },
      respondWith(value) { response = value; } });
    return response;
  }
  assert.equal((await request("audio", "other")).status, 404);
  assert.equal((await request("document")).status, 404);
  assert.equal((await request("video")).status, 404);
  assert.deepEqual(reads, []);
  const response = await request("audio");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 1048574-1048578/20971520");
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await response.arrayBuffer()).byteLength, 5);
  assert.deepEqual(reads, [[1048574, 1048576], [1048576, 1048579]]);
});
