const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const forum = "epix1talk58lw26c0cyrtuu8axptne2p6zf33s7xxwu";
const clone = "epix1" + "x".repeat(58);
const proof = {
  v: 1, signer: "epix1test",
  ml_dsa_65: Buffer.alloc(1952, 1).toString("base64"),
  signature: Buffer.alloc(3309, 2).toString("base64"),
};

function setup(options = {}) {
  const calls = [], notifications = [], completed = [], writes = [];
  const address = options.address || forum;
  const Page = {
    site_info: { address, auth_address: "epix1test", xid_directory: "writer.epix" },
    server_info: options.legacy ? {} : { hybrid_record_signing: true },
    cmd(name, params, cb) {
      calls.push({ name, params });
      if (name === "recordSign") {
        const result = {
          ...params[0], author: "epix1test", sign: "test signature", ctx: address + "/" + params[1],
        };
        if (!options.legacy) result.epix_record_proof = { ...proof };
        options.beforeReply?.(result, Page);
        cb(Object.hasOwn(options, "signResult") ? options.signResult : result);
      } else if (name === "fileWrite") {
        writes.push({ path: params[0], ...JSON.parse(Buffer.from(params[1], "base64")) });
        cb(options.writeResult || "ok");
      } else if (name === "fileGet") cb(JSON.stringify({ record_format: "epix-orset-1", post: options.existing || [] }));
      else if (name === "dirList") cb(options.directory || ["topics.json", "comments.json", "topic_votes.json", "comment_votes.json", "reports.json"]);
      else if (name === "sitePublish") cb(Object.hasOwn(options, "publishResult") ? options.publishResult : "ok");
      else if (name === "wrapperNotification") notifications.push(params);
      else throw new Error("Unexpected command: " + name);
    },
  };
  const context = vm.createContext({
    window: { crypto: { getRandomValues(bytes) { return bytes.fill(7); } } },
    Page, $: () => ({ on() {} }), LogMixin: {},
    Time: { timestamp: () => 1000 },
    Text: { jsonEncode: data => Buffer.from(JSON.stringify(data)).toString("base64") },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/User.js"), "utf8"), context);
  const user = context.window.User;
  user.checkCert = () => {};
  const done = result => completed.push(result);
  const create = () => user.createRecord("topics", { topic_id: 1001, title: "A new topic" }, done);
  const commands = name => calls.filter(c => c.name === name).map(c => c.params);
  return { calls, notifications, completed, create, user, done, commands, writes, Page };
}

for (const signResult of [{ error: "xID required: select or link an identity for this xite" }, null]) {
  test("failed record signing explains that no record was signed", () => {
    const h = setup({ signResult });
    h.create();
    assert.deepEqual(h.completed, [false]);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0][0], "error");
    assert.match(h.notifications[0][1], /not signed/i);
    if (signResult) assert.ok(h.notifications[0][1].includes(signResult.error));
    assert.equal(h.calls.filter(c => c.name === "recordSign").length, 1);
    assert.equal(h.calls.some(c => c.name === "fileWrite" || c.name === "sitePublish"), false);
  });
}

const publicationErrors = [
  "crypto: xID name 'writer' not found on chain",
  "crypto: Identity epix1test was revoked at 500 but content was modified at 1000",
  "unverified parent: data/users/content.json",
  "crypto: Valid signs: 0/1",
];
for (const error of publicationErrors) {
  test("publication failure preserves the backend explanation: " + error, () => {
    const h = setup({ publishResult: { error } });
    h.create();
    assert.deepEqual(h.completed, [false]);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0][0], "error");
    assert.match(h.notifications[0][1], /saved locally/i);
    assert.ok(h.notifications[0][1].includes(error));
    assert.equal(h.calls.filter(c => c.name === "recordSign").length, 1);
    assert.equal(h.calls.filter(c => c.name === "fileWrite").length, 1);
    assert.equal(h.calls.filter(c => c.name === "sitePublish").length, 1);
  });
}

for (const result of ["ok", true]) {
  test("successful command completion stays quiet and does not claim peer delivery", () => {
    const h = setup({ publishResult: result });
    h.create();
    assert.deepEqual(h.completed, [true]);
    assert.deepEqual(h.notifications, []);
  });
}

function checkRecord(h, collection, directory = "writer.epix") {
  const path = "data/users/" + directory + "/" + collection + ".json";
  assert.deepEqual(h.completed, [true]);
  assert.deepEqual(h.commands("recordSign").map(p => p[1]), [path]);
  assert.deepEqual(h.writes.map(w => w.path), [path]);
  assert.deepEqual(h.commands("sitePublish").map(p => p.inner_path), ["data/users/" + directory + "/content.json"]);
  assert.equal(h.writes[0].post.length, 1);
  const [record] = h.writes[0].post;
  assert.equal(record.ctx, h.Page.site_info.address + "/" + path);
  assert.equal(record.sign, "test signature");
  assert.deepEqual(record.epix_record_proof, proof);
  return record;
}

for (const address of [forum, clone]) {
  test("new posts and comments carry the full proof on a " + address.length + "-character forum", () => {
    const topic = setup({ address });
    topic.create();
    assert.equal(checkRecord(topic, "topics").title, "A new topic");
    const comment = setup({ address });
    delete comment.Page.site_info.xid_directory;
    comment.user.createRecord("comments", { comment_id: 42, body: "café 🌐" }, comment.done);
    assert.equal(checkRecord(comment, "comments", "epix1test").body, "café 🌐");
  });
}

const original = {
  post_id: 987, comment_id: 3, nonce: "11".repeat(16), clock: 7, date_added: 50, body: "First",
  author: "epix1test", sign: "old", ctx: "old", epix_record_proof: { ...proof, signature: "old" },
};

for (const deleted of [false, true]) {
  test("editing and deleting regenerate signatures without copying stale fields, deleted=" + deleted, () => {
    const h = setup({ existing: [original] });
    h.user.editRecordById("comments", "comment_id", 3, { body: "New" }, deleted, h.done);
    const record = checkRecord(h, "comments");
    assert.equal(record.body, deleted ? "" : "New");
    assert.equal(record.nonce, original.nonce);
    assert.equal(record.date_added, original.date_added);
    assert.equal(record.supersedes, original.clock);
    assert.equal(record.deleted, deleted);
    const draft = h.commands("recordSign")[0][0];
    for (const field of ["ctx", "sign", "epix_record_proof", "author", "post_id"]) assert.ok(!(field in draft));
  });

  for (const collection of ["topic_votes", "comment_votes", "reports"]) {
    test(collection + " binds a keyed update to its collection, deleted=" + deleted, () => {
      const h = setup({ existing: [{ ...original, key: "item" }] });
      h.user.editRecord(collection, "item", { added: 30 }, deleted, h.done);
      const record = checkRecord(h, collection);
      assert.equal(record.key, "item");
      assert.equal(record.deleted, deleted);
      assert.equal(record.supersedes, original.clock);
    });
  }
}

for (const deleted of [false, true]) {
  test("another linked device keeps the creator's post ID and signature, deleted=" + deleted, () => {
    const creator = {...original, author: "epix1creator", sign: "creator"};
    const h = setup({existing: [creator]});
    h.Page.server_info.xid_record_edits = true;
    h.user.editRecordById("comments", "comment_id", 3, {body: "Changed"}, deleted, h.done);
    const record = checkRecord(h, "comments");
    assert.equal(record.post_id, creator.post_id);
    assert.equal(record.xid_edit_of, creator.sign);
    assert.equal(record.deleted, deleted);
    assert.equal(record.body, deleted ? "" : "Changed");
  });
}

test("later edits use the original post instead of chaining signatures across devices", () => {
  const other = {...original, author: "epix1other", sign: "another", xid_edit_of: original.sign, clock: 12};
  for (const creator of [true, false]) {
    const anchor = creator ? original : {...original, author: "epix1creator"};
    const h = setup({existing: [other, anchor]});
    h.Page.server_info.xid_record_edits = true;
    h.user.editRecordById("comments", "comment_id", 3, {body: "Again"}, false, h.done);
    const record = checkRecord(h, "comments");
    assert.equal(record.supersedes, other.clock);
    assert.equal(record.xid_edit_of, creator ? undefined : anchor.sign);
    if (!creator) assert.equal(record.post_id, original.post_id);
  }
});

test("an unavailable creator or unsupported linked edit stops before signing", () => {
  const creator = {...original, author: "epix1creator"};
  const orphan = {...original, xid_edit_of: "unknown"};
  for (const record of [creator, orphan]) {
    const h = setup({existing: [record]});
    h.Page.server_info.xid_record_edits = record === orphan;
    h.user.editRecordById("comments", "comment_id", 3, {}, true, h.done);
    assert.deepEqual(h.completed, [false]);
    assert.equal(h.commands("recordSign").length, 0);
    assert.deepEqual(h.writes, []);
    assert.equal(h.notifications[0][0], "error");
  }
});

test("a linked edit must retain its original signature and numeric ID after signing", () => {
  for (const replacement of [{xid_edit_of: "wrong"}, {post_id: 123}]) {
    const h = setup({existing: [{...original, author: "epix1creator"}],
      beforeReply: record => Object.assign(record, replacement)});
    h.Page.server_info.xid_record_edits = true;
    h.user.editRecordById("comments", "comment_id", 3, {body: "Edited"}, false, h.done);
    assert.deepEqual(h.completed, [false]);
    assert.deepEqual(h.writes, []);
    assert.match(h.notifications[0][1], /original post/);
  }
});

test("moderation signs for the targeted author's folder and publishes only their manifest", () => {
  const h = setup({ existing: [{ ...original, author: "epix1other" }] });
  h.user.moderateDelete("other.epix", "comments", "comment_id", 3, h.done);
  const tombstone = checkRecord(h, "comments", "other.epix");
  assert.equal(tombstone.moderated, true);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.post_id, original.post_id);
  assert.equal(tombstone.author, proof.signer);
  assert.deepEqual(h.commands("fileGet").map(p => p.inner_path), [h.writes[0].path]);
  assert.equal(h.commands("dirList").length, 0);
});

test("migration binds each new record and publishes the batch once without signing existing records", () => {
  const h = setup({ existing: [original] });
  h.user.migrateCollection("comments", [{comment_id: 3}, {comment_id: 4}, {comment_id: 5}], "comment_id", h.done);
  const path = "data/users/writer.epix/comments.json";
  assert.deepEqual(h.completed, [true]);
  assert.deepEqual(h.commands("recordSign").map(p => p[1]), [path, path]);
  assert.deepEqual(h.writes.map(w => w.path), [path]);
  assert.deepEqual(h.writes[0].post.map(p => p.comment_id), [4, 5]);
  for (const post of h.writes[0].post) {
    assert.equal(post.ctx, forum + "/" + path);
    assert.deepEqual(post.epix_record_proof, proof);
  }
  assert.equal(h.commands("sitePublish").length, 1);
});

test("a failed migration signature never writes a partial batch or tries unscoped signing", () => {
  const h = setup({ beforeReply: record => {
    if (record.topic_id === 2) record.error = "Signing failed";
  } });
  h.user.getData = cb => cb({ topic: [{ topic_id: 1 }, { topic_id: 2 }], topic_vote: { first: 10 } });
  h.user.migrate(h.done);
  assert.deepEqual(h.completed, [false]);
  assert.equal(h.commands("recordSign").length, 2);
  assert.deepEqual(h.writes, []);
  assert.equal(h.commands("sitePublish").length, 0);
  assert.match(h.notifications[0][1], /Signing failed/);
});

for (const [reason, beforeReply] of [
  ["a missing proof", r => delete r.epix_record_proof],
  ["a missing ML-DSA signature", r => delete r.epix_record_proof.signature],
  ["a mismatched proof signer", r => r.epix_record_proof.signer = "other"],
  ["a hub-only proof for a file-bound request", r => r.epix_record_proof.v = 2],
  ["a missing classical signature", r => delete r.sign],
  ["a missing context", r => delete r.ctx],
  ["another hub", r => r.ctx = r.ctx.replace(forum, clone)],
  ["another file", r => r.ctx = r.ctx.replace("topics", "comments")],
  ["an account change", (_, page) => page.site_info.auth_address = "other"],
]) {
  test("rejects " + reason + " without publishing or retrying", () => {
    const h = setup({ beforeReply });
    h.create();
    assert.deepEqual(h.completed, [false]);
    assert.equal(h.commands("recordSign").length, 1);
    assert.deepEqual(h.writes, []);
    assert.equal(h.commands("sitePublish").length, 0);
    assert.equal(h.notifications[0][0], "error");
  });
}

test("a classical record gets one factual notice and cannot downgrade an existing hybrid record", () => {
  const h = setup({ legacy: true, existing: [original] });
  h.Page.server_info = {version: "0.7.10", xid_record_edits: true};
  h.create();
  h.create();
  assert.deepEqual(h.completed, [true, true]);
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0][1], /secp256k1 only/);
  assert.doesNotMatch(h.notifications[0][1], /this node|update EpixNet/i);
  h.user.editRecordById("comments", "comment_id", 3, {}, true, h.done);
  assert.deepEqual(h.completed, [true, true, false]);
  assert.equal(h.writes.length, 2);
  assert.match(h.notifications[1][1], /ML-DSA/);
});

test("a pinned forum requires proofs even on a node without a capability flag", () => {
  const h = setup({ legacy: true });
  h.Page.site_info.content = { epix_record_keys: {} };
  h.create();
  assert.deepEqual(h.completed, [false]);
  assert.deepEqual(h.writes, []);
});

test("an exhausted merge file reports its limit without retrying with a smaller signature", () => {
  const h = setup({ writeResult: { error: "Merge file topics.json exceeds its owner-granted max_size" } });
  h.create();
  assert.deepEqual(h.completed, [false]);
  assert.equal(h.commands("recordSign").length, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(h.commands("sitePublish").length, 0);
  assert.match(h.notifications[0][1], /size limit/);
});

test("only missing collections are initialized without loading existing proof histories", () => {
  const h = setup({ directory: ["comments.json", "topics.json", "reports.json"] });
  h.create();
  assert.deepEqual(h.completed, [true]);
  assert.equal(h.commands("fileGet").length, 0);
  assert.deepEqual(h.commands("dirList").map(p => p.inner_path), ["data/users/writer.epix"]);
  assert.deepEqual(h.writes.map(w => w.path), ["topics", "topic_votes", "comment_votes"].map(c => "data/users/writer.epix/" + c + ".json"));
  assert.deepEqual(h.writes.slice(1).map(w => w.post), [[], []]);
  assert.equal(h.commands("sitePublish").length, 1);
});

test("a failed directory listing never seeds blank collections or publishes", () => {
  const h = setup({ directory: { error: "Folder unavailable" } });
  h.create();
  assert.deepEqual(h.completed, [false]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.commands("sitePublish").length, 0);
  assert.match(h.notifications[0][1], /Folder unavailable/);
});
