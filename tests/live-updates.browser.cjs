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
