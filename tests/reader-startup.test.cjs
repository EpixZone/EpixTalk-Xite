const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const identity = name => ({
  address: "epix1talk", auth_address: "epix1" + (name || "anonymous"),
  cert_user_id: name ? name + "@xid.epix" : null,
  xid_directory: name ? name + ".epix" : null,
});

function forum(name) {
  const pending = [], timers = new Map(), progress = [], routes = [];
  let retry;
  const element = {
    on() { return this; }, css() { return this; }, addClass() { return this; },
    removeClass() { return this; }, hasClass() { return false; }, text() { return this; }, each() {},
    appendTo() { return this; }, one(event, cb) { retry = cb; }
  };
  const context = vm.createContext({
    $: () => element, location: {search: "?Main"}, Text: {toColor: () => "purple"},
    LogMixin: {log() {}}, Tipping: {init() {}}, translateDOM() {},
    setTimeout(cb, delay) { timers.set(cb, delay); return cb; },
    clearTimeout(cb) { timers.delete(cb); },
    EpixFrame: class {
      log() {}
      cmd(command, params, cb) {
        if (command === "serverInfo") return cb({});
        if (command === "fileRules") return cb({});
        if (command === "dbQuery") command = params[0].includes("FROM report") ? "reports" : "votes";
        pending.push({command, params, cb});
      }
    }
  });
  context.window = context;
  for (const script of ["User", "utils/Moderation", "utils/UserPrefs", "EpixTalk"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/" + script + ".js"), "utf8"), context);
  }
  const {Page, User, Moderation} = context;
  User.maybeMigrate = User.showXidFab = User.showXidTag = () => {};
  Page.setLoadingProgress = (_, label) => progress.push(label);
  Page.routeUrl = url => routes.push(url);
  Page.hideLoading = () => routes.push("visible");
  function take(command) {
    const index = pending.findIndex(call => call.command === command);
    assert.notEqual(index, -1, "missing " + command);
    return pending.splice(index, 1)[0];
  }
  function tick(delay) {
    const timer = [...timers].find(([, ms]) => ms === delay);
    assert.ok(timer, "missing " + delay + "ms timer");
    timers.delete(timer[0]);
    timer[0]();
  }
  Page.onOpenWebsocket();
  take("siteInfo").cb(identity(name));
  return {Page, User, Moderation, take, tick, retry: () => retry(), pending, progress, routes};
}

test("the Markdown editor is ready before the wrapper can open a topic", () => {
  const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  const scripts = Array.from(html.matchAll(/<script src="([^"]+)"/g), match => match[1]);
  const files = scripts.indexOf("js/utils/SharedFiles.js");
  const editor = scripts.indexOf("js/utils/MarkdownEditor.js");
  assert.ok(files >= 0 && files < editor, "the editor installs the shared file paste handler");
  assert.ok(editor < scripts.indexOf("js/EpixTalk.js"), "EpixTalk connects to the wrapper immediately");
});

test("a reader with a local address but no cert skips votes and waits for all moderation inputs", () => {
  const h = forum();
  assert.ok(!h.progress.some(label => /xid/i.test(label)));
  assert.ok(!h.pending.some(call => call.command === "votes"));
  h.take("userGetSettings").cb({});
  h.take("fileGet").cb(null);
  assert.deepEqual(h.routes, []);
  h.take("reports").cb([{type: "topic", target_uri: "42_bob.epix", report_id: 1}]);
  assert.equal(h.Moderation.isReported("topic", "42_bob.epix"), true);
  assert.deepEqual(h.routes, ["Main", "visible"]);
  // The account picker may still be open.
  h.take("certXid");
});

test("a newer report read takes precedence and errors never open an unmoderated forum", () => {
  const h = forum();
  h.take("fileGet").cb(null);
  h.take("userGetSettings").cb({});
  h.Moderation.loadReports();
  h.take("reports").cb([]);
  assert.deepEqual(h.routes, []);
  for (let i = 0; i < 3; i++) {
    h.take("reports").cb({error: "rebuilding"});
    assert.deepEqual(h.routes, []);
    if (i < 2) h.tick(1500);
  }
  h.retry();
  h.take("reports").cb([]);
  assert.deepEqual(h.routes, ["Main", "visible"]);
});

test("a signed-in reader can read before votes arrive, including during a retry", () => {
  const h = forum("alice");
  h.take("votes").cb({error: "rebuilding"});
  h.take("reports").cb([]);
  h.take("userGetSettings").cb({});
  assert.deepEqual(h.routes, []);
  h.take("fileGet").cb(JSON.stringify({mods: ["alice.epix"]}));
  assert.deepEqual(h.routes, ["Main", "visible"]);
  assert.equal(h.User.role, "mod");
  h.tick(1500);
  const {params: [query, binds], cb} = h.take("votes");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE json (json_id INTEGER, directory TEXT, file_name TEXT);
             CREATE TABLE topic_vote (json_id INTEGER, topic_uri TEXT);
             CREATE TABLE comment_vote (json_id INTEGER, comment_uri TEXT);
             INSERT INTO json VALUES (1,'alice.epix','data.json'),(2,'bob.epix','data.json');
             INSERT INTO topic_vote VALUES (1,'42_bob.epix'), (2,'99_bob.epix');
             INSERT INTO comment_vote VALUES (1,'1_alice.epix');`);
    cb(db.prepare(query).all(...binds));
  } finally { db.close(); }
  assert.deepEqual(Object.keys(h.User.my_topic_votes), ["42_bob.epix"]);
  assert.deepEqual(Object.keys(h.User.my_comment_votes), ["1_alice.epix"]);
});

test("picker sign-in loads votes once and handles a vote clicked while connecting", () => {
  const h = forum();
  let clicked = 0;
  const button = {};
  function vote() {
    if (!h.User.requireVote(button, vote)) return;
    assert.equal(h.User.my_topic_votes.x, true);
    clicked++;
  }
  vote();
  h.take("certXid").cb("ok");
  h.take("siteInfo").cb(identity("alice"));
  h.take("xidResolve").cb({name: "alice", tld: "epix"});
  h.Page.setSiteinfo({event: ["file_done", "data/users/bob.epix/topic_votes.json"]});
  assert.equal(clicked, 0);
  h.take("votes").cb([{type: "topic_vote", uri: "x"}]);
  assert.equal(clicked, 1);
  assert.ok(!h.pending.some(call => call.command === "votes"));
  h.Page.setSiteinfo({event: ["file_done", "data/users/alice.epix/topic_votes.json"]});
  h.take("votes").cb([]);
  assert.deepEqual(Object.keys(h.User.my_topic_votes), []);
});

test("cert switches and sign-out discard old reads, pending votes and retries", () => {
  const h = forum("alice");
  h.take("xidResolve").cb({name: "alice", tld: "epix"});
  const old = h.take("votes");
  h.User.requireVote({}, () => assert.fail("old vote resumed"));
  h.Page.setSiteinfo(identity("bob"));
  h.take("votes").cb([{type: "comment_vote", uri: "bob"}]);
  old.cb([{type: "topic_vote", uri: "alice"}]);
  assert.deepEqual(Object.keys(h.User.my_topic_votes), []);
  assert.deepEqual(Object.keys(h.User.my_comment_votes), ["bob"]);
  h.Page.setSiteinfo(identity());
  assert.deepEqual(Object.keys(h.User.my_comment_votes), []);
  h.Page.setSiteinfo(identity("alice"));
  h.take("votes").cb({error: "not ready"});
  h.Page.setSiteinfo(identity());
  assert.throws(() => h.tick(1500), /missing/);
});

test("a lost vote response releases pending clicks and allows a fresh read", () => {
  const h = forum("alice");
  h.take("xidResolve").cb({name: "alice", tld: "epix"});
  const lost = h.take("votes");
  h.User.requireVote({}, () => assert.fail("timed out vote resumed"));
  h.tick(30000);
  h.take("wrapperNotification");
  let clicked = false;
  h.User.requireVote({}, () => { clicked = true; });
  h.take("votes").cb([]);
  assert.equal(clicked, true);
  lost.cb([{type: "topic_vote", uri: "old"}]);
  assert.deepEqual(Object.keys(h.User.my_topic_votes), []);
});

test("a stream of report updates coalesces without starving the first render", () => {
  const h = forum();
  h.take("fileGet").cb(null);
  h.take("userGetSettings").cb({});
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 50; i++) h.Moderation.loadReports();
    assert.equal(h.pending.filter(call => call.command === "reports").length, 1);
    h.take("reports").cb([]);
  }
  assert.deepEqual(h.routes, ["Main", "visible"]);
  h.take("reports").cb([]);
  assert.equal(h.routes.length, 2);
});

test("a lost moderation reply offers retry and cannot overwrite the retry result", () => {
  const h = forum();
  h.take("fileGet").cb(null);
  h.take("userGetSettings").cb({});
  const stale = h.take("reports");
  h.tick(30000);
  assert.deepEqual(h.routes, []);
  h.retry();
  h.take("reports").cb([{type: "topic", target_uri: "1_abc", report_id: 1}]);
  stale.cb([]);
  assert.equal(h.Moderation.isReported("topic", "1_abc"), true);
  assert.deepEqual(h.routes, ["Main", "visible"]);
});

test("a replacement certificate without an xID directory uses its own address", () => {
  const h = forum("alice");
  h.take("votes");
  h.Page.setSiteinfo({auth_address: "epix1bob", cert_user_id: "bob@xid.epix"});
  const {params: [, binds]} = h.take("votes");
  assert.deepEqual([...binds], ["epix1bob", "epix1bob"]);
});
