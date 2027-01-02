const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test, before, after } = require("node:test");
const tools = process.env.EPIX_BROWSER_TEST_TOOLS;
const { chromium } = require(tools ? path.join(tools, "playwright") : "playwright");
const source = process.env.EPIX_TEST_SOURCE_ROOT || path.join(__dirname, "..");
let browser;

before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.EPIX_CHROMIUM_PATH ? { executablePath: process.env.EPIX_CHROMIUM_PATH } : {})
  });
});
after(async () => { if (browser) await browser.close(); });

async function fixture(t, { admin = false, author = "alice.epix", initializeEditors = true } = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, [], "the UI must not raise uncaught errors");
  });
  const html = fs.readFileSync(path.join(source, "index.html"), "utf8")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<link\b[^>]*>/gi, "");
  await page.route("http://forum.test/**", route => {
    // Keep the test document after a successful delete redirects to ?Main.
    // A 204 navigation response leaves the current page intact.
    if (route.request().isNavigationRequest() && route.request().url() === "http://forum.test/") {
      return route.fulfill({ contentType: "text/html", body: html });
    }
    return route.fulfill({ status: 204 });
  });
  await page.goto("http://forum.test/");
  await page.addStyleTag({ path: path.join(source, "css/all.css") });
  for (const name of ["js/lib/00-jquery.min.js", "js/lib/jquery.csslater.js", "js/lib/jquery.easing.1.3.js", "js/lib/jquery.cssanim.js"]) {
    await page.addScriptTag({ path: path.join(source, name) });
  }
  await page.addScriptTag({ path: path.join(source, "js/lib/epixframe.js") });
  await page.evaluate(({ admin, author }) => {
    window.LogMixin = { log() {}, logStart() {}, logEnd() {} };
    window.EpixFrame = class extends window.EpixFrame {
      _connect() {}
      log() {}
    };
    window._ = value => value;
    window.Text = {
      toUrl: value => value.replace(/ /g, "-"), formatUsername: value => value,
      toMarked: value => `<p>${value}</p>`, toMarkedInline: value => value,
      toColor: () => "black"
    };
    window.Time = { since: () => "now", date: () => "today" };
    window.UserPrefs = { get: (_key, fallback) => fallback };
    window.Tipping = { computeContentHash: () => "hash", loadTipCounts() {} };
    window.Moderation = {
      isMod: () => admin, isAdmin: () => admin, isReported: () => false,
      deleteContent(type, uri, callback) { window.deleted.push({ type, uri, moderation: true }); callback(); }
    };
    window.User = {
      my_topic_votes: {}, my_comment_votes: {},
      resolveXidName(_address, callback) { callback("alice", "epix", ""); }, showRowAvatar() {},
      editRecordById(collection, id_field, id_value, changes, deleted, callback) {
        if (deleted) window.deleted.push({ collection, id_field, id_value });
        Object.assign(window.topic, changes);
        callback(window.writeSucceeds);
      }
    };
    window.hljs = { highlightBlock() {} };
    window.deleted = [];
    window.writeSucceeds = true;
    window.confirmation = true;
    window.confirm = () => window.confirmation;
    window.topic = {
      topic_id: 42, topic_creator_address: author, topic_creator_user_name: author,
      row_topic_uri: "42_" + author, title: "Example topic", body: "Original body", added: 1,
      votes: 1, type: "topic", parent_topic_uri: null
    };
  }, { admin, author });
  for (const name of ["js/utils/InlineEditor.js", "js/utils/Menu.js", "js/EpixTalk.js", "js/TopicList.js", "js/TopicShow.js"]) {
    await page.addScriptTag({ path: path.join(source, name) });
  }
  await page.evaluate(async initializeEditors => {
    Page.site_info = { xid_directory: "alice.epix", auth_address: "epix1alice" };
    Page.cmd = (command, params, callback) => {
      if (command === "dbQuery") callback([window.topic]);
      else if (command === "wrapperConfirm") callback(window.confirmation);
    };
    TopicShow.topic_id = 42;
    TopicShow.topic_user_address = window.topic.topic_creator_address;
    TopicShow.topic_uri = window.topic.row_topic_uri;
    $("body").addClass("page-topic");
    $("#loading-overlay").remove();
    // Empty comments can finish before the topic query returns.
    Page.addInlineEditors();
    TopicShow.watchTopic();
    if (initializeEditors) Page.addInlineEditors();
  }, initializeEditors);
  return page;
}

test("topic editors initialize when the topic arrives after comments", async t => {
  const page = await fixture(t, { initializeEditors: false });
  assert.equal(await page.evaluate(() => !!$(".topic-full .body").data("editor")), true);
  assert.equal(await page.locator(".topic-full .editable-edit").count(), 2);
});

test("a live topic edit keeps the draft and cancel reveals the newest body", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Unsent edit");
    window.topic = {...window.topic, body: "Changed remotely"};
    Page.refreshForum("topic");
  });
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Unsent edit");
  await page.locator(".editbar .cancel").click();
  assert.equal(await page.locator(".topic-full .body").textContent(), "Changed remotely");
});

test("a deleted topic stays available until the active draft closes", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Unsent edit");
    Page.cmd = (command, params, callback) => {
      if (command === "dbQuery") callback([]);
    };
    Page.refreshForum("topic");
  });
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Unsent edit");
  await page.locator(".editbar .cancel").click();
  assert.equal(await page.locator(".topic-full").isVisible(), false);
});

test("cancel and immediately reopen keeps editing controls usable", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.cancelEdit();
    editor.startEdit();
  });
  await page.waitForTimeout(1200);
  assert.notEqual(await page.locator(".editbar").evaluate(el => getComputedStyle(el).display), "none");
  assert.notEqual(await page.locator(".editbg").evaluate(el => getComputedStyle(el).display), "none");
  await page.locator(".editbar .cancel").click();
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 0);
  assert.notEqual(await page.locator(".topic-full > .editable-edit").evaluate(el => getComputedStyle(el).display), "none");
});

test("saving and immediately editing again keeps the new edit session usable", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Updated body");
    editor.saveEdit();
    editor.startEdit();
  });
  await page.waitForTimeout(1200);
  assert.notEqual(await page.locator(".editbar").evaluate(el => getComputedStyle(el).display), "none");
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Updated body");
});

test("starting an already active editor does not leave orphan textareas", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Unsaved draft");
    editor.startEdit();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 1);
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Unsaved draft");
});

for (const admin of [false, true]) {
  test(`an ${admin ? "admin author" : "ordinary author"} gets one working Delete topic action`, async t => {
    const page = await fixture(t, { admin });
    await page.locator(".topic-full > .menu_3dot").click();
    const actions = page.locator(".menu.visible .menu-item").filter({ hasText: /^Delete topic$/ });
    assert.equal(await actions.count(), 1);
    await actions.click();
    assert.equal(await page.evaluate(() => window.deleted.length), 1);
    assert.deepEqual(await page.evaluate(() => window.deleted[0]), {
      collection: "topics", id_field: "topic_id", id_value: 42
    });
  });
}

test("an admin can delete another author's topic through moderation", async t => {
  const page = await fixture(t, { admin: true, author: "bob.epix" });
  await page.locator(".topic-full > .menu_3dot").click();
  const actions = page.locator(".menu.visible .menu-item").filter({ hasText: /^Delete topic$/ });
  assert.equal(await actions.count(), 1);
  await actions.click();
  assert.deepEqual(await page.evaluate(() => window.deleted[0]), {
    type: "topic", uri: "42_bob.epix", moderation: true
  });
});

test("canceling the author's delete confirmation never writes a tombstone", async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.confirmation = false; });
  await page.locator(".topic-full > .menu_3dot").click();
  await page.locator(".menu.visible .menu-item").filter({ hasText: /^Delete topic$/ }).click();
  assert.equal(await page.evaluate(() => window.deleted.length), 0);
});

test("a visitor cannot delete another author's topic", async t => {
  const page = await fixture(t, { author: "bob.epix" });
  await page.locator(".topic-full > .menu_3dot").click();
  assert.equal(await page.locator(".menu.visible .menu-item").filter({ hasText: /^Delete topic$/ }).count(), 0);
});


test("the first own-topic Delete action works when comments arrive first", async t => {
  const page = await fixture(t, { admin: true, initializeEditors: false });
  await page.locator(".topic-full > .menu_3dot").click();
  await page.locator(".menu.visible .menu-item").filter({ hasText: /^Delete topic$/ }).first().click();
  assert.equal(await page.evaluate(() => window.deleted.length), 1);
});

test("failed deletion keeps the current editor and draft available", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.writeSucceeds = false;
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Keep this draft");
    editor.deleteObject();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 1);
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Keep this draft");
  assert.equal(await page.locator(".editbar .delete").evaluate(el => el.classList.contains("loading")), false);
});

test("failed saving preserves the draft and enables retry", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.writeSucceeds = false;
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Keep this draft");
    editor.saveEdit();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Keep this draft");
  assert.equal(await page.locator(".editbar .save").evaluate(el => el.classList.contains("loading")), false);
});


test("switching fields after cancel does not inherit delayed toolbar cleanup", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const body = $(".topic-full .body").data("editor");
    body.startEdit();
    body.cancelEdit();
    $(".topic-full .title-link").data("editor").startEdit();
  });
  await page.waitForTimeout(1200);
  assert.notEqual(await page.locator(".editbar").evaluate(el => getComputedStyle(el).display), "none");
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "Example topic");
});

test("a delayed save completion does not close a later edit or erase its draft", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const write = User.editRecordById;
    User.editRecordById = (...args) => { window.finishSave = () => write(...args); };
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.editor.val("Saved change");
    editor.saveEdit();
    editor.cancelEdit();
    editor.startEdit();
    editor.editor.val("New unsaved draft");
    window.finishSave();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 1);
  assert.equal(await page.locator(".topic-full textarea.editor").inputValue(), "New unsaved draft");
  assert.notEqual(await page.locator(".editbar").evaluate(el => getComputedStyle(el).display), "none");
});


test("pending deletion blocks new edits until failure or cancellation permits retry", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const write = User.editRecordById;
    User.editRecordById = (...args) => { window.finishDelete = () => write(...args); };
    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    editor.deleteObject();
    editor.cancelEdit();
    editor.startEdit();
    $(".topic-full .title-link").data("editor").startEdit();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 0,
    "a confirmed deletion must not accept a new draft that its completion would discard");
  await page.evaluate(() => {
    window.writeSucceeds = false;
    window.finishDelete();
    $(".topic-full .body").data("editor").startEdit();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 1,
    "a failed deletion must allow editing again");
});

test("a canceled delete releases the object for another edit", async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.confirmation = false;
    const editor = $(".topic-full .body").data("editor");
    editor.deleteObject();
    editor.startEdit();
  });
  assert.equal(await page.locator(".topic-full textarea.editor").count(), 1);
});

test("the active Follow control fits between the forum title and xID on desktop", async t => {
  const page = await fixture(t);
  await page.addScriptTag({ path: path.join(source, "js/utils/Follow.js") });
  await page.evaluate(() => {
    $(".head").append('<a class="xid-tag"><img alt=""><span>styromaniac.epix</span></a>');
    Page.cmd = (command, params, callback) => {
      if (command === "feedListFollow") callback({});
      if (command === "feedFollow") window.savedFeeds = params[0];
    };
    TopicShow.initFollowButton();
  });
  const follow = page.locator(".feed-follow:visible");
  await follow.click();
  assert.deepEqual(await page.evaluate(() => savedFeeds["Comments in this topic"][1]), ["42_alice.epix"]);
  await follow.click();
  await page.locator(".menu.visible .menu-item.selected").waitFor();
  await page.locator(".menu.visible .menu-item.selected").click();
  assert.deepEqual(await page.evaluate(() => savedFeeds), {});
  await follow.click();

  for (const [route, width, title] of [
    ["topic", 1920, "Epix Talk"], ["main", 1280, "Community"], ["topics", 1024, "T".repeat(80)]
  ]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(({ route, title }) => {
      $("body").removeClass("page-main page-topics page-topic").addClass("page-" + route);
      $(".logo-title").text(title);
      if (route === "main") TopicList.initFollowButton();
    }, { route, title });
    assert.equal(await follow.count(), 1);
    assert.equal(await follow.evaluate(el => el.classList.contains("feed-follow-show")), route === "topic");
    const logo = await page.locator(".logo").boundingBox();
    const badge = await page.locator(".xid-tag").boundingBox();
    const button = await follow.boundingBox();
    assert.ok(logo.x + logo.width < button.x && button.x + button.width < badge.x, route + " Follow fits between the logo and xID");
    const middle = box => box.y + box.height / 2;
    assert.ok(Math.abs(middle(button) - middle(logo)) < 1 && Math.abs(middle(button) - middle(badge)) < 1);
  }
  await page.setViewportSize({ width: 320, height: 740 });
  const badge = await page.locator(".xid-tag").boundingBox();
  const button = await follow.boundingBox();
  assert.ok(button.y >= badge.y + badge.height && button.x === badge.x, "narrow headers wrap and align left");
  assert.ok(button.x + button.width <= 320);
  await page.evaluate(() => { $("body").removeClass("page-topics").addClass("page-user"); });
  assert.equal(await follow.count(), 0);
});

test("mobile admin navigation leaves the forum title readable and keeps Follow beside Admin", async t => {
  const page = await fixture(t, { admin: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    $(".logo-title").text("BotanicalManiacal");
    $(".head").append('<a class="xid-tag"><img alt=""><span>styromaniac.epix</span></a>');
    Moderation.reported_topics = { example: true };
    Moderation.reported_comments = {};
    Page.updateAdminLink();
  });
  for (const [route, follow] of [["main", "list"], ["topic", "show"]]) {
    await page.evaluate(({ route, follow }) => {
      $("body").removeClass("page-main page-topic").addClass("page-" + route);
      $(".feed-follow-" + follow).css("display", "inline-block").addClass("following");
    }, { route, follow });
    const title = await page.locator(".logo-title").boundingBox();
    const admin = await page.locator(".admin-link").boundingBox();
    const nextTo = await page.locator(".feed-follow-" + follow).boundingBox();
    assert.ok(title.height <= 40, "a custom forum title fits on at most two lines");
    assert.ok(nextTo.x + nextTo.width <= admin.x && Math.abs(nextTo.y - admin.y) <= 2);
    assert.equal(await page.locator(".admin-link").getAttribute("href"), "?Admin");
    assert.equal(await page.locator(".report-badge").textContent(), "1");
  }
  await page.evaluate(() => { Moderation.isAdmin = () => false; Page.updateAdminLink(); });
  assert.equal(await page.locator(".admin-link").isVisible(), false);
});

async function lockrComposer(t) {
  const page = await fixture(t);
  for (const script of ["lib/easymde.min", "lib/epix-avatar", "lib/epix-files", "utils/SharedFiles", "utils/MarkdownEditor"]) {
    await page.addScriptTag({ path: path.join(source, "js", script + ".js") });
  }
  await page.evaluate(() => {
    const path = EpixAvatar.profileAddress + "/data/users/alice.epix/avatar.png?sha512=" + "b".repeat(64);
    window.localPhoto = "http://127.0.0.1:42230/" + path;
    window.portablePhoto = "epix://" + path;
    window.pastePhoto = field => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", localPhoto);
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    };
  });
  return page;
}

test("a Lockr paste replaces only the CodeMirror selection, respects code and undoes in one step", async t => {
  const page = await lockrComposer(t);
  const result = await page.evaluate(() => {
    $(".comment-new").show();
    MarkdownEditor.initCommentEditor();
    const cm = MarkdownEditor.editors.comment.codemirror;
    const original = localPhoto + "\nBefore ABC after";
    cm.setValue(original);
    cm.setSelection({ line: 1, ch: 7 }, { line: 1, ch: 10 });
    cm.focus();
    pastePhoto(cm.getInputField());
    const pasted = cm.getValue();
    const cursor = cm.getCursor().ch;
    cm.undo();
    const undone = cm.getValue();
    cm.setValue("`ABC`");
    cm.setSelection({ line: 0, ch: 1 }, { line: 0, ch: 4 });
    pastePhoto(cm.getInputField());
    return { original, pasted, cursor, undone, code: cm.getValue(), localPhoto, portablePhoto };
  });
  assert.equal(result.pasted, result.localPhoto + "\nBefore " + result.portablePhoto + " after");
  assert.equal(result.cursor, 7 + result.portablePhoto.length);
  assert.equal(result.undone, result.original);
  assert.equal(result.code, "`" + result.localPhoto + "`");
});

test("topic, comment and inline saves normalize Lockr bodies and leave titles alone", async t => {
  const page = await lockrComposer(t);
  const result = await page.evaluate(() => {
    const records = {};
    User.requireXid = () => true;
    User.createRecord = (collection, record) => { records[collection] = record; };
    Time.timestamp = () => 1;
    $("#topic_title, #topic_body, #comment_body").val(localPhoto);
    TopicList.submitCreateTopic();
    TopicShow.follow = { feeds: { "Comments in this topic": [null, { hasClass: () => true }] } };
    TopicShow.submitComment();

    const editor = $(".topic-full .body").data("editor");
    editor.startEdit();
    const field = editor.editor[0];
    field.focus();
    field.select();
    pastePhoto(field);
    const pasted = field.value;
    editor.editor.val(localPhoto);
    editor.saveEdit();
    const title = $(".topic-full .title-link").data("editor");
    title.startEdit();
    title.editor.val(localPhoto);
    title.saveEdit();
    return { records, pasted, body: topic.body, title: topic.title, localPhoto, portablePhoto };
  });
  assert.equal(result.records.topics.title, result.localPhoto);
  assert.equal(result.records.topics.body, result.portablePhoto);
  assert.equal(result.records.comments.body, result.portablePhoto);
  assert.equal(result.pasted, result.portablePhoto);
  assert.equal(result.body, result.portablePhoto);
  assert.equal(result.title, result.localPhoto);
});

test("a screenshot attaches to the comment draft before an explicit submit", async t => {
  const page = await lockrComposer(t);
  page.setDefaultTimeout(5000);
  const link = "epix://epix1x8g58j92atv2qt8g3akakh6vufu95ps2v9vvfs/?file=" + "f".repeat(32);
  await page.evaluate(() => {
    $(".comment-new").show();
    MarkdownEditor.initCommentEditor();
    const cm = MarkdownEditor.editors.comment.codemirror;
    cm.setValue("Draft");
    cm.setCursor({line: 0, ch: 5});
    cm.focus();
    window.submitted = [];
    User.requireXid = () => true;
    Time.timestamp = () => 1;
    User.createRecord = (_, record) => submitted.push(record.body);
    TopicShow.follow = {feeds: {"Comments in this topic": [null, {hasClass: () => true}]}};
    Page.openPicker = () => {
      const {port1, port2} = new MessageChannel();
      window.picker = port2;
      port2.onmessage = ({data}) => {
        if (data.type === "request") window.files = data.files.map(file => file.name);
      };
      port2.postMessage({type: "ready"});
      return port1;
    };
  });
  await page.evaluate(() => {
    const cm = MarkdownEditor.editors.comment.codemirror;
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["png"], "screenshot.png", {type: "image/png"}));
    clipboardData.setData("text/plain", "clipboard fallback");
    cm.getInputField().dispatchEvent(new ClipboardEvent("paste", {clipboardData, bubbles: true, cancelable: true}));
    TopicShow.submitComment();
  });
  await page.waitForFunction(() => window.files);
  assert.deepEqual(await page.evaluate(() => files), ["screenshot.png"]);
  assert.deepEqual(await page.evaluate(() => submitted), []);
  await page.evaluate(link => picker.postMessage({type: "result", links: [link]}), link);
  await page.waitForFunction(() => !SharedFiles.attachmentsPending(document));
  assert.equal(await page.evaluate(() => $("#comment_body").val()), "Draft\n" + link);
  assert.deepEqual(await page.evaluate(() => submitted), []);
  await page.evaluate(() => TopicShow.submitComment());
  assert.deepEqual(await page.evaluate(() => submitted), ["Draft\n" + link]);
});

test("canceling an inline edit invalidates a pending Lockr selection", async t => {
  const page = await lockrComposer(t);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    Page.openPicker = () => {
      const {port1, port2} = new MessageChannel();
      window.picker = port2;
      port2.onmessage = ({data}) => { window.lastEvent = data.type; };
      port2.postMessage({type: "ready"});
      return port1;
    };
    $(".topic-full .body").data("editor").startEdit();
  });
  const field = page.locator(".topic-full textarea.editor");
  await field.fill("Updated draft");
  await page.locator(".topic-full .epix-attach").click();
  await page.waitForFunction(() => window.lastEvent === "request");
  await page.locator(".editbar .save").click();
  assert.equal(await field.inputValue(), "Updated draft");
  assert.equal(await page.evaluate(() => topic.body), "Original body");
  await page.locator(".editbar .cancel").click();
  await page.waitForFunction(() => window.lastEvent === "cancel");
  assert.equal(await page.locator(".topic-full .epix-attach").count(), 0);
});
