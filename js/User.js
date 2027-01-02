(function() {
class User {
  constructor() {
    this.vote_account = null;
    this.my_topic_votes = {};
    this.my_comment_votes = {};
    this.rules = {};  // Last result for fileRules command
    this.xid_name = null;  // Resolved xID primary name
    this.xid_tld = null;
    this.xid_avatar = null;
    this.xid_loading = false;
    this.xid_lookup = null;
    this.xid_address = null;
    this.xid_connecting = false;
    this.xid_connect_callbacks = [];
    this.role = null;  // "owner", "admin", "mod", or null
    this.xid_prompt_shown = false;

    this.initXidButtons();
  }

  updateRole() {
    this.role = Moderation.getRole();
    this.log("User role:", this.role);
  }

  // An anonymous site still has an auth_address. Only a selected identity
  // has personal votes. Discard callbacks and pending clicks on account changes.
  updateMyVotes(changedPath) {
    var {auth_address, cert_user_id} = Page.site_info;
    var directory = auth_address && cert_user_id ? this.userDir() : null;
    var account = this.vote_account;
    if (account && account.directory === directory &&
        account.auth_address === auth_address && account.cert_user_id === cert_user_id) {
      // On a fresh clone our own files may arrive after the first read.
      if (!changedPath || !["topic_votes", "comment_votes", "data"].some(name =>
          changedPath === "data/users/" + directory + "/" + name + ".json")) return;
    } else {
      if (account) {
        clearTimeout(account.timer);
        this.my_topic_votes = {};
        this.my_comment_votes = {};
        Page.refreshScores();
      }
      this.vote_account = null;
      if (!directory) return;
      account = this.vote_account = {directory, auth_address, cert_user_id, clicks: new Map()};
    }
    this.loadVotes(account);
  }

  loadVotes(account, attempt = 0) {
    var query = `
      SELECT 'topic_vote' AS type, topic_uri AS uri FROM topic_vote JOIN json USING (json_id) WHERE directory = ? AND file_name = 'data.json'
      UNION ALL
      SELECT 'comment_vote' AS type, comment_uri AS uri FROM comment_vote JOIN json USING (json_id) WHERE directory = ? AND file_name = 'data.json'
    `;
    // An arriving vote file can supersede an earlier read for the same user.
    clearTimeout(account.timer);
    var request = account.request = {};
    var finish = (votes) => {
      if (this.vote_account !== account || account.request !== request) return;
      clearTimeout(account.timer);
      if (!Array.isArray(votes)) {
        if (votes !== undefined && attempt < 2) {
          account.timer = setTimeout(() => this.loadVotes(account, attempt + 1), 1500);
          return;
        }
        account.request = null;
        account.failed = true;
        if (account.clicks.size) Page.cmd("wrapperNotification", ["info", "Could not load your votes. Please try again."]);
        account.clicks.clear();
        return;
      }
      account.request = null;
      account.failed = false;
      this.my_topic_votes = {};
      this.my_comment_votes = {};
      for (let vote of votes) {
        if (vote.type === "topic_vote") this.my_topic_votes[vote.uri] = true;
        if (vote.type === "comment_vote") this.my_comment_votes[vote.uri] = true;
      }
      Page.refreshScores();
      for (let [element, callback] of account.clicks) {
        if (element.isConnected !== false) callback();
      }
      account.clicks.clear();
    };
    account.timer = setTimeout(() => finish(), 30000);
    Page.cmd("dbQuery", [query, [account.directory, account.directory]], finish);
  }

  // A click can complete sign-in before its vote history arrives. Wait only
  // for that action so an existing vote is toggled in the right direction.
  requireVote(element, cb) {
    if (!this.requireXid(cb)) return false;
    var account = this.vote_account;
    if (!account) return false;
    if (!account.request && !account.failed) return true;
    account.clicks.set(element, cb);
    if (!account.request) this.loadVotes(account);
    return false;
  }

  initXidButtons() {
    $(".certselect").on("click", () => {
      if (!Page.site_info?.cert_user_id || !this.xid_name) {
        this.triggerCertXid();
      } else {
        var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
        window.top.location = "?User:" + user_dir;
      }
      return false;
    });
  }

  // Resolve xID primary name for an auth_address via EpixNet xidResolve plugin
  resolveXidName(authAddress, cb) {
    if (!authAddress) {
      if (cb) cb(null);
      return;
    }

    Page.cmd("xidResolve", [authAddress], (result) => {
      if (result?.name) {
        if (cb) cb(result.name, result.tld, result.avatar || "");
      } else {
        if (cb) cb(null);
      }
    });
  }

  cancelXidLookup() {
    var lookup = this.xid_lookup;
    this.xid_lookup = null;
    this.xid_loading = false;
    if (lookup) for (var callback of lookup.callbacks) callback(null, true);
  }

  // Resolve and store my own xID name
  resolveMyXidName(cb) {
    var address = Page.site_info?.auth_address;
    var cert = Page.site_info?.cert_user_id;
    if (!address || !cert) {
      this.cancelXidLookup();
      this.xid_name = this.xid_tld = this.xid_address = null;
      if (cb) cb(null);
      return;
    }
    if (this.xid_lookup?.address === address && this.xid_lookup.cert === cert) {
      if (cb) this.xid_lookup.callbacks.push(cb);
      return;
    }
    this.cancelXidLookup();
    var lookup = { address, cert, callbacks: cb ? [cb] : [] };
    this.xid_lookup = lookup;
    this.xid_loading = true;
    this.resolveXidName(address, (name, tld, avatar) => {
      if (this.xid_lookup !== lookup) return;
      this.xid_lookup = null;
      this.xid_loading = false;
      if (Page.site_info?.auth_address !== address || Page.site_info?.cert_user_id !== cert) {
        for (var callback of lookup.callbacks) callback(null, true);
        return;
      }
      this.xid_address = address;
      this.xid_name = name;
      this.xid_tld = tld;
      this.xid_avatar = avatar || "";
      for (var callback of lookup.callbacks) callback(name);
    });
  }

  checkCert(type) {
    if (!Page.site_info?.cert_user_id) {
      this.xid_name = this.xid_tld = this.xid_address = null;
      this.cancelXidLookup();
    }
    if (Page.site_info?.auth_address) {
      if (!Page.site_info.cert_user_id) {
        // No cert selected — show connect prompt
        $(".user_name-my").text("Connect xID").css({"color": "#f39c12"});
        $(".comment-new").addClass("comment-nocert");
        $(".topic-new-link").css({"display": "none"});
        $(".topic-new").css({"display": "none"});
        this.showXidFab();
        if (!this.xid_prompt_shown) {
          this.xid_prompt_shown = true;
          this.triggerCertXid();
        }
      } else {
        // Cert present: migrate legacy data.json into the merge files (once).
        this.maybeMigrate();
        this.resolveMyXidName((name, cancelled) => {
          if (cancelled) return;
          if (name) {
            var display = name + "." + this.xid_tld;
            $(".user_name-my").text(display).css({"color": Text.toColor(display)});
            $(".comment-new").removeClass("comment-nocert");
            $(".topic-new-link").css({"display": ""});
            this.showXidTag(display);
          } else {
            $(".user_name-my").text("Connect xID").css({"color": "#f39c12"});
            $(".comment-new").addClass("comment-nocert");
            $(".topic-new-link").css({"display": "none"});
            $(".topic-new").css({"display": "none"});
            this.showXidFab();
            if (!this.xid_prompt_shown) {
              this.xid_prompt_shown = true;
              this.triggerCertXid();
            }
          }
        });
      }
      var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
      Page.cmd("fileRules", "data/users/" + user_dir + "/content.json", (rules) => {
        this.rules = rules;
        if (rules.max_size) this.setCurrentSize(rules.current_size); else this.setCurrentSize(0);
      });
    } else {
      $(".comment-new").addClass("comment-nocert");
      $(".user_name-my").text("Connect xID");
      this.showXidFab();
      this.setCurrentSize(0);
    }
  }

  triggerCertXid(cb) {
    if (cb) this.xid_connect_callbacks.push(cb);
    if (this.xid_connecting) return;
    this.xid_connecting = true;
    this.xid_prompt_shown = true;
    var finish = (name) => {
      var callbacks = this.xid_connect_callbacks;
      this.xid_connect_callbacks = [];
      this.xid_connecting = false;
      if (name) for (var callback of callbacks) callback();
    };
    // The node owns identity selection and can open the picker before this
    // page has received siteInfo. Refresh after selection instead of racing
    // the cert_changed event with a lookup of the previous auth address.
    Page.cmd("certXid", [], (result) => {
      if (result !== "ok") { finish(null); return; }
      Page.cmd("siteInfo", {}, (site_info) => {
        if (!site_info || site_info.error) { finish(null); return; }
        Page.setSiteinfo(site_info);
        if (!site_info.cert_user_id) { finish(null); return; }
        this.resolveMyXidName((name) => {
          if (name) {
            var display = name + "." + this.xid_tld;
            $(".user_name-my").text(display).css({"color": Text.toColor(display)});
            $(".comment-new").removeClass("comment-nocert");
            $(".topic-new-link").css({"display": ""});
            Page.cmd("wrapperNotification", ["done", "Connected as " + display]);
            this.showXidTag(display);
          }
          finish(name);
        });
      });
    });
  }

  showXidFab() {
    $(".xid-fab, .xid-tag").remove();
    var fab = $('<a href="#" class="xid-fab nolink" title="Register xID">xID</a>');
    fab.on("click", (e) => {
      e.preventDefault();
      this.triggerCertXid();
      return false;
    });
    $(".head").append(fab);
  }

  showXidTag(display) {
    $(".xid-fab").remove();
    // Compute hue from display name for consistent color
    var hash = 0;
    for (var i = 0; i < display.length; i++) {
      hash += display.charCodeAt(i) * i;
    }
    var hue = hash % 360;
    var bgColor = "hsl(" + hue + ", 50%, 25%)";
    var textColor = "hsl(" + hue + ", 80%, 80%)";
    var avatar = this.xid_avatar;
    var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
    // Sync progress refreshes this tag too. Keep its loaded image in place
    // instead of waiting for another asynchronous thumbnail on each event.
    var tag = $(".head .xid-tag");
    if (!tag.length) {
      tag = $('<a class="xid-tag nolink"><span></span></a>').appendTo(".head");
    }
    tag.attr("href", "?User:" + user_dir).css("background-color", bgColor);
    var image = $("img", tag);
    if (avatar) {
      if (!image.length) {
        image = $('<img alt="">').on("error", function() { $(this).hide(); }).prependTo(tag);
      }
      image.css("border", "2px solid " + textColor);
      if (image.data("xid-avatar-url") !== avatar) {
        image.data("xid-avatar-url", avatar).show();
        EpixAvatar.bind(image[0], avatar, 26);
      }
    } else {
      image.remove();
    }
    $("span", tag).text(display).css("color", textColor);
  }

  // Topic and comment rows are refreshed in place. Preserve a loaded image
  // across sync events and clear it when the current profile has no avatar.
  showRowAvatar(elem, source) {
    var image = $(".user-avatar", elem);
    var url = source || "";
    if (!image.length || image.data("xid-avatar-url") === url) return;
    image.data("xid-avatar-url", url).toggle(!!url)
      .off("error.xidAvatar").on("error.xidAvatar", function() { $(this).hide(); });
    EpixAvatar.bind(image[0], url, 18);
  }

  // Check if user has xID name (required to post)
  requireXid(cb) {
    if (!Page.site_info?.auth_address || !Page.site_info.cert_user_id) {
      this.triggerCertXid(cb);
      return false;
    }
    if (this.xid_name && this.xid_address === Page.site_info.auth_address) {
      return true;
    }
    this.resolveMyXidName((name, cancelled) => {
      if (cancelled) return;
      if (name) cb();
      else this.triggerCertXid(cb);
    });
    return false;
  }

  setCurrentSize(current_size) {
    if (current_size) {
      var current_size_kb = current_size / 1000;
      var label = "used: " + current_size_kb.toFixed(1) + "k/" + Math.round(this.rules.max_size / 1000) + "k";
      $(".user-size").not(".user-size-used").text(label).attr("title",
        "Every new user has limited space to store comments, topics and votes.\n" +
        "This indicator shows your used/total allowed KBytes.\n" +
        "The site admin can increase it if you about to run out of it."
      );
      // Overlay is a pure visual bar — keep it empty so copy/paste only picks
      // up the track's label once.
      $(".user-size.user-size-used").text("");
      var percent = Math.min(100, 100 * current_size / this.rules.max_size);
      var $track = $(".user-size").not(".user-size-used").first();
      var trackWidth = $track.outerWidth() || 120;
      var fillPx = current_size > 0 ? Math.max(3, trackWidth * percent / 100) : 0;
      $(".user-size-used")
        .css("width", fillPx + "px")
        .toggleClass("is-high", percent >= 90)
        .toggleClass("is-mid", percent >= 70 && percent < 90);
      if (percent > 80 && Page.site_info.content?.settings?.admin) {
        $(".user-size-warning")
          .css("display", "block")
          .find("a")
          .text(Page.site_info.content.settings.admin)
          .attr("href", Text.fixLink(Page.site_info.content.settings.admin_href));
      }
    } else {
      $(".user-size").text("");
    }
  }

  dataInnerPath() {
    var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
    return "data/users/" + user_dir + "/data.json";
  }

  // Blank/default data.json used only when a user genuinely has no data yet.
  getDefaultData() {
    return {"next_topic_id": 1, "topic": [], "topic_vote": {}, "next_comment_id": 1, "comment": {}, "comment_vote": {}, "next_report_id": 1, "report": []};
  }

  getData(cb) {
    Page.cmd("fileGet", {"inner_path": this.dataInnerPath(), "required": false}, (data) => {
      cb(data ? JSON.parse(data) : this.getDefaultData());
    });
  }

  // Guarded read for any action that mutates the user's data.json.
  //
  // data.json is a single last-writer-wins file read with required:false. On a
  // device that has not synced it yet, the plain read misses; if the caller
  // then falls back to a blank default and publishes, the fileWrite +
  // sitePublish signs that blank over the network and wipes the user's real
  // topics/comments/votes everywhere. So on a MISSED read we do not hand back a
  // blank right away: we force a sync (siteUpdate) and re-read a few times.
  //  - If the real file arrives, use it (no clobber).
  //  - If it is still absent AND this is a first-time creation AND the site is
  //    fully synced (no bad_files), there is genuinely nothing to overwrite, so
  //    seed a default (a brand-new account's first post/comment/vote/report).
  //  - Otherwise (a mutation of existing data, or the site is still syncing)
  //    abort the write and ask the user to retry, rather than risk a clobber.
  //
  // options: { allowCreate: bool, onAbort: fn }
  getDataForWrite(cb, options) {
    options = options || {};
    var allowCreate = !!options.allowCreate;
    var onAbort = options.onAbort;
    var inner_path = this.dataInnerPath();
    var self = this;
    Page.cmd("fileGet", {"inner_path": inner_path, "required": false}, function(data) {
      if (data) { // Present on this device - normal path, no clobber risk
        cb(JSON.parse(data));
        return;
      }
      // Missed read: try to fetch the real file before deciding anything.
      self.syncAndReread(inner_path, function(synced) {
        if (synced) { // Real data arrived - use it, never clobber
          cb(JSON.parse(synced));
          return;
        }
        var fully_synced = !Page.site_info || !Page.site_info.bad_files;
        if (allowCreate && fully_synced) {
          cb(self.getDefaultData()); // Genuinely new account: safe to seed
          return;
        }
        Page.cmd("wrapperNotification", ["info", "Your data is still syncing, please try again in a moment."]);
        if (onAbort) onAbort();
      });
    });
  }

  // Force a re-sync of the site (siteUpdate runs in the background and returns
  // immediately), then poll the file back a few times. cb(raw) once it arrives,
  // or cb(null) if still missing after the attempts.
  syncAndReread(inner_path, cb) {
    var address = Page.site_address || (Page.site_info && Page.site_info.address);
    if (address) {
      Page.cmd("siteUpdate", {"address": address});
    } else {
      Page.cmd("siteUpdate", {});
    }
    var attempts = 0;
    var max_attempts = 6;
    var tryRead = function() {
      setTimeout(function() {
        Page.cmd("fileGet", {"inner_path": inner_path, "required": false}, function(data) {
          if (data) { cb(data); return; }
          attempts += 1;
          if (attempts >= max_attempts) { cb(null); return; }
          tryRead();
        });
      }, 700);
    };
    tryRead();
  }

  publishData(data, cb) {
    Page.writePublish(this.dataInnerPath(), Text.jsonEncode(data), (res) => {
      this.checkCert("updaterules"); // Update used space
      if (cb) cb(res);
    });
  }

  // ---- Signed-CRDT merge files ------------------------------------------
  //
  // Each collection lives in its OWN merge file under the user's directory:
  //   topics.json         - topics             -> topic table
  //   comments.json       - comments           -> comment table
  //   topic_votes.json    - topic vote toggles -> topic_vote table
  //   comment_votes.json  - comment vote toggles-> comment_vote table
  //   reports.json        - reports            -> report table
  // The node signs each record for one exact hub and merge file (ctx)
  // and adds it to the on-disk set, so a write can never overwrite
  // another record. Deletes are signed tombstones, edits/re-toggles are new
  // versions of the same id. The node folds every version to its live winners
  // for the DB, so the reads/feeds queries stay unchanged.

  userDir() {
    return Page.site_info.xid_directory || Page.site_info.auth_address;
  }

  // The collections declared as merge files for this user directory.
  mergeCollections() {
    return ["topics", "comments", "topic_votes", "comment_votes", "reports"];
  }

  // Capture the destination before reading or signing. For a moderator this
  // is the original poster's directory, while the signer is the moderator.
  recordTarget(collection, directory = this.userDir()) {
    const path = "data/users/" + directory + "/" + collection + ".json";
    const hub = Page.site_info.content?.address || Page.site_info.address || Page.site_address;
    return {
      directory, path, context: hub && hub + "/" + path,
      signer: Page.site_info.auth_address,
      hybrid: Page.server_info?.hybrid_record_signing === true || !!Page.site_info.content?.epix_record_keys
    };
  }

  hasRecordProof(signed) {
    const proof = signed.epix_record_proof;
    return proof?.v === 1 && proof.signer === signed.author &&
      typeof proof.ml_dsa_65 === "string" && proof.ml_dsa_65.length > 0 &&
      typeof proof.signature === "string" && proof.signature.length > 0;
  }

  // Always request a scoped signature. The node verifies the proofs when
  // merging. Check the response here before sending anything to fileWrite.
  signRecord(target, record, cb) {
    const fail = reason => {
      Page.cmd("wrapperNotification", ["error", "Record was not signed: " + reason]);
      cb(null);
    };
    const identityError = "Your signing identity changed. Please try again.";
    if (target.signer !== Page.site_info.auth_address) return fail(identityError);
    Page.cmd("recordSign", [record, target.path], signed => {
      if (signed?.error || typeof signed?.sign !== "string" || !signed.sign) {
        return fail(signed?.error || "No signature returned.");
      }
      if (!target.context || signed.ctx !== target.context) {
        return fail("The signature must match this forum and file. Please update EpixNet.");
      }
      if (target.signer !== Page.site_info.auth_address || signed.author !== target.signer) return fail(identityError);
      if (record.xid_edit_of && (signed.post_id !== record.post_id || signed.xid_edit_of !== record.xid_edit_of)) {
        return fail("The signed edit did not match the original post.");
      }
      if ((target.hybrid || signed.epix_record_proof !== undefined) && !this.hasRecordProof(signed)) {
        return fail("Missing or incomplete ML-DSA proof. Please update EpixNet.");
      }
      if (!signed.epix_record_proof && !this.legacySigningNotice) {
        this.legacySigningNotice = true;
        Page.cmd("wrapperNotification", ["info", "This record was signed with secp256k1 only. The forum sets the signing policy for topics and comments."]);
      }
      cb(signed);
    });
  }

  signAndSaveRecord(target, record, cb) {
    this.signRecord(target, record, signed => {
      if (signed) this.saveRecords(target, [signed], cb);
      else if (cb) cb(false);
    });
  }

  // A 128-bit random nonce (hex): the entropy that makes a nonce-based post_id
  // unique. Part of every record's signed payload.
  randNonce() {
    var a = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // Read a collection's merge file (all signed record versions).
  getRecords(target, cb) {
    Page.cmd("fileGet", {"inner_path": target.path, "required": false}, (data) => {
      var container = data ? JSON.parse(data) : null;
      if (!container || !container.post) container = {"record_format": "epix-orset-1", "post": []};
      cb(container);
    });
  }

  // Make sure EVERY declared merge file exists on disk (empty if new) BEFORE a
  // publish declares them, so the first content.json signing auto-declares all
  // of them at once (files first seen in a later publish would otherwise be
  // signed as hashed last-writer-wins files).
  ensureCollections(directory, cb) {
    // Listing names avoids pulling every multi-megabyte collection into the
    // browser after each vote. Only initialize files absent from that list.
    const base = "data/users/" + directory;
    Page.cmd("dirList", {inner_path: base}, names => {
      if (!Array.isArray(names)) return cb(names?.error || "Unable to list existing collections.");
      const pending = this.mergeCollections().map(name => name + ".json").filter(name => !names.includes(name));
      const empty = Text.jsonEncode({"record_format": "epix-orset-1", "post": []});
      const next = () => {
        if (!pending.length) return cb();
        Page.cmd("fileWrite", [base + "/" + pending.shift(), empty], result => {
          if (result !== "ok") return cb(result?.error || "Unable to initialize a collection.");
          next();
        });
      };
      next();
    });
  }

  // Preserve every field returned by recordSign, including ctx and proof.
  // Union-merge a single action or a batch of migrated records in one write.
  saveRecords(target, records, cb) {
    const container = {"record_format": "epix-orset-1", "post": records};
    const moderation = records[0].moderated === true;
    Page.cmd("fileWrite", [target.path, Text.jsonEncode(container)], result => {
      if (result !== "ok") {
        const error = result?.error || result;
        const message = /max_size/.test(error)
          ? "This collection reached the forum's size limit. Contact the forum owner to increase the limit."
          : "File write error: " + error;
        Page.cmd("wrapperNotification", ["error", message]);
        if (cb) cb(false);
        return;
      }
      // A moderator must never initialize files in another user's directory.
      if (moderation) this.publishRecords(target, cb);
      else this.ensureCollections(target.directory, error => this.publishRecords(target, cb, error));
    });
  }

  publishRecords(target, cb, problem) {
    const fail = error => {
      Page.cmd("wrapperNotification", ["error", "Record saved locally, but publishing failed: " + error]);
      if (cb) cb(false);
    };
    if (problem) return fail(problem);
    if (target.signer !== Page.site_info.auth_address) return fail("Your signing identity changed.");
    const path = "data/users/" + target.directory + "/content.json";
    Page.cmd("sitePublish", {"inner_path": path}, result => {
      if (target.directory === this.userDir()) this.checkCert("updaterules");
      if (result !== "ok" && result !== true) {
        return fail(result?.error || result || "No response from publishing service.");
      }
      if (cb) cb(true);
    });
  }

  // Create a NEW nonce-based item (a topic or a comment). `fields` are the app
  // columns (topic_id/comment_id, title/body, added, ...). The node derives a
  // unique post_id from the random nonce + date_added. cb(true/false).
  createRecord(collection, fields, cb) {
    var record = {
      "nonce": this.randNonce(),
      "clock": Date.now(),
      "supersedes": 0,
      "deleted": false,
      "date_added": Time.timestamp()
    };
    for (var k in fields) if (fields[k] !== undefined) record[k] = fields[k];
    this.signAndSaveRecord(this.recordTarget(collection), record, cb);
  }

  // The creator can reconstruct the ID from its nonce and timestamp. Other
  // linked devices have different keys and need the creator's signed version.
  editOrigin(target, latest, versions) {
    const creator = latest.xid_edit_of === undefined ? latest :
      versions.find(row => row.sign === latest.xid_edit_of && row.xid_edit_of === undefined);
    if (!creator?.author || !creator.sign || creator.deleted || latest.deleted ||
        creator.post_id !== latest.post_id || creator.nonce !== latest.nonce || creator.date_added !== latest.date_added) {
      return {error: "Could not confirm the original post. Sync this forum and try again."};
    }
    if (creator.epix_record_proof || latest.epix_record_proof) target.hybrid = true;
    if (creator.author === target.signer) return {};
    if (target.directory !== Page.site_info.xid_directory || !Number.isSafeInteger(creator.post_id) ||
        Page.server_info?.xid_record_edits !== true) {
      return {error: "Use the original posting device or a node that supports linked xID edits."};
    }
    return {post_id: creator.post_id, xid_edit_of: creator.sign};
  }

  // A new version supersedes the latest clock without copying old signatures.
  editRecordById(collection, id_field, id_value, changes, deleted, cb) {
    const target = this.recordTarget(collection);
    this.getRecords(target, container => {
      const versions = container.post.filter(row => row[id_field] === id_value);
      const latest = versions.reduce((best, row) => !best || row.clock >= best.clock ? row : best, null);
      if (!latest) return cb?.(false);
      const record = this.editOrigin(target, latest, versions);
      if (record.error) {
        Page.cmd("wrapperNotification", ["error", record.error]);
        return cb?.(false);
      }
      const skip = new Set(["author", "sign", "ctx", "epix_record_proof", "clock", "supersedes",
        "deleted", "moderated", "post_id", "xid_edit_of"]);
      for (const key of Object.keys(latest)) if (!skip.has(key)) record[key] = latest[key];
      record.clock = Math.max(latest.clock + 1, Date.now());
      record.supersedes = latest.clock;
      record.deleted = deleted === true;
      if (record.deleted) {
        record.body = "";
      } else {
        for (const key of ["body", "title"]) if (changes[key] !== undefined) record[key] = changes[key];
        record.modified = Math.floor(Date.now() / 1000);
      }
      this.signAndSaveRecord(target, record, cb);
    });
  }

  // Write a KEY-based record (a vote toggle, a report): the node derives a
  // STABLE per-(author,key) post_id, so a re-toggle/edit SUPERSEDES the prior
  // record and a delete (deleted:true) writes a tombstone for the same key.
  // `fields` are the app columns (skipped on a tombstone). cb(true/false).
  editRecord(collection, key, fields, deleted, cb) {
    const target = this.recordTarget(collection);
    this.getRecords(target, (container) => {
      var maxClock = 0, orig = null;
      container.post.forEach((r) => {
        if (r.key === key) {
          if (r.clock > maxClock) maxClock = r.clock;
          if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
        }
      });
      var record = {
        "key": key,
        "nonce": orig && orig.nonce ? orig.nonce : this.randNonce(),
        "clock": Math.max(maxClock + 1, Date.now()),
        "supersedes": maxClock,
        "deleted": deleted === true,
        "date_added": orig ? orig.date_added : Time.timestamp()
      };
      if (deleted !== true) {
        for (var k in fields) if (fields[k] !== undefined) record[k] = fields[k];
      }
      if (orig?.epix_record_proof) target.hybrid = true;
      this.signAndSaveRecord(target, record, cb);
    });
  }

  // Cross-author MODERATION delete: write a signed tombstone into the TARGET
  // user's <collection>.json for the record found by (id_field, id_value),
  // carrying the item's OWN post_id + id-origin so it groups with (and hides)
  // the target item; then publish the TARGET user's content.json. The record is
  // deleted:true + moderated:true, which the node's verify_record accepts from
  // ANY authorized signer of the dir (the admin is one via user_contents rules),
  // so a moderator can tombstone another user's item without re-signing content.
  // Never edits content - it can only tombstone. cb(true/false).
  moderateDelete(target_dir, collection, id_field, id_value, cb) {
    const target = this.recordTarget(collection, target_dir);
    this.getRecords(target, (container) => {
      var maxClock = 0, orig = null;
      container.post.forEach((r) => {
        if (r[id_field] === id_value) {
          if (r.clock > maxClock) maxClock = r.clock;
          if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
        }
      });
      if (!orig || orig.post_id == null) { if (cb) cb(false); return; }
      var record = {
        "post_id": orig.post_id,
        "clock": Math.max(maxClock + 1, Date.now()),
        "supersedes": maxClock,
        "deleted": true,
        "moderated": true,
        "body": "",
        "date_added": orig.date_added
      };
      if (orig.nonce != null) record["nonce"] = orig.nonce;
      if (orig.key != null) record["key"] = orig.key;
      if (orig.epix_record_proof) target.hybrid = true;
      this.signAndSaveRecord(target, record, cb);
    });
  }

  // Sign a batch of UNSIGNED legacy records into <collection>.json (union-merge)
  // and publish once. ADDITIVE + per-item idempotent: only signs items whose
  // `id_field` is not already present.
  migrateCollection(collection, records, id_field, cb) {
    const done = (ok = true) => { if (cb) cb(ok); };
    if (!records || !records.length) return done();
    const target = this.recordTarget(collection);
    this.getRecords(target, (container) => {
      const have = new Set(container.post.map(r => String(r[id_field])));
      const todo = records.filter(r => r && r[id_field] != null && !have.has(String(r[id_field])));
      if (!todo.length) return done();
      const signed = [];
      const signNext = () => {
        if (signed.length === todo.length) return this.saveRecords(target, signed, done);
        this.signRecord(target, todo[signed.length], result => {
          if (!result) return done(false);
          signed.push(result);
          signNext();
        });
      };
      signNext();
    });
  }

  // Run the one-time-ish migration once per session, when we have a cert to sign
  // and publish with. ADDITIVE + per-item idempotent; never strips data.json.
  maybeMigrate() {
    if (this.migrated) return;
    if (!Page.site_info || !Page.site_info.auth_address || !Page.site_info.cert_user_id) return;
    this.migrated = true;
    this.migrate();
  }

  // One-time-ish migration of legacy data.json (topic[]/comment{}/topic_vote{}/
  // comment_vote{}/report[]) into the signed-CRDT merge files. ADDITIVE and
  // per-item idempotent (keyed by topic_id/comment_id for the nonce-based
  // collections, by `key` for the vote/report collections so future toggles
  // supersede), runs in the background, and NEVER strips the data.json arrays.
  migrate(cb) {
    if (this.migrating) { if (cb) cb(); return; }
    this.migrating = true;
    const signer = Page.site_info.auth_address;
    const finish = ok => { this.migrating = false; if (cb) cb(ok); };
    this.getData((data) => {
      // topics
      var topic_records = ((data && data.topic) || []).map((t) => {
        var rec = {
          "nonce": this.randNonce(),
          "clock": 1,
          "supersedes": 0,
          "deleted": false,
          "topic_id": t.topic_id,
          "title": t.title,
          "body": t.body,
          "added": t.added,
          "date_added": t.added
        };
        if (t.type != null) rec["type"] = t.type;
        if (t.parent_topic_uri != null) rec["parent_topic_uri"] = t.parent_topic_uri;
        if (t.modified != null) rec["modified"] = t.modified;
        return rec;
      });
      // comments: a dict of topic_uri -> [comment, ...]
      var comment_records = [];
      var legacy_comments = (data && data.comment) || {};
      for (var topic_uri in legacy_comments) {
        var list = legacy_comments[topic_uri];
        if (!Array.isArray(list)) continue;
        list.forEach((c) => {
          var rec = {
            "nonce": this.randNonce(),
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "comment_id": c.comment_id,
            "topic_uri": topic_uri,
            "body": c.body,
            "added": c.added,
            "date_added": c.added
          };
          if (c.modified != null) rec["modified"] = c.modified;
          comment_records.push(rec);
        });
      }
      // topic votes: a dict of topic_uri -> added timestamp
      var topic_vote_records = [];
      var legacy_tv = (data && data.topic_vote) || {};
      for (var tv_uri in legacy_tv) {
        topic_vote_records.push({
          "key": tv_uri,
          "nonce": this.randNonce(),
          "clock": 1,
          "supersedes": 0,
          "deleted": false,
          "topic_uri": tv_uri,
          "added": legacy_tv[tv_uri],
          "date_added": legacy_tv[tv_uri]
        });
      }
      // comment votes: a dict of comment_uri -> added timestamp
      var comment_vote_records = [];
      var legacy_cv = (data && data.comment_vote) || {};
      for (var cv_uri in legacy_cv) {
        comment_vote_records.push({
          "key": cv_uri,
          "nonce": this.randNonce(),
          "clock": 1,
          "supersedes": 0,
          "deleted": false,
          "comment_uri": cv_uri,
          "added": legacy_cv[cv_uri],
          "date_added": legacy_cv[cv_uri]
        });
      }
      // reports: an array
      var report_records = ((data && data.report) || []).map((r) => {
        return {
          "key": r.type + "_" + r.target_uri,
          "nonce": this.randNonce(),
          "clock": 1,
          "supersedes": 0,
          "deleted": false,
          "report_id": r.report_id,
          "type": r.type,
          "target_uri": r.target_uri,
          "reason": r.reason,
          "added": r.added,
          "date_added": r.added
        };
      });
      const pending = [
        ["topics", topic_records, "topic_id"],
        ["comments", comment_records, "comment_id"],
        ["topic_votes", topic_vote_records, "key"],
        ["comment_votes", comment_vote_records, "key"],
        ["reports", report_records, "key"]
      ];
      const next = ok => {
        if (!ok || signer !== Page.site_info.auth_address) return finish(false);
        if (!pending.length) return finish(true);
        this.migrateCollection(...pending.shift(), next);
      };
      next(true);
    });
  }
}

Object.assign(User.prototype, LogMixin);
window.User = new User();
})();
