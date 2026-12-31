const assert = require("node:assert/strict");
const path = require("node:path");
const { test, before, after } = require("node:test");
const tools = process.env.EPIX_BROWSER_TEST_TOOLS;
const { chromium } = require(tools ? path.join(tools, "playwright") : "playwright");
const root = path.resolve(__dirname, "..");
let browser;

before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.EPIX_CHROMIUM_PATH });
});
after(async () => { if (browser) await browser.close(); });

// Exercise the actual forum scripts, EpixFrame and postMessage routing. Only
// the wrapper is simulated, so reads can be delivered in either order.
async function forum(t, route, width) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.route("**/*", request => {
    const url = new URL(request.request().url());
    if (url.origin !== "http://forum.test") return request.abort();
    if (url.pathname === "/") return request.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" });
    const file = path.resolve(root, "." + url.pathname);
    if (!file.startsWith(root + path.sep)) return request.abort();
    return request.fulfill({ path: file });
  });
  await page.goto("http://forum.test/");
  await page.evaluate(route => {
    const frame = document.createElement("iframe");
    frame.style = "width:100%;height:700px;border:0";
    const info = { address: "talk.epix", settings: {}, content: {settings: {}}, bad_files: 0, feed_follow_num: 0 };
    const send = message => frame.contentWindow.postMessage(message, location.origin);
    window.events = (event, address = info.address) => send({ cmd: "setSiteInfo", params: { ...info, event, address } });
    window.reconnect = () => send({ cmd: "wrapperOpenedWebsocket" });
    window.reloadForum = permissions => {
      info.settings.permissions = permissions;
      frame.contentWindow.location.reload();
    };
    window.queries = { topics: [], topic: [], comments: [] };
    window.sql = {};
    window.reports = [];
    window.admin = {};
    window.reply = (view, rows, index = 0) => {
      const to = queries[view].splice(index, 1)[0];
      send({ cmd: "response", to, result: rows });
      return to;
    };
    window.addEventListener("message", ({data: {cmd, params, id}}) => {
      if (cmd === "innerReady") return reconnect();
      const result = { serverInfo: { version: "1.0.0" }, siteInfo: info, userGetSettings: {}, wrapperGetState: {}, feedListFollow: {} };
      if (cmd === "dbQuery") {
        const sql = params[0];
        if (!sql.includes("FROM report")) {
          const view = sql.includes("COUNT(comment_id)") ? "topics" : sql.includes("comment.*") ? "comments" : "topic";
          window.sql[view] = sql;
          return queries[view].push(id);
        }
        result.dbQuery = window.reports;
      }
      if (cmd === "fileGet" && params.inner_path === "data/admin/admin-settings.json") result.fileGet = JSON.stringify(window.admin);
      if (cmd === "chainEvmRpcUrl") return;
      send({ cmd: "response", to: id, result: result[cmd] ?? null });
    });
    frame.src = "/index.html?" + route;
    document.body.appendChild(frame);
  }, route);
  const wait = (view, count = 1) => page.waitForFunction(([key, n]) => window.queries[key].length >= n, [view, count]);
  const publish = file => page.evaluate(file => events(["file_done", "data/users/alice.epix/" + file]), file);
  await wait(route === "Main" ? "topics" : "comments");
  const frame = page.frames()[1];
  const reply = async (view, rows, index) => {
    const id = await page.evaluate(args => window.reply(...args), [view, rows, index]);
    assert.ok(id, "pending " + view + " query");
    await frame.waitForFunction(id => !Object.hasOwn(Page.waiting_cb, id), id);
  };
  return { page, frame, wait, reply, publish, errors };
}

const topic = {
  topic_id: 42, title: "Fresh", body: "First post", added: 10, votes: 1,
  row_topic_uri: "42_alice.epix", topic_creator_address: "alice.epix", topic_creator_user_name: "alice.epix"
};
const comment = { comment_id: 17, body: "Fresh reply", added: 12, votes: 1, user_address: "bob.epix", user_name: "bob.epix" };

test("live topic reads survive late results, a failed read and missed file events", async t => {
  const {page, frame, wait, reply, publish} = await forum(t, "Main", 1280);
  await frame.evaluate(() => {
    $("#topic_title").val("An unsent topic");
    $(".topic-search").val("Fresh");
    $(".topic-search-button").trigger("click");
  });
  await wait("topics", 2);
  assert.match(await page.evaluate(() => sql.topics), /LIKE '%Fresh%'/);
  await reply("topics", [topic], 1);
  const title = frame.locator(".topics-list .topic:not(.template) .title-link");
  await title.waitFor();
  await reply("topics", [{...topic, title: "Old"}]);
  assert.equal(await title.textContent(), "Fresh");
  await page.evaluate(() => events(["updated", true], "files.epix"));
  await frame.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await frame.evaluate(() => Page.site_info.address), "talk.epix");
  await page.evaluate(() => events(["updated", true]));
  await wait("topics");
  await reply("topics", {error: "database authority changed while query ran"});
  await wait("topics");
  assert.equal(await title.textContent(), "Fresh");
  await reply("topics", [{...topic, title: "Recovered"}]);
  await frame.getByText("Recovered", {exact: true}).waitFor();
  await publish("topics.json");
  await wait("topics");
  await reply("topics", []);
  await title.waitFor({state: "detached"});
  assert.equal(await frame.locator("#topic_title").inputValue(), "An unsent topic");
});

test("returning to a narrow thread recovers missed replies and keeps one submit handler", async t => {
  const {page, frame, wait, reply, publish, errors} = await forum(t, "Topic:42_alice.epix", 375);
  await reply("comments", []);
  await reply("topic", []);
  assert.deepEqual(errors, []);
  await publish("topics.json");
  await wait("topic");
  await reply("topic", [topic]);
  assert.equal(await page.evaluate(() => queries.comments.length), 0);
  await frame.locator(".topic-full .title-link").getByText("Fresh").waitFor();
  await frame.evaluate(() => {
    $("#comment_body").val("Keep my draft");
    Object.defineProperty(document, "hidden", {configurable: true, value: true});
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await wait("comments");
  await reply("comments", [comment]);
  const replies = frame.locator(".comments .comment:not(.template) .body");
  await replies.waitFor();
  assert.equal((await replies.textContent()).trim(), "Fresh reply");
  await wait("topic");
  await reply("topic", [topic]);
  await publish("comments.json");
  await wait("comments");
  await page.evaluate(() => reconnect());
  await wait("comments", 2);
  assert.equal((await replies.textContent()).trim(), "Fresh reply");
  assert.equal(await frame.evaluate(() => $("#comment_body").val()), "Keep my draft");
  assert.equal(await frame.evaluate(() => {
    let calls = 0;
    TopicShow.submitComment = () => calls++;
    $(".comment-new .button-submit-form").trigger("click");
    return calls;
  }), 1);
  await reply("comments", [{...comment, body: "After reconnect"}], 1);
  await frame.getByText("After reconnect", {exact: true}).waitFor();
  await reply("comments", []);
  assert.equal((await replies.textContent()).trim(), "After reconnect");
  assert.equal(await frame.evaluate(() => Page._dbWatches.size), 2);
});

test("sync bursts queue one fresh read while a query is pending and views clean up on navigation", async t => {
  const {page, frame, wait, reply} = await forum(t, "Main", 375);
  await page.evaluate(() => {
    for (let n = 0; n < 40; n++) events(["file_done", "data/users/a" + n + ".epix/topics.json"]);
    events(["updated", true]);
  });
  await frame.waitForFunction(() => Page.site_info.event?.[0] === "updated");
  assert.equal(await page.evaluate(() => queries.topics.length), 1);
  await reply("topics", []);
  await wait("topics");
  await reply("topics", [topic]);
  await frame.locator(".topics-list .topic:not(.template) .title-link").waitFor();
  await page.evaluate(() => events(["updated", true]));
  await wait("topics");
  await frame.evaluate(() => Page.routeUrl("Topic:42_alice.epix"));
  await wait("comments");
  await wait("topic");
  assert.equal(await frame.evaluate(() => Page._dbWatches.size), 2);
  await reply("topic", [topic]);
  await reply("comments", [comment]);
  await reply("topics", [{...topic, title: "Obsolete route"}]);
  assert.equal(await frame.locator(".topics-list .topic:not(.template) .title-link").textContent(), "Fresh");
  await frame.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.equal(await frame.evaluate(() => Page._dbWatches.size), 0);
});

test("moderation reports and pins update the current rows even when the topics do not change", async t => {
  const {page, frame, reply} = await forum(t, "Main", 1280);
  const older = {...topic, title: "Older", added: 2, topic_id: 2, row_topic_uri: "2_alice.epix"};
  await reply("topics", [topic, older]);
  const rows = frame.locator(".topics > .topic:not(.template)");
  assert.equal(await rows.first().locator(".title-link").textContent(), "Fresh");
  await page.evaluate(() => {
    admin.pinned_topic_uris = ["2_alice.epix"];
    events(["file_done", "data/admin/admin-settings.json"]);
    reports.push({type: "topic", target_uri: "42_alice.epix", report_id: 1});
    events(["file_done", "data/users/mod.epix/reports.json"]);
  });
  await frame.locator(".topic-pinned").waitFor();
  await frame.locator(".topic-hidden").waitFor();
  assert.equal(await rows.first().locator(".title-link").textContent(), "Older");
  await page.evaluate(() => {
    admin.pinned_topic_uris = [];
    events(["file_done", "data/admin/admin-settings.json"]);
    reports.length = 0;
    events(["file_deleted", "data/users/mod.epix/reports.json"]);
  });
  await frame.locator(".topic-pinned, .topic-hidden").first().waitFor({state: "detached"});
  assert.equal(await rows.first().locator(".title-link").textContent(), "Fresh");
  assert.equal(await page.evaluate(() => queries.topics.length), 0);
});

const lockrAddress = "epix18c9p9yndy6yrnjweq98t7yv7629xvauesc08vg9uykh7eye4adzssg3m5n";
const fileId = "f".repeat(32);
const lockrLink = "epix://" + lockrAddress + "/?file=" + fileId;
const chunkPath = "data/objects/" + fileId + "/0.bin";

async function serveLockr(frame, name, type, bytes, complete = true, fields = {}) {
  const { createHash } = require("node:crypto");
  const info = data => ({ size: data.length, sha512: createHash("sha512").update(data).digest("hex").slice(0, 64) });
  const file = { id: fileId, name, type, size: bytes.length, ...fields };
  const catalog = JSON.stringify({ version: 1, files: [file] });
  const manifest = JSON.stringify({
    address: lockrAddress, files: { "data/catalog.json": info(Buffer.from(catalog)) }, files_optional: { [chunkPath]: info(bytes) }
  });
  const files = { "content.json": manifest, "data/catalog.json": catalog, [chunkPath]: bytes.toString("base64") };
  await frame.evaluate(({ address, files, chunk, size }) => {
    const original = Page.cmd.bind(Page);
    window.requests = [];
    window.fetches = [];
    window.removals = [];
    window.grant = false;
    Page.cmd = (command, params, callback) => {
      if (command === "fileRemoveLocal") {
        removals.push(params.files);
        return Promise.resolve({removed: 0, declined: true});
      }
      if (command === "corsPermission") {
        requests.push(command);
        return Promise.resolve(window.grant && params[0] === address ? "ok" : "denied");
      }
      if (params?.inner_path?.startsWith("cors-")) {
        requests.push(command + " " + params.inner_path);
        const file = params.inner_path.slice(("cors-" + address + "/").length);
        if (command === "dirList" && params.stats && file === chunk.slice(0, chunk.lastIndexOf("/"))) {
          return Promise.resolve([{ name: "0.bin", size, is_dir: false }]);
        }
        if (command === "fileNeed" || (command === "fileGet" && params.required !== false)) fetches.push(file);
        return Promise.resolve(command === "fileNeed" ? "ok" : files[file]);
      }
      return original(command, params, callback);
    };
  }, { address: lockrAddress, files, chunk: chunkPath, size: complete ? bytes.length : bytes.length - 1 });
}

test("pasted xID photos use the reader's port in both topics and comments", async t => {
  const {page, frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  const address = await frame.evaluate(() => EpixAvatar.profileAddress);
  const path = "/" + address + "/data/users/alice.epix/avatar.png?sha512=" + "a".repeat(64);
  const sender = "http://127.0.0.1:42230" + path;
  const reader = "http://127.0.0.1:42231" + path;
  const portable = "epix://" + path.slice(1);
  const requested = [];
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await page.route("http://127.0.0.1:*/**", route => {
    requested.push(route.request().url());
    return route.fulfill({contentType: "image/png", body: Buffer.from(png, "base64")});
  });
  await frame.evaluate(() => {
    const cmd = Page.cmd.bind(Page);
    window.reads = [];
    Page.cmd = (name, params, callback) => {
      if (name === "wrapperAvatarThumbnailVersion") return callback({version: 1, origin: "http://127.0.0.1:42231"});
      if (name === "publicFileGet" || name === "corsPermission") {
        reads.push({name, params});
        return Promise.resolve(true);
      }
      return cmd(name, params, callback);
    };
  });
  // Include a pre-conversion topic and a newer comment using the chain URL.
  await reply("topic", [{...topic, body: "Photo: " + sender + "."}]);
  await reply("comments", [{...comment, body: "![Cat](" + portable + ")\n\n`" + sender + "`"}]);
  const images = frame.locator("img.lockr-picture");
  assert.equal(await images.count(), 2);
  for (const image of await images.all()) {
    await image.scrollIntoViewIfNeeded();
    await frame.waitForFunction(el => el.naturalWidth > 0, await image.elementHandle());
    assert.equal(await image.getAttribute("src"), reader);
  }
  assert.equal(await frame.locator(".comments .lockr-picture").getAttribute("alt"), "Cat");
  assert.equal(await frame.locator(".comments code").textContent(), sender);
  assert.deepEqual(await frame.evaluate(() => reads), [
    {name: "publicFileGet", params: {url: portable, prepare_only: true}}
  ]);
  assert.deepEqual([...new Set(requested)], [reader]);
});

test("pasted signed slot images outside the xID Lockr require a grant before any read", async t => {
  const {page, frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const digest = require("node:crypto").createHash("sha512").update(Buffer.from(png, "base64")).digest("hex").slice(0, 64);
  const slot = lockrAddress + "/data/users/alice.epix/cover.png?sha512=" + digest;
  const url = "epix://" + slot;
  const sender = "http://127.0.0.1:42230/";
  const nativeRequests = [];
  page.on("request", request => {
    if (request.url().startsWith(sender)) nativeRequests.push(request.url());
  });
  await frame.evaluate(png => {
    const original = Page.cmd.bind(Page);
    window.grant = false;
    window.reads = [];
    Page.cmd = (name, params, callback) => {
      if (name === "corsPermission" || name === "publicFileGet" || params?.inner_path?.startsWith("cors-")) {
        reads.push({name, params});
        if (name === "corsPermission") return Promise.resolve(grant ? "ok" : "denied");
        return Promise.resolve(name === "publicFileGet" && grant ? png : null);
      }
      return original(name, params, callback);
    };
  }, png);
  const body = await frame.locator("#topic_body").evaluate((field, local) => {
    field.value = "![Cover]()";
    field.setSelectionRange(field.value.length - 1, field.value.length - 1);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", local);
    field.dispatchEvent(new ClipboardEvent("paste", {clipboardData, bubbles: true, cancelable: true}));
    return field.value;
  }, sender + slot);
  assert.equal(body, "![Cover](" + url + ")");
  await reply("topic", [{...topic, body}]);
  await reply("comments", []);
  const card = frame.locator(".topic-full .lockr-card");
  assert.equal(await card.count(), 1);
  assert.equal(await frame.locator(".topic-full .body img").count(), 0);
  assert.deepEqual(await frame.evaluate(() => reads), []);

  const toggle = card.locator(".lockr-toggle");
  const permission = {name: "corsPermission", params: [lockrAddress]};
  await toggle.click();
  await card.getByText(/not granted/).waitFor();
  assert.deepEqual(await frame.evaluate(() => reads), [permission]);
  assert.equal(await card.locator("img").count(), 0);

  await frame.evaluate(() => { window.grant = true; });
  await toggle.click();
  await frame.waitForFunction(() => document.querySelector(".topic-full .lockr-card img")?.naturalWidth === 1);
  assert.deepEqual(await frame.evaluate(() => reads), [permission, permission, {name: "publicFileGet", params: {url}}]);
  assert.equal(await card.locator("img").count(), 1);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await card.locator("img").count(), 0);
  assert.deepEqual(nativeRequests, []);
});

test("film links in topics and comments open the same Watch page on the reader's node", async t => {
  const {page, frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  const film = "epix1jaahfehr280m9uqlf44vtkrz9hjkvq8fewz68v/?Watch/a-is-for-atom";
  await page.evaluate(() => {
    window.filmRequests = [];
    window.addEventListener("message", ({data: {cmd, params}}) => {
      if (cmd === "corsPermission" || params?.inner_path?.startsWith("cors-")) filmRequests.push([cmd, params]);
    });
  });
  await reply("topic", [{...topic, body: "http://127.0.0.1:42230/" + film}]);
  await reply("comments", [{...comment, body: "[Film](epix://" + film + ")"}]);
  for (const section of [".topic-full", ".comments"]) {
    const card = frame.locator(section + " .lockr-card");
    assert.equal(await card.count(), 1);
    assert.equal(await card.locator(".lockr-type svg").getAttribute("aria-label"), "Video");
    assert.equal(await card.locator(".lockr-link").getAttribute("href"), "http://forum.test/" + film);
  }
  assert.deepEqual(await page.evaluate(() => filmRequests), []);
  const card = frame.locator(".comments .lockr-card");
  await card.locator(".lockr-toggle").click();
  await card.getByText(/not granted/).waitFor();
  assert.deepEqual(await page.evaluate(() => filmRequests), [["corsPermission", [film.split("/")[0]]]]);
});

test("signed file cards show the format and center the right action on desktop and mobile", async t => {
  const {page, frame, reply} = await forum(t, "Topic:42_alice.epix", 1200);
  const types = [["png", "Image"], ["mp3", "Audio"], ["webm", "Video"], ["pdf", "PDF"], ["zip", "ZIP archive"]];
  const prefix = "epix://" + lockrAddress + "/sample.";
  const body = types.map(([ext]) => prefix + ext + "?sha512=" + "a".repeat(64)).join("\n\n");
  await reply("topic", [{...topic, body}]);
  await reply("comments", []);
  const cards = frame.locator(".topic-full .lockr-card");
  assert.equal(await cards.count(), types.length);
  const source = cards.first().locator(".lockr-link");
  assert.equal(await source.textContent(), "Open source Xite");
  assert.equal(await source.getAttribute("href"), "http://forum.test/" + lockrAddress + "/");
  for (const width of [1200, 375]) {
    await page.setViewportSize({width, height: 800});
    for (const [i, [ext, label]] of types.entries()) {
      const card = cards.nth(i);
      assert.equal(await card.locator(".lockr-type svg").getAttribute("aria-label"), label);
      const action = ext === "zip" ? "Download" : "Show";
      const button = card.getByRole("button", {name: action, exact: true});
      assert.equal(await button.innerText(), action);
      const center = box => box.x + box.width / 2;
      assert.ok(Math.abs(center(await button.boundingBox()) - center(await card.boundingBox())) < 2);
    }
  }
});

test("a Lockr link opens the exact source file and a title cannot trigger an archive download", async t => {
  const {frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  await serveLockr(frame, "real.zip", "application/zip", Buffer.alloc(22));
  await frame.evaluate(() => { window.grant = true; });
  const other = "b".repeat(32);
  const body = '[Orbit image](' + lockrLink + ' "orbit.png")\n\n[Archive](epix://' + lockrAddress + '/?file=' + other + ' "orbit.zip")';
  await reply("topic", [{...topic, body}]);
  await reply("comments", []);
  const cards = frame.locator(".topic-full .lockr-card");
  const image = cards.first();
  const zip = cards.nth(1);
  assert.equal(await image.locator(".lockr-type svg").getAttribute("aria-label"), "Image");
  assert.equal(await zip.locator(".lockr-toggle").innerText(), "Download");
  await zip.locator(".lockr-more").click();
  const link = zip.getByRole("link", {name: "Open source lockr"});
  assert.equal(await link.getAttribute("href"), "http://forum.test/" + lockrAddress + "/?file=" + other);
  assert.deepEqual(await frame.evaluate(() => requests), []);
  await image.getByRole("button", {name: "Show", exact: true}).click();
  await image.getByRole("button", {name: "Download", exact: true}).waitFor();
  assert.equal(await image.locator(".lockr-title").innerText(), "Orbit image");
  assert.deepEqual(await frame.evaluate(() => fetches), ["content.json", "data/catalog.json"]);
});

test("an encrypted file offers Open in Lockr without reading the encrypted bytes", async t => {
  const {frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  await serveLockr(frame, "private.mp4", "video/mp4", Buffer.alloc(32), true, {envelope: {kind: "file-v2"}});
  await frame.evaluate(() => { window.grant = true; });
  await reply("topic", [{...topic, body: lockrLink}]);
  await reply("comments", []);
  const card = frame.locator(".topic-full .lockr-card");
  await card.locator(".lockr-toggle").click();
  const open = card.locator(".lockr-status a");
  assert.equal(await open.innerText(), "Open in Lockr");
  assert.equal(await open.getAttribute("href"), "http://forum.test/" + lockrAddress + "/?file=" + fileId);
  assert.equal(await open.getAttribute("target"), "_top");
  assert.equal(await card.locator("video, input").count(), 0);
  assert.deepEqual(await frame.evaluate(() => fetches), ["content.json", "data/catalog.json"]);
});

test("password links stay navigable and keep the full token outside preview cards", async t => {
  const {frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  await serveLockr(frame, "private.mp4", "video/mp4", Buffer.alloc(32));
  const link = lockrLink + "&share=v1." + Buffer.alloc(88, 251).toString("base64url");
  const local = link.replace("epix://", "http://forum.test/");
  await reply("topic", [{...topic, body: link}]);
  const pasted = link.replace("epix://", "http://127.0.0.1:42230/");
  await reply("comments", [{...comment, body: "[Open file](" + link + ")\n![Private](" + pasted + ")"}]);
  const bodies = frame.locator(".topic-full .body, .comments .body");
  assert.equal(await bodies.locator(".lockr-card, img").count(), 0);
  const links = bodies.locator("a.lockr-link");
  assert.deepEqual(await links.allTextContents(), ["Open password-protected file in Lockr", "Open file", "Private"]);
  assert.deepEqual(await links.evaluateAll(items => items.map(link => link.href)), [local, local, local]);
  assert.deepEqual(await frame.evaluate(() => requests), []);
});

test("a Lockr ZIP waits for an explicit Download after resolving an opaque link", async t => {
  const {page, frame, reply} = await forum(t, "Topic:42_alice.epix", 375);
  const zip = Buffer.alloc(22);
  zip.writeUInt32LE(0x06054b50);
  await serveLockr(frame, "notes.zip", "application/zip", zip);
  await frame.evaluate(() => { window.grant = true; });
  await reply("topic", [{...topic, body: "[Notes](" + lockrLink + ")"}]);
  await reply("comments", []);
  const card = frame.locator(".topic-full .lockr-card");
  assert.equal(await card.locator(".lockr-type svg").getAttribute("aria-label"), "File");
  await card.getByRole("button", {name: "Show", exact: true}).click();
  const download = card.getByRole("button", {name: "Download", exact: true});
  await download.waitFor();
  assert.deepEqual(await frame.evaluate(() => fetches), ["content.json", "data/catalog.json"]);
  assert.equal(await card.locator(".lockr-title").innerText(), "Notes");
  const pending = page.waitForEvent("download");
  await download.click();
  const saved = await pending;
  assert.equal(saved.suggestedFilename(), "notes.zip");
  assert.deepEqual(await require("node:fs/promises").readFile(await saved.path()), zip);
  assert.equal(await card.locator(".lockr-viewer *").count(), 0);
  assert.deepEqual(await frame.evaluate(() => removals), []);
});

test("a Lockr image waits for permission and only the selected comment fetches bytes", async t => {
  const { frame, wait, reply, publish } = await forum(t, "Topic:42_alice.epix", 375);
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await serveLockr(frame, "one.png", "image/png", Buffer.from(image, "base64"));
  const link = lockrLink;

  const post = { ...topic, body: "See " + link + ".\n\n`" + link + "`\n\n" + link + "&extra=bad" };
  await reply("topic", [post]);
  const response = { ...comment, body: "![Photo](" + link + ")\n\n[Another view](" + link + ")" };
  await reply("comments", [response]);
  assert.equal(await frame.locator(".topic-full .lockr-card").count(), 1);
  const cards = frame.locator(".comments .lockr-card");
  assert.equal(await cards.count(), 2);
  const photo = cards.first();
  assert.equal(await photo.locator(".lockr-title").textContent(), "Photo");
  const source = photo.locator(".lockr-link");
  assert.equal(await source.textContent(), "Open source lockr");
  assert.equal(await source.getAttribute("href"), "http://forum.test/" + lockrAddress + "/?file=" + fileId);
  assert.equal(await source.getAttribute("target"), "_top");
  assert.deepEqual(await frame.evaluate(() => requests), []);
  const button = photo.locator(".lockr-toggle");
  const more = photo.getByRole("button", {name: "File details"});
  const menu = photo.locator(".lockr-menu");
  assert.equal(await menu.isVisible(), false);
  await more.click();
  assert.equal(await menu.locator(".lockr-address").textContent(), lockrAddress);
  await menu.locator("a").focus();
  await menu.locator("a").press("Escape");
  assert.equal(await menu.isVisible(), false);
  assert.equal(await more.evaluate(el => el === document.activeElement), true);
  await button.click();
  await photo.getByText(/not granted/).waitFor();
  assert.deepEqual(await frame.evaluate(() => requests), ["corsPermission"]);
  await frame.evaluate(() => { window.grant = true; });
  await button.click();
  await frame.waitForFunction(() => document.querySelector(".lockr-card img")?.naturalWidth === 1);
  assert.equal(await frame.locator(".lockr-card img").count(), 1);
  const reads = await frame.evaluate(() => requests);
  assert.equal(reads.length, 7);
  assert.equal(reads.at(-1), "fileGet cors-" + lockrAddress + "/" + chunkPath);

  assert.equal(await photo.locator(".lockr-title").textContent(), "Photo");
  assert.equal(await button.getAttribute("aria-label"), "Close preview and remove local download");
  await more.click();
  assert.equal(await menu.locator(".lockr-filename").innerText(), "one.png");
  await photo.locator(".lockr-title").click();
  assert.equal(await menu.isVisible(), false);
  const src = await photo.locator("img").getAttribute("src");
  await publish("comments.json");
  await wait("comments");
  await reply("comments", [response]);
  assert.equal(await photo.locator("img").getAttribute("src"), src);
  assert.deepEqual(await frame.evaluate(() => requests), reads);
  assert.deepEqual(await frame.evaluate(() => removals), []);
  await button.click();
  const sha512 = require("node:crypto").createHash("sha512").update(Buffer.from(image, "base64")).digest("hex").slice(0, 64);
  const expected = [[{inner_path: "cors-" + lockrAddress + "/" + chunkPath, sha512}]];
  assert.deepEqual(await frame.evaluate(() => removals), expected);
  assert.equal(await photo.locator(".lockr-title").textContent(), "Photo");
  assert.equal(await button.innerText(), "Show");
  await button.click();
  await photo.locator("img").waitFor();
  await frame.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.deepEqual(await frame.evaluate(() => removals), expected);
  assert.equal(await frame.locator(".lockr-card img").count(), 0);
});

// Four seconds of mono 16-bit PCM silence, long enough to seek in Chromium.
function silentWav() {
  const samples = 8000 * 4;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

test("audio diagnostics respect grants, preserve playback and stop polling on close", async t => {
  const { page, frame, reply } = await forum(t, "Topic:42_alice.epix", 375);
  await page.clock.install();
  const audio = silentWav();
  await serveLockr(frame, "sample.wav", "audio/wav", audio);
  await frame.evaluate(size => {
    const original = Page.cmd.bind(Page);
    window.statsReads = [];
    Page.cmd = (command, params, callback) => {
      if (command !== "fileTransferStats") return original(command, params, callback);
      statsReads.push(params);
      return Promise.resolve({
        size, have: size, have_ahead: size - params.offset, requests: 7, rate_in: 8192,
        chunks: { groups: 4, cells: 4, map: "hhhh" }, peers_known: 3,
        peers: [{ peer: "192.0.2.15:26552", transport: "tcp", rate: 8192, requests: 7, bytes: size, last_ms: 41 }]
      });
    };
  }, audio.length);
  await reply("topic", [{ ...topic, body: lockrLink }]);
  await reply("comments", []);
  const card = frame.locator(".topic-full .lockr-card");
  const preview = card.locator(".lockr-toggle");
  await preview.click();
  await card.getByText(/not granted/).waitFor();
  assert.deepEqual(await frame.evaluate(() => statsReads), []);
  await frame.evaluate(() => { window.grant = true; });
  await preview.click();

  const shell = card.locator(".epix-playback");
  const player = shell.locator(".ep-stage audio");
  await player.waitFor({ state: "attached" });
  await frame.waitForFunction(() => document.querySelector(".ep-stage audio")?.duration === 4);
  await player.evaluate(el => { window.originalPlayer = el; });
  const play = shell.locator("button.ep-play");
  const mark = play.locator('svg.ep-mark[aria-hidden="true"]');
  assert.equal(await play.getAttribute("aria-label"), "Play");
  const playSymbol = await mark.locator("path").last().getAttribute("d");
  await play.press("Enter");
  // Audio can start between slider updates. Home only fires a change
  // once the thumb has actually moved off zero.
  await frame.waitForFunction(() => !originalPlayer.paused && originalPlayer.currentTime > 0 &&
    document.querySelector("input.ep-seek").valueAsNumber > 0);
  assert.equal(await play.getAttribute("aria-label"), "Pause");
  assert.notEqual(await mark.locator("path").last().getAttribute("d"), playSymbol);
  await play.press("Space");
  await frame.waitForFunction(() => originalPlayer.paused);
  await shell.getByRole("button", { name: "Play", exact: true }).waitFor();
  assert.equal(await mark.locator("path").last().getAttribute("d"), playSymbol);
  const seek = shell.locator("input.ep-seek");
  await seek.press("Home");
  await frame.waitForFunction(() => originalPlayer.currentTime === 0);
  await seek.press("ArrowRight");
  await frame.waitForFunction(() => originalPlayer.currentTime > 0);
  await player.evaluate(el => { el.currentTime = 2; });

  const strip = shell.locator('.ep-chunks[role="img"]');
  await strip.waitFor({ state: "hidden" });
  const toggle = shell.locator("button.ep-transfer-toggle");
  const details = shell.locator(".ep-transfer-panel");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.match(await toggle.getAttribute("aria-label"), /Transfer details/);
  assert.equal(await shell.locator(".ep-tools .ep-signal").count(), 1);
  await toggle.click();
  await strip.waitFor();
  await details.waitFor();
  await frame.waitForFunction(() => statsReads.length > 0);
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.match(await details.innerText(), /peer/i);
  assert.doesNotMatch(await shell.innerHTML(), /192\.0\.2\.15/);
  assert.ok(await shell.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
  }), "the expanded transfer panel fits the mobile card");
  await shell.getByRole("button", { name: "Close transfer details" }).click();
  await details.waitFor({ state: "hidden" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.ok(await strip.isHidden());
  assert.ok(await player.evaluate(el => el === originalPlayer && el.currentTime === 2 && el.paused));
  await toggle.click();
  await details.waitFor();
  await preview.click();
  await shell.waitFor({ state: "detached" });
  const reads = await frame.evaluate(() => statsReads);
  for (const { inner_path, offset } of reads) {
    assert.equal(inner_path, "cors-" + lockrAddress + "/" + chunkPath);
    assert.ok(Number.isInteger(offset) && offset >= 0 && offset < audio.length);
  }
  assert.equal(await frame.evaluate(() => requests.filter(name => name === "corsPermission").length), 2);
  await page.clock.fastForward(5000);
  assert.deepEqual(await frame.evaluate(() => statsReads), reads);
});

async function servePdfViewer(frame, viewer, installed = false) {
  await frame.evaluate(({scripts, address, installed}) => {
    const original = Page.cmd.bind(Page);
    window.viewerCalls = [];
    window.viewerChecks = 0;
    Page.cmd = async (command, params, callback) => {
      if (command === "sharedAssetGet") {
        viewerCalls.push(params.url);
        if (!installed || !scripts[params.url]) throw new Error("Missing viewer");
        return scripts[params.url];
      }
      if (command === "xitePrerequisite") {
        window.viewerChecks++;
        if (params.download) {
          viewerCalls.push(params.address);
          installed = params.address === address;
        }
        return {address, status: installed ? "ready" : "missing"};
      }
      return original(command, params, callback);
    };
  }, { ...viewer, installed });
}

test("an approved PDF reopens from the local copy after refreshing EpixTalk", async t => {
  const { page, frame, reply, wait } = await forum(t, "Topic:42_alice.epix", 750);
  const sample = await browser.newPage();
  await sample.setContent("<h1>Preview</h1><p style='break-before: page'>Second page</p>");
  const pdf = await sample.pdf();
  await sample.close();
  await serveLockr(frame, "guide.pdf", "application/pdf", pdf);
  // Supply the same signed public export set as an installed Lockr. The
  // consumer no longer carries copies of the PDF viewer and worker.
  const fs = require("node:fs");
  const provider = process.env.EPIX_LOCKR_TEST_XITE || path.join(root, "../EpixLockr-Xite");
  const manifest = JSON.parse(fs.readFileSync(path.join(provider, "scripts/starter/content.json")));
  const scripts = {};
  for (const name of manifest.shared_assets) {
    const bytes = fs.readFileSync(path.join(provider, name));
    const hash = require("node:crypto").createHash("sha512").update(bytes).digest("hex").slice(0, 64);
    assert.equal(manifest.files[name].sha512, hash);
    const url = "epix://" + manifest.address + "/" + name + "?sha512=" + hash;
    scripts[url] = bytes.toString("base64");
  }
  const viewer = { scripts, address: manifest.address };
  await servePdfViewer(frame, viewer);
  await reply("topic", [{ ...topic, body: lockrLink }]);
  await reply("comments", []);
  assert.equal(await frame.evaluate(() => "pdfjsLib" in window), false);
  assert.deepEqual(await frame.evaluate(() => viewerCalls), []);
  await frame.evaluate(() => { window.grant = true; });
  const card = frame.locator(".topic-full .lockr-card");
  await card.locator(".lockr-toggle").click();
  await card.getByRole("img", { name: "Page 1 of 2" }).waitFor();
  await card.getByRole("button", { name: "Next page" }).click();
  await card.getByRole("img", { name: "Page 2 of 2" }).waitFor();
  await card.locator(".lockr-toggle").click();
  assert.equal(await card.locator("canvas").count(), 0);
  assert.equal(await frame.evaluate(() => requests.filter(name => name.endsWith(".bin")).length), 2);
  const called = await frame.evaluate(() => viewerCalls);
  assert.equal(called.filter(value => value === manifest.address).length, 1);
  for (const url of Object.keys(scripts)) assert.ok(called.includes(url));
  await card.locator(".lockr-toggle").click();
  await card.getByRole("img", {name: "Page 1 of 2"}).waitFor();
  assert.deepEqual(await frame.evaluate(() => viewerCalls), called);

  // Reload the actual Xite iframe. Only the node's files and grant survive.
  async function reload({ granted = true, complete = true, installed = true } = {}) {
    await page.evaluate(permissions => reloadForum(permissions), granted ? ["Cors:" + lockrAddress] : []);
    await wait("comments");
    await serveLockr(frame, "guide.pdf", "application/pdf", pdf, complete);
    await servePdfViewer(frame, viewer, installed);
    await reply("topic", [{ ...topic, body: lockrLink }]);
    await reply("comments", []);
    await card.scrollIntoViewIfNeeded();
  }
  async function assertLocalOnly() {
    assert.deepEqual(await frame.evaluate(() => fetches), []);
    assert.equal(await frame.evaluate(() => requests.includes("corsPermission")), false);
    assert.equal((await frame.evaluate(() => viewerCalls)).includes(manifest.address), false);
  }

  await reload();
  await card.getByRole("img", { name: "Page 1 of 2" }).waitFor();
  assert.ok(await frame.evaluate(() => requests.some(call => call.startsWith("fileGet ") && call.endsWith("0.bin"))));
  await assertLocalOnly();

  for (const state of [{ installed: false }, { complete: false }, { granted: false }]) {
    await reload(state);
    if (state.installed === false) await frame.waitForFunction(() => viewerCalls.length || viewerChecks);
    if (state.complete === false) await frame.waitForFunction(() => requests.some(call => call.startsWith("dirList ")));
    await frame.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await card.getByRole("button", { name: "Show" }).waitFor();
    assert.equal(await card.locator("canvas").count(), 0);
    if (state.granted === false) assert.deepEqual(await frame.evaluate(() => requests), []);
    await assertLocalOnly();
  }
});

test("audio previews leave peer sharing to the dashboard", async t => {
  const { frame, reply } = await forum(t, "Topic:42_alice.epix", 375);
  await serveLockr(frame, "sample.wav", "audio/wav", silentWav());
  await frame.evaluate(() => {
    window.grant = true;
    window.sharingCalls = [];
    const original = Page.cmd.bind(Page);
    Page.cmd = (name, params, callback) => {
      if (name === "fileSharing" || name === "fileSetSharing") sharingCalls.push(name);
      return original(name, params, callback);
    };
  });
  await reply("topic", [{ ...topic, body: lockrLink }]);
  await reply("comments", []);
  const card = frame.locator(".topic-full .lockr-card");
  const preview = card.locator(".lockr-toggle");
  for (let attempt = 0; attempt < 2; attempt++) {
    await preview.click();
    await frame.waitForFunction(() => document.querySelector(".ep-stage audio")?.duration === 4);
    assert.equal(await card.locator(".lockr-actions button").count(), 2);
    await preview.click();
  }
  assert.deepEqual(await frame.evaluate(() => sharingCalls), []);
});
