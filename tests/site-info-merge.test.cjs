const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Load EpixTalk.js with just enough of the page around it to construct the
// class and exercise site updates.
function page(globals = {}) {
  const checks = [];
  const context = vm.createContext({
    window: {
      EpixFrame: class {
        log() {}
        cmd() {}
      },
    },
    ...globals,
    User: { checkCert() { checks.push(true); } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/EpixTalk.js"), "utf8"), context);
  const Page = context.window.Page;
  Page.site_info = null;
  return { Page, checks };
}

const full = () => ({
  address: "epix1talk",
  auth_address: "epix1me",
  cert_user_id: "me@xid.epix",
  xid_directory: "me.epix",
  peers: 4,
  bad_files: 0,
  content: { title: "Talk", settings: { admins: ["epix1admin"] } },
  settings: { own: false, size: 1234 },
});

// What an older node's clone / user-content sync progress event looks like:
// no identity fields and a bare content.
const progress = () => ({
  address: "epix1talk",
  peers: 2,
  bad_files: 7,
  tasks: 7,
  content: { title: "Talk" },
  settings: { size: 0 },
  event: ["file_done", "data/users/bob.epix/content.json"],
});

test("a progress event keeps the identity and admin settings of the last full site info", () => {
  const { Page, checks } = page();
  Page.setSiteinfo(full());
  Page.setSiteinfo(progress());
  assert.equal(Page.site_info.auth_address, "epix1me");
  assert.equal(Page.site_info.cert_user_id, "me@xid.epix");
  assert.equal(Page.site_info.xid_directory, "me.epix");
  assert.deepEqual(Page.site_info.content.settings.admins, ["epix1admin"]);
  // The progress fields themselves are taken from the event.
  assert.equal(Page.site_info.bad_files, 7);
  assert.equal(Page.site_info.peers, 2);
  assert.deepEqual(Page.site_info.event, progress().event);
  assert.equal(checks.length, 2, "the login check runs on every update");
});

test("a full site info still overrides everything, including logging out", () => {
  const { Page } = page();
  Page.setSiteinfo(full());
  const anonymous = full();
  anonymous.auth_address = null;
  anonymous.cert_user_id = null;
  anonymous.xid_directory = null;
  anonymous.content = { title: "Talk", settings: { admins: [] } };
  Page.setSiteinfo(anonymous);
  assert.equal(Page.site_info.auth_address, null);
  assert.deepEqual(Page.site_info.content.settings.admins, []);
});

test("the first site info is stored as is", () => {
  const { Page } = page();
  Page.setSiteinfo(progress());
  assert.equal(Page.site_info.auth_address, undefined);
  assert.equal(Page.site_info.bad_files, 7);
});

test("post downloads update the empty state without a fixed file counter", () => {
  const timers = new Map(), refreshes = [];
  let seq = 0;
  const { Page } = page({
    setTimeout(cb, delay) { timers.set(++seq, { cb, delay }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    $(selector) {
      assert.equal(selector, ".message-big");
      return { is: name => name === ":visible" };
    },
  });
  Page.forum_views.topics = {redraw: () => refreshes.push("empty-message")};
  Page.sync_timer = null;
  Page.noteSync({ event: ["file_done", "index.html"] });
  assert.equal(Page.syncedRecently(), false);
  Page.noteSync({ event: ["file_added", "data/users/content.json"] });
  assert.equal(timers.get(seq).delay, 120000);
  for (let i = 0; i < 61; i++) Page.noteSync(progress());
  assert.equal(Page.syncedRecently(), true);
  assert.equal(timers.size, 1);
  assert.equal(timers.get(seq).delay, 60000);
  timers.get(seq).cb();
  assert.equal(Page.syncedRecently(), false);
  assert.deepEqual(refreshes, ["empty-message"]);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, "../index.html"), "utf8"), /sync-banner/);
});

// Use the bundled EpixFrame here as well as in Chromium. Only the wrapper
// requests and the DOM outside the view under test need stand-ins.
function livePage() {
  const {EpixFrame} = require("../js/lib/epixframe.js");
  const {Page} = page({
    window: {EpixFrame, addEventListener() {}},
    setTimeout() {}, clearTimeout() {},
    $: () => ({on() {}})
  });
  Page.site_address = full().address;
  Page.onRequest = () => {};
  const pending = [];
  Page.cmd = (cmd, args, cb) => {
    assert.equal(cmd, "dbQuery");
    pending.push({query: args[0], cb});
  };
  const event = (event, address = Page.site_address) =>
    Page._onMessage({data: {cmd: "setSiteInfo", params: {address, event}}});
  return {Page, pending, event};
}

test("replacing a query or leaving the page retires outstanding reads and listeners", () => {
  const {Page, pending, event} = livePage();
  const renders = [];
  const watch = sql => Page.watchForum("topics", () => sql, rows => renders.push(rows));
  watch("first");
  watch("search");
  const [old, current] = pending.splice(0);
  assert.equal(current.query, "search");
  current.cb(["new"]);
  old.cb(["late"]);
  assert.deepEqual(renders, [["new"]]);
  Page.refreshForum("topics");
  assert.equal(pending.length, 1);
  Page.stopForumViews();
  pending.shift().cb(["gone"]);
  event(["updated", true]);
  Page.redrawForum();
  assert.deepEqual(renders, [["new"]]);
  assert.equal(pending.length, 0);
});

test("a refresh during a read uses the current query once the read completes", () => {
  const {Page, pending} = livePage();
  let current = "old";
  const renders = [];
  Page.watchForum("comments", () => current, rows => renders.push(rows));
  current = "new";
  for (let i = 0; i < 50; i++) Page.refreshForum("comments");
  assert.equal(pending.length, 1);
  pending.shift().cb([]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].query, "new");
  pending.shift().cb(["reply"]);
  assert.deepEqual(renders, [[], ["reply"]]);
  Page.stopForumViews();
});

test("settings changes cannot replay cached rows from a disconnected wrapper", () => {
  const {Page, pending} = livePage();
  const renders = [];
  Page.watchForum("topic", "query", rows => renders.push(rows));
  pending.shift().cb(["first"]);
  Page._onMessage({data: {cmd: "wrapperClosedWebsocket"}});
  Page.redrawForum();
  assert.deepEqual(renders, [["first"]]);
  Page.onOpenWebsocket = () => {};
  Page._onMessage({data: {cmd: "wrapperOpenedWebsocket"}});
  Page.redrawForum();
  pending.shift().cb(["second"]);
  assert.deepEqual(renders, [["first"], ["second"]]);
  Page.stopForumViews();
});
