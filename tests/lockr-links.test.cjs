"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const context = vm.createContext({ window: { EpixFiles: require("../js/lib/epix-files.js"), EpixFrame: require("../js/lib/epixframe.js").EpixFrame } });
vm.runInContext(readFileSync(join(__dirname, "../js/lib/epix-avatar.js"), "utf8"), context);
context.EpixAvatar = context.window.EpixAvatar;
const { portableText } = vm.runInContext(
  readFileSync(join(__dirname, "../js/utils/SharedFiles.js"), "utf8") + "\nwindow.SharedFiles", context);
const address = context.EpixAvatar.profileAddress;
const path = "/data/users/alice.epix/avatar.png?sha512=" + "a".repeat(64);
const local = "http://127.0.0.1:42230/" + address + path;
const photo = "epix://" + address + path;

test("native image addresses become the same pinned reference on every port", () => {
  for (const base of [
    "http://127.0.0.1:43110/" + address, "http://localhost:8123/" + address,
    "http://[::1]:42230/" + address, "http://" + address + ".localhost:42230",
    "https://" + address + ".epix", "https://" + address + ".content.epix"
  ]) {
    assert.equal(portableText(base + path), photo);
  }
  const body = "Look (" + local + ").\n\n![Photo](" + local + ")\n[Photo](" + local + ")\n<" + local + ">";
  assert.equal(portableText(body), body.replaceAll(local, photo));
  assert.equal(portableText(photo), photo);
});

test("only complete, validated photo and file slots can be converted", () => {
  const other = "epix1x8g58j92atv2qt8g3akakh6vufu95ps2v9vvfs";
  const share = "/?file=" + "c".repeat(32);
  for (const base of ["http://localhost:42222/" + other, "http://epix-" + other + ".localhost:42222",
    "https://" + other + ".epix"]) {
    assert.equal(portableText(base + share), "epix://" + other + share);
    const slot = "epix://" + other + path;
    assert.equal(portableText(base + path), slot);
    assert.equal(context.window.SharedFiles.isPicture(slot), false);
  }
  for (const url of [
    local + "&extra=1", local + "#fragment", local.slice(0, -1),
    local.replace("42230", "99999"), local.replace("127.0.0.1", "localhost.example.org"),
    local.replace("127.0.0.1", "alice@localhost"), local.replace("alice", "other/../alice"),
    local.replace("alice", "%61lice"), local.replace("avatar.png", "index.html"),
    "https://example.org/?url=" + local, "http://localhost:42230/other.png",
    "https://" + address + ".epix.example.org" + path, "https://" + other.slice(1) + ".epix" + share
  ]) assert.equal(portableText(url), url);
});

test("film links keep their Watch route across paste, Markdown and the reader's port", () => {
  const film = "epix1jaahfehr280m9uqlf44vtkrz9hjkvq8fewz68v/?Watch/a-is-for-atom";
  const files = context.window.SharedFiles;
  const ref = "epix://" + film;
  assert.deepEqual(files.parse(ref), { address: film.split("/")[0], watch: "a-is-for-atom" });
  for (const url of ["http://127.0.0.1:42230/" + film, "http://localhost:8123/" + film, ref]) {
    assert.equal(files.portablePaste("[Film]()", 7, 7, url), ref);
    assert.equal(portableText("Watch " + url + ".\n[Film](" + url + ")"), "Watch " + ref + ".\n[Film](" + ref + ")");
  }
  const reader = "http://localhost:42231";
  assert.equal(context.window.EpixFrame.links.toLocal(ref, reader), reader + "/" + film);
});

test("only a complete film link becomes a preview", () => {
  const url = "http://localhost:8123/epix1jaahfehr280m9uqlf44vtkrz9hjkvq8fewz68v/?Watch/";
  for (const id of ["", "../film", "film/next", "film#comments", "film&token=private"]) {
    assert.equal(portableText(url + id), url + id);
    assert.equal(context.window.SharedFiles.accepts((url + id).replace("http://localhost:8123/", "epix://")), false);
  }
  assert.equal(portableText("`" + url + "film`"), "`" + url + "film`");
});

test("literal Markdown examples and text outside the pasted selection are preserved", () => {
  const code = ["`" + local + "`", "```js", local, "```", "~~~", local, "~~~", "    " + local].join("\n");
  assert.equal(portableText(code + "\n" + local), code + "\n" + photo);
  const body = local + " " + local + " " + local;
  const start = local.length + 1;
  assert.equal(portableText(body, start, start + local.length), local + " " + photo + " " + local);
  assert.equal(portableText(body, start + 1, start + local.length), body);
});
